import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { ensure } from './state.mjs'

const source = fileURLToPath(new URL('../native/InstancePanel.swift', import.meta.url))
const cache = fileURLToPath(new URL('../.cache/', import.meta.url))
const environment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(HOME|USER|TMPDIR|LANG|LOGNAME|PATH|__CF_USER_TEXT_ENCODING|LC_[A-Z_]+)$/.test(key),
    ),
  )

export async function buildPanel() {
  const digest = createHash('sha256')
    .update(await readFile(source))
    .digest('hex')
    .slice(0, 16)
  const target = cache + 'panel-' + process.arch + '-' + digest
  if (existsSync(target)) return target
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const tmp = target + '-' + randomUUID()
  try {
    await promisify(execFile)('/usr/bin/swiftc', ['-O', source, '-o', tmp], {
      env: environment(),
      timeout: 90000,
    })
    await rename(tmp, target)
    return target
  } finally {
    await rm(tmp, { force: true })
  }
}

// Only the browser process IDs belonging to our own persistent contexts can
// make the panel appear or receive focus. No window enumeration or AppleScript.
const processes = new WeakMap()
async function browserPid(ctx) {
  if (!ctx?.browser) return
  if (!processes.has(ctx)) {
    const pending = (async () => {
      const session = await ctx.browser().newBrowserCDPSession()
      try {
        const { processInfo } = await session.send('SystemInfo.getProcessInfo')
        return processInfo.find((p) => p.type === 'browser')?.id
      } finally {
        await session.detach().catch(() => {})
      }
    })().catch(() => {
      processes.delete(ctx)
    })
    processes.set(ctx, pending)
  }
  return processes.get(ctx)
}

export async function panelView(app) {
  const instances = await Promise.all(
    app.instances().map(async (item) => {
      const s = app.windows.sessions.get(item.id)
      const pids = s && !s.closing ? await Promise.all([...s.contexts.values()].map(browserPid)) : []
      const { id, name, kind, status, busy, enabled, open, threads } = item
      return {
        id,
        name,
        kind,
        status,
        busy,
        enabled,
        open,
        pids: pids.filter(Number.isInteger),
        threads: open ? threads : [],
        clients: open ? item.external : [],
      }
    }),
  )
  return { instances }
}

// The helper can select existing chats, show a creation form, or relinquish
// control. It cannot grant permissions, create keys or issue browser actions.
export async function panelCommand(app, message) {
  const { op, id, thread } = message
  const i = app.store.instance(id)
  if (op === 'take') return app.call(i, { op: 'control', enabled: false })
  ensure(['open', 'thread', 'create'].includes(op), 'Команда панели недоступна')
  if (op === 'thread')
    ensure(
      i.threads.some((t) => t.id === thread),
      'Диалог не найден',
    )
  if (op === 'open') await app.windows.start(i)
  const s = app.windows.sessions.get(id)
  ensure(s?.chat && !s.closing && s.chat.url() === app.windows.chatURL, 'Чат ещё не готов')
  const page = s.chat
  if (op !== 'open') await page.bringToFront()
  const pid = await browserPid(page.context())
  ensure(s.chat === page && !s.closing && page.url() === app.windows.chatURL, 'Окно отключено')
  const ok =
    op === 'open' || (await page.evaluate((view) => window.selectWorkspaceView?.(view), { op, id: thread }))
  return { activate: pid, ...(!ok && { error: 'Сначала закройте диалог в чате.' }) }
}

export class InstancePanel {
  constructor(app, { smoke = false } = {}) {
    this.app = app
    this.smoke = smoke
  }
  get open() {
    return !!this.child && !this.starting
  }
  async show() {
    if (this.open) return
    if (this.starting) return this.starting
    const generation = (this.generation = Symbol())
    this.starting = this.launch(generation).finally(() => {
      if (this.generation === generation) this.starting = null
    })
    return this.starting
  }
  hide() {
    this.generation = Symbol()
    this.starting = null
    this.child?.stdin.end()
    this.child = null
    clearInterval(this.interval)
  }
  async launch(generation) {
    let path
    try {
      path = await buildPanel()
    } catch {
      throw new Error('Для панели нужны инструменты разработчика Apple со Swift. Чат доступен как обычно.')
    }
    if (this.generation !== generation) return
    const child = spawn(path, this.smoke ? ['--smoke'] : [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: environment(),
    })
    this.child = child
    const current = () => this.child === child
    const feed = (data) => {
      if (current() && child.stdin.writable) child.stdin.write(data + '\n')
    }
    let previous,
      sending = false
    const update = async (result) => {
      if (!current() || (sending && !result)) return
      sending = true
      try {
        const view = await panelView(this.app)
        const state = JSON.stringify(view)
        if (result || previous !== state) feed(result ? JSON.stringify({ ...view, ...result }) : state)
        previous = state
      } finally {
        sending = false
      }
    }
    await new Promise((resolve, reject) => {
      const ready = setTimeout(() => {
        child.kill()
        finish()
      }, 10000)
      const finish = () => {
        clearTimeout(ready)
        if (current()) this.hide()
        reject(new Error('Не удалось открыть панель инстансов'))
      }
      child.once('error', finish)
      child.once('exit', finish)
      child.stdin.on('error', finish)
      const lines = createInterface({ input: child.stdout })
      lines.on('line', async (line) => {
        if (!current()) return
        try {
          const message = JSON.parse(line)
          if (message.op === 'ready') {
            clearTimeout(ready)
            resolve()
            return
          }
          await update((await panelCommand(this.app, message)) ?? {})
        } catch (e) {
          feed(JSON.stringify({ error: e.message.split('\n')[0].slice(0, 150) }))
        }
      })
      const refresh = () => update().catch(finish)
      this.interval = setInterval(refresh, 500)
      refresh()
    })
  }
}
