import { EventEmitter, once } from 'node:events'

const navigationFailed = Symbol('navigation failed')
const loadStates = ['commit', 'domcontentloaded', 'load']
const commands = new Set([
  'Page.getFrameTree',
  'Page.createIsolatedWorld',
  'Runtime.callFunctionOn',
  'Page.getNavigationHistory',
  'Page.navigateToHistoryEntry',
])

function withTimeout(signal, timeout) {
  if (!timeout) return signal
  const deadline = AbortSignal.timeout(timeout)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

// Only the main-process Page surface used by actions.mjs. The embedding
// browser owns the view, its session, and all permission/navigation policy.
export class ElectronPage extends EventEmitter {
  #frame = { url: () => this.url() }
  #context = { newCDPSession: async (page = this) => this.#newSession(page) }
  #sessions = new Set()
  #title = ''
  #state = 'load'
  #navigation = 0
  #committed = 0

  constructor(view) {
    super()
    this.view = view
    const wc = view.webContents
    this.webContents = wc
    if (wc.isLoadingMainFrame()) this.#state = 'commit'

    wc.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) this.#navigation++
    })
    wc.on('did-navigate', () => {
      this.#committed = this.#navigation
      this.#state = 'commit'
      this.#title = ''
      this.emit('framenavigated', this.#frame)
    })
    wc.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      // Same-document navigation retains the DOM and its load state.
      if (isMainFrame) this.emit('framenavigated', this.#frame)
    })
    wc.on('dom-ready', () => {
      this.#state = 'domcontentloaded'
      this.emit('domcontentloaded', this)
    })
    wc.on('did-finish-load', () => {
      this.#state = 'load'
      this.emit('load', this)
    })
    // getTitle() substitutes the URL (including query and fragment) when
    // there's no document title. Only export titles supplied by the page.
    wc.on('page-title-updated', (_event, title, explicit) => {
      this.#title = explicit ? title : ''
    })
    wc.on('did-fail-load', (_event, _code, _reason, _url, isMainFrame) => {
      if (!isMainFrame) return
      this.#title = ''
      this.emit(navigationFailed)
    })
    wc.on('render-process-gone', () => {
      this.#title = ''
      if (this.#sessions.size && wc.debugger.isAttached()) wc.debugger.detach()
      this.#disconnect()
      this.emit('crash', this)
    })
    wc.once('destroyed', () => {
      this.#disconnect()
      this.emit('close', this)
    })
  }

  url() {
    return (!this.isClosed() && this.webContents.getURL()) || 'about:blank'
  }

  async title() {
    if (this.isClosed()) throw new Error('Page closed')
    return this.#title
  }

  mainFrame() {
    return this.#frame
  }

  context() {
    return this.#context
  }

  isClosed() {
    return this.webContents.isDestroyed()
  }

  async close({ runBeforeUnload = false } = {}) {
    if (this.isClosed()) return
    const closed = !runBeforeUnload && once(this, 'close')
    this.webContents.close({ waitForBeforeUnload: runBeforeUnload })
    if (closed) await closed
  }

  async waitForEvent(event, { predicate, signal, timeout = 30000 } = {}) {
    signal = withTimeout(signal, timeout)
    signal?.throwIfAborted()
    if (this.isClosed()) throw new Error('Page closed')
    const { promise, resolve, reject } = Promise.withResolvers()
    const match = (value) => {
      try {
        if (!predicate || predicate(value)) resolve(value)
      } catch (error) {
        reject(error)
      }
    }
    const abort = () => reject(signal.reason)
    const close = () => reject(new Error('Page closed'))
    const crash = () => reject(new Error('Renderer exited'))
    const fail = () => reject(new Error('Navigation failed'))
    this.on(event, match)
    if (event !== 'close') this.on('close', close)
    if (event !== 'crash') this.on('crash', crash)
    if (['framenavigated', 'domcontentloaded', 'load'].includes(event)) this.on(navigationFailed, fail)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      return await promise
    } finally {
      this.off(event, match)
      this.off('close', close)
      this.off('crash', crash)
      this.off(navigationFailed, fail)
      signal?.removeEventListener('abort', abort)
    }
  }

  async waitForLoadState(state = 'load', options = {}) {
    options.signal?.throwIfAborted()
    if (this.isClosed()) throw new Error('Page closed')
    if (!loadStates.includes(state)) throw new Error('Unsupported load state')
    if (state === 'commit' || this.#state === 'load' || this.#state === state) return
    await this.waitForEvent(state, options)
  }

  async goto(url, { waitUntil = 'load', signal, timeout = 30000 } = {}) {
    signal = withTimeout(signal, timeout)
    signal?.throwIfAborted()
    if (this.isClosed()) throw new Error('Page closed')
    if (!loadStates.includes(waitUntil)) throw new Error('Unsupported load state')
    url = new URL(url).href
    // loadURL waits for all resources. Register before starting it so we can
    // return at commit or DOMContentLoaded, but still observe load failures.
    const failure = new AbortController()
    const wait = signal ? AbortSignal.any([failure.signal, signal]) : failure.signal
    const options = { signal: wait, timeout: 0 }
    // A pushState in the old document can race a pending cross-document
    // load. It must invalidate refs but cannot satisfy that load's commit.
    const before = this.#navigation
    const predicate = () =>
      this.#navigation === before ? this.url() === url : this.#committed === before + 1
    const stop = () => {
      if (!this.isClosed() && this.#navigation === before + 1) this.webContents.stop()
    }
    signal?.addEventListener('abort', stop, { once: true })
    try {
      const committed = this.waitForEvent('framenavigated', { ...options, predicate })
      Promise.try(() => this.webContents.loadURL(url)).catch((error) => {
        // A preceding did-stop-loading can reject a just-started fragment
        // load before did-navigate-in-page. Its commit must still match.
        if (
          error.code === 'ERR_FAILED' &&
          this.#navigation === before &&
          this.url().split('#')[0] === url.split('#')[0]
        ) return
        failure.abort(error)
      })
      await committed
      await this.waitForLoadState(waitUntil, options)
    } finally {
      signal?.removeEventListener('abort', stop)
    }
  }

  // Electron has a single in-process debugger per WebContents. Concurrent
  // actions lease it independently, including cancellation of pending sends.
  #disconnect = () => {
    for (const release of this.#sessions) release()
  }

  #newSession(page) {
    if (page !== this || this.isClosed() || this.webContents.isCrashed()) throw new Error('Page unavailable')
    const client = this.webContents.debugger
    if (!this.#sessions.size) {
      if (client.isAttached()) throw new Error('Debugger already in use')
      client.attach()
      client.once('detach', this.#disconnect)
    }
    const pending = new Set()
    const release = () => {
      this.#sessions.delete(release)
      for (const reject of pending) reject(new Error('Session detached'))
      pending.clear()
    }
    this.#sessions.add(release)
    return {
      send: async (method, params) => {
        if (!this.#sessions.has(release)) throw new Error('Session detached')
        if (!commands.has(method)) throw new Error('Unsupported command')
        const { promise, resolve, reject } = Promise.withResolvers()
        pending.add(reject)
        try {
          client.sendCommand(method, params).then(resolve, reject)
          return await promise
        } finally {
          pending.delete(reject)
        }
      },
      detach: async () => {
        if (!this.#sessions.has(release)) return
        release()
        if (!this.#sessions.size && !this.isClosed() && client.isAttached()) client.detach()
      },
    }
  }
}
