import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { webURL, agentURL, ensure, canAutomate, agentFor } from './state.mjs'

// Electron shares Windows.scope but ships without Playwright. Keep chromiumPath() synchronous.
const require = createRequire(import.meta.url)
const getChromium = () => require('playwright-core').chromium

const assets = new Map([
  ['/chat', { name: 'index.html', mime: 'text/html' }],
  ['/style.css', { name: 'style.css', mime: 'text/css' }],
  ['/chat.js', { name: 'chat.js', mime: 'text/javascript' }],
  ['/forms.js', { name: 'forms.js', mime: 'text/javascript' }],
  ['/icon.svg', { name: 'icon.svg', mime: 'image/svg+xml' }],
])

// Only public, immutable resources on HTTP. No control routes, cookies, or tokens.
export async function serveUI() {
  for (const asset of assets.values())
    asset.body ??= readFileSync(new URL('../ui/' + asset.name, import.meta.url))
  const server = createServer((req, res) => {
    const asset = assets.get(req.url)
    if (!asset || req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + server.address().port) {
      res.writeHead(404).end()
      return
    }
    res
      .writeHead(200, {
        'Content-Type': asset.mime + ';charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      })
      .end(asset.body)
  })
  await new Promise((ok, bad) => server.once('error', bad).listen(0, '127.0.0.1', ok))
  return { url: 'http://127.0.0.1:' + server.address().port + '/chat', close: () => server.close() }
}

export function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH
  const root = join(homedir(), 'Library/Caches/ms-playwright')
  if (existsSync(root)) {
    const exe = readdirSync(root)
      .filter((n) => /^chromium-\d+$/.test(n))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((n) =>
        join(
          root,
          n,
          'chrome-mac-arm64',
          'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        ),
      )
      .find((p) => existsSync(p))
    if (exe) return exe
  }
  return getChromium().executablePath()
}

export async function launch(dir, { chatURL, headless = false } = {}) {
  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-networking',
  ]
  if (chatURL && process.env.AGENT_BROWSER_FORK === '1') args.push('--agent-chat-url=' + chatURL)
  // Keys used by the local service must not flow into Chromium child processes.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(HOME|PATH|TMPDIR|LANG|USER|LOGNAME|SHELL|DISPLAY|XAUTHORITY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|__CF_USER_TEXT_ENCODING|LC_[A-Z_]+)$/.test(
        k,
      ),
    ),
  )
  return getChromium().launchPersistentContext(dir, {
    headless,
    executablePath: chromiumPath(),
    args,
    env,
    chromiumSandbox: true,
    viewport: null,
    acceptDownloads: false,
    serviceWorkers: 'block',
    timeout: 20000,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    ignoreDefaultArgs: [
      '--disable-popup-blocking',
      '--disable-ipc-flooding-protection',
      '--unsafely-disable-devtools-self-xss-warnings',
      '--enable-unsafe-swiftshader',
      '--disable-component-extensions-with-background-pages',
      '--enable-automation',
      ...(headless ? [] : ['--use-mock-keychain', '--password-store=basic']),
    ],
  })
}

// Each signed-in account has its own persistent browser process. A workspace
// borrows the entire window exclusively. No access to cookies or storage APIs.
export class Windows {
  constructor({ store, chatURL, call, stopped, headless = false }) {
    Object.assign(this, { store, chatURL, call, stopped, headless })
    this.sessions = new Map()
    this.leases = new Map()
    this.logins = new Map()
    // Classic Chromium has no session.selected. Remember explicit user choices.
    this.userFocused = new WeakSet()
  }
  dir(type, id) {
    return join(this.store.dir, 'profiles', type, id)
  }
  async login(account) {
    ensure(account && !this.leases.has(account.id), 'Сначала остановите инстанс с этим профилем')
    if (this.logins.has(account.id)) return this.logins.get(account.id)?.pages()[0]?.bringToFront()
    this.logins.set(account.id, null)
    let ctx
    try {
      ctx = await launch(this.dir('accounts', account.id), { headless: this.headless })
      this.logins.set(account.id, ctx)
      ctx.on('close', () => this.logins.delete(account.id))
      // On macOS closing the final window can leave the browser process alive.
      const watch = (p) =>
        p.once('close', () =>
          setImmediate(() => {
            if (!ctx.pages().length) ctx.close().catch(() => {})
          }),
        )
      ctx.pages().forEach(watch)
      ctx.on('page', watch)
      await this.protect(ctx)
      const page = ctx.pages()[0] || (await ctx.newPage())
      await page.goto(account.origin, { waitUntil: 'commit', timeout: 12000 })
    } catch {
      await ctx?.close().catch(() => {})
      this.logins.delete(account.id)
      throw new Error('Не удалось открыть сайт. Проверьте домен и подключение.')
    }
  }
  async protect(ctx, session, account) {
    await ctx.route('**/*', async (route) => {
      try {
        const req = route.request()
        const u = session?.enabled ? agentURL(req.url()) : webURL(req.url())
        if (u.origin === new URL(this.chatURL).origin) {
          // A separate protect rule below pins the privileged document to /chat.
          if (!account && session && assets.has(u.pathname)) return route.continue()
          return route.abort()
        }
        if (session?.enabled && req.isNavigationRequest()) {
          if (account ? account.origin !== u.origin : !session.instance.sites.includes(u.origin))
            return route.abort()
        }
        return route.continue()
      } catch {
        await route.abort().catch(() => {})
      }
    })
  }
  async start(i) {
    const old = this.sessions.get(i.id)
    if (old) {
      ensure(old.chat && !old.closing, 'Дождитесь открытия окна')
      await old.chat.bringToFront()
      return
    }
    const accounts = this.accounts(i)
    for (const a of accounts)
      ensure(
        !this.leases.has(a.id) && !this.logins.has(a.id),
        'Профиль «' + a.name + '» занят. Закройте окно входа или остановите другой инстанс.',
      )
    for (const a of accounts) this.leases.set(a.id, i.id)
    const s = {
      instance: i,
      contexts: new Map(),
      enabled: i.kind === 'agent' && !i.paused,
      tabIds: new WeakMap(),
      owners: new WeakMap(),
      userTabs: new WeakMap(),
      chat: null,
    }
    this.sessions.set(i.id, s)
    try {
      const starting = launch(this.dir('instances', i.id), {
        chatURL: this.chatURL,
        headless: this.headless,
      })
      s.contexts.set('', starting)
      const ctx = await starting
      ensure(!s.closing, 'Запуск отменён')
      s.contexts.set('', ctx)
      ctx.on('close', () => {
        if (!s.closing && this.sessions.get(i.id) === s) this.stop(i).catch(() => {})
      })
      await this.protect(ctx, s)
      await this.attach(s, ctx, true)
    } catch (err) {
      if (this.sessions.get(i.id) === s) await this.stop(i)
      throw new Error('Не удалось открыть окно Chromium. ' + err.message.split('\n')[0])
    }
  }
  async attach(s, ctx, startup) {
    const i = s.instance
    const startupChats = startup ? ctx.pages().filter((p) => p.url() === this.chatURL) : []
    if (startup) s.startupChatCount = startupChats.length
    let page = startupChats[0]
    if (!page) {
      page = (startup && ctx.pages().find((p) => p.url() === 'about:blank')) || (await ctx.newPage())
      await page.goto(this.chatURL)
    }
    if (startup) for (const p of ctx.pages()) if (p !== page && p.url() === 'about:blank') await p.close()
    s.chat = page
    await page.route('**/*', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (req.isNavigationRequest() && req.frame() === page.mainFrame() && url.href !== this.chatURL) {
        // A 204 keeps the original trusted document and unsent drafts intact.
        // Only a fresh, unprivileged tab can receive a web address from here.
        await route.fulfill({ status: 204 })
        if (page !== s.chat || page.url() !== this.chatURL || s.closing) return
        try {
          ensure(req.method() === 'GET' && url.origin !== new URL(this.chatURL).origin)
          await this.newWebTab(i, url.href)
        } catch {
          await page
            .evaluate(() => {
              const notice = document.querySelector('#notice')
              if (notice) notice.textContent = 'Не удалось открыть сайт. Проверьте адрес и права доступа.'
            })
            .catch(() => {})
        }
        return
      }
      if (url.origin === new URL(this.chatURL).origin && assets.has(url.pathname)) return route.continue()
      return route.abort()
    })
    // Attach only to this page, not to the context. Revalidate every call.
    await page.exposeBinding('workspaceCommand', async ({ frame, page: sender }, msg) => {
      ensure(
        sender === s.chat &&
          sender.mainFrame() === frame &&
          frame.url() === this.chatURL &&
          this.sessions.get(i.id) === s &&
          !s.closing,
        'Окно отключено',
      )
      try {
        return { value: await this.call(i, msg) }
      } catch (error) {
        return { error: error.message?.split('\n')[0].slice(0, 240) || 'Не удалось выполнить действие' }
      }
    })
    await page.bringToFront()
    page.once('close', () => {
      if (s.closing) return
      this.stopped(i)
      s.enabled = false
      s.tabIds = new WeakMap()
      s.owners = new WeakMap()
      s.chat = null
      setImmediate(() => {
        if (s.closing) return
        if (!ctx.pages().length) {
          this.stop(i).catch(() => {})
          return
        }
        // Closing only chat must not destroy the user's ordinary tabs.
        this.attach(s, ctx, false).catch(() => {
          if (!ctx.pages().length) this.stop(i).catch(() => {})
        })
      })
    })
  }
  async stop(i) {
    const s = this.sessions.get(i.id)
    if (!s) return
    if (s.closing) return s.closing
    this.stopped(i)
    s.enabled = false
    s.closing = Promise.resolve().then(async () => {
      await Promise.allSettled([...s.contexts.values()].map(async (value) => (await value).close()))
      for (const id of i.accountIds) this.leases.delete(id)
      this.sessions.delete(i.id)
    })
    return s.closing
  }
  async context(s, account) {
    if (!account) return s.contexts.get('')
    ensure(canAutomate(s.instance))
    const id = account.id
    if (!s.contexts.has(id)) {
      const pending = launch(this.dir('accounts', id), { headless: this.headless })
        .then(async (ctx) => {
          ctx.on('close', () => s.contexts.delete(id))
          await this.protect(ctx, s, account)
          s.contexts.set(id, ctx)
          return ctx
        })
        .catch((e) => {
          s.contexts.delete(id)
          throw e
        })
      s.contexts.set(id, pending)
    }
    return s.contexts.get(id)
  }
  accounts(i) {
    return canAutomate(i) ? this.store.data.accounts.filter((a) => i.accountIds.includes(a.id)) : []
  }
  // Human navigation has its own IDs, independent of expiring agent grants.
  webTabs(i) {
    const s = this.sessions.get(i.id)
    if (!s?.chat || s.closing) return []
    const list = []
    for (const [profile, ctx] of s.contexts) {
      if (!ctx.pages) continue
      const account = this.accounts(i).find((a) => a.id === profile)?.name
      for (const page of ctx.pages()) {
        if (page === s.chat || page.isClosed()) continue
        let host
        try {
          const url = webURL(page.url())
          if (url.origin === new URL(this.chatURL).origin) continue
          host = url.host
        } catch {
          if (!['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/'].includes(page.url())) continue
          host = 'Новая вкладка'
        }
        if (!s.userTabs.has(page)) s.userTabs.set(page, randomUUID())
        const owner = s.owners.get(page)
        const agent = i.threads.find((t) => t.id === owner) || i.keys.find((k) => k.id === owner)
        list.push({ id: s.userTabs.get(page), page, host, account, agent: agent?.name })
      }
    }
    return list
  }
  async focusTab(i, id) {
    const tab = this.webTabs(i).find((t) => t.id === id)
    ensure(tab, 'Вкладка уже закрыта')
    this.userFocused.add(tab.page)
    await tab.page.bringToFront()
  }
  async newWebTab(i, value) {
    const s = this.sessions.get(i.id)
    ensure(s?.chat && !s.closing, 'Инстанс остановлен')
    const parse = s.enabled ? agentURL : webURL
    const url = value ? parse(value) : null
    const allowed = () => !url || !s.enabled || i.sites.includes(url.origin)
    ensure(allowed(), 'Сначала заберите управление')
    const page = await s.contexts.get('').newPage()
    try {
      ensure(!s.closing && allowed(), 'Управление изменилось')
      await page.goto(url?.href || 'chrome://newtab/', { waitUntil: 'commit', timeout: 15000 })
      await page.bringToFront()
    } catch (e) {
      if (page.url() === 'about:blank') await page.close().catch(() => {})
      throw e
    }
  }
  async openAccount(i, id) {
    const s = this.sessions.get(i.id)
    const a = this.accounts(i).find((a) => a.id === id)
    ensure(s && a)
    const ctx = await this.context(s, a)
    const page = ctx.pages().find((p) => p.url().startsWith(a.origin + '/'))
    if (page) {
      this.userFocused.add(page)
      return page.bringToFront()
    }
    const blank = ctx.pages().find((p) => p.url() === 'about:blank') || (await ctx.newPage())
    this.userFocused.add(blank)
    await blank.goto(a.origin, { waitUntil: 'commit' })
    await blank.bringToFront()
  }
  scope(i, signal, owner) {
    const s = this.sessions.get(i.id)
    // Taking control ends the previous grant, even if access is immediately restored.
    // A scope created while disabled must not become live on a later grant.
    const granted = () =>
      canAutomate(i) && s?.instance === i && s.enabled === true && !s.closing && this.sessions.get(i.id) === s
    const grant = granted() && s.owners
    const actor = grant && agentFor(i, owner)
    const currentGrant = () => !!actor && granted() && s.owners === grant && agentFor(i, owner) === actor
    const active = () => currentGrant() && !signal.aborted
    const accounts = active() ? this.accounts(i) : []
    const accountFor = (u) => accounts.find((a) => a.origin === u.origin)
    const inSession = (ctx, id) =>
      ctx &&
      s.contexts.get(id) === ctx &&
      !ctx.login &&
      !ctx.temporary &&
      (!ctx.s || (ctx.s === s && (ctx.account?.id ?? '') === id))
    // Only rollback of a page created by this command can outlive its signal.
    const created = new WeakSet()
    const unattended = (page) =>
      !page.isClosed() && !this.userFocused.has(page) && s.tabs?.get(s.selected)?.page !== page
    const allowURL = (value) => {
      try {
        const u = agentURL(value)
        return !!(active() && (i.sites.includes(u.origin) || accountFor(u)))
      } catch {
        return false
      }
    }
    const entry = (page, account) => {
      if (!s.tabIds.has(page)) s.tabIds.set(page, randomUUID())
      return { id: s.tabIds.get(page), page, account: account?.name }
    }
    return {
      allowURL,
      isActive: active,
      signal,
      owner,
      ownsPage: (page) => !!(active() && owner && grant.get(page) === owner),
      canDiscardOpening: (page) =>
        !!(currentGrant() && owner && created.has(page) && grant.get(page) === owner && unattended(page)),
      get accounts() {
        if (!active()) return []
        return accounts.filter((a) => allowURL(a.origin)).map(({ origin, name }) => ({ origin, name }))
      },
      pages: () => {
        if (!active()) return []
        const list = []
        for (const [id, ctx] of s.contexts) {
          if (!ctx.pages || !inSession(ctx, id)) continue
          const account = id && accounts.find((a) => a.id === id)
          if (id && !account) continue
          for (const page of ctx.pages()) {
            if (page === s.chat || !allowURL(page.url())) continue
            const origin = new URL(page.url()).origin
            if (account ? account.origin === origin : i.sites.includes(origin)) list.push(entry(page, account))
          }
        }
        return list
      },
      newPage: async (url, name) => {
        ensure(allowURL(url), 'Адрес недоступен')
        const choices = accounts.filter((a) => a.origin === new URL(url).origin && (!name || a.name === name))
        ensure(choices.length <= 1 && (!name || choices.length === 1), 'Укажите конкретный аккаунт')
        const ctx = await this.context(s, choices[0])
        signal.throwIfAborted()
        const valid = () => currentGrant() && inSession(ctx, choices[0]?.id ?? '')
        ensure(valid(), 'Управление отозвано')
        const page = await ctx.newPage()
        // newPage cannot be interrupted. Never claim a late page after cancellation.
        ensure(valid() && !grant.has(page), 'Управление отозвано')
        if (signal.aborted) {
          if (owner && unattended(page)) await page.close().catch(() => {})
          signal.throwIfAborted()
        }
        if (owner) {
          created.add(page)
          grant.set(page, owner)
        }
        return entry(page, choices[0])
      },
    }
  }
  async close() {
    await Promise.allSettled([...this.sessions.values()].map((s) => this.stop(s.instance)))
    await Promise.allSettled([...this.logins.values()].map((ctx) => ctx?.close()))
  }
}
