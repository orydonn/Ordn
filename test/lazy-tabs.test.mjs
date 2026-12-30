import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { denyCertificates } from '../src/desktop-policy.mjs'

if (process.versions.electron) {
  const { app } = await import('electron')
  denyCertificates(app)
  app.dock?.hide()
  app.enableSandbox()
  app.on('window-all-closed', () => {})
  app
    .whenReady()
    .then(verify)
    .then(() => {
      console.log('Lazy tab checks passed')
      app.exit(0)
    })
    .catch((error) => {
      console.error(error)
      app.exit(1)
    })
} else {
  const { default: test } = await import('node:test')
  test('desktop placeholders, cached presentation, background pages and manual AutoFill', async () => {
    const { default: binary } = await import('electron')
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabs-'))
    const { PATH, LANG, DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR } = process.env
    const env = { HOME: dir, TMPDIR: dir, PATH, LANG, DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR }
    try {
      const { stdout } = await promisify(execFile)(
        binary,
        [
          '--user-data-dir=' + dir,
          '--disable-background-networking',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
          '--no-proxy-server',
          fileURLToPath(import.meta.url),
        ],
        { env, timeout: 25000 },
      )
      assert.match(stdout, /Lazy tab checks passed/)
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
}

function countCalls(target, name) {
  const original = target[name]
  let count = 0
  Object.defineProperty(target, name, {
    value(...args) {
      count++
      return original.apply(this, args)
    },
  })
  return () => count
}

async function verify() {
  const { BrowserWindow, webContents } = await import('electron')
  const { DesktopWindows } = await import('../src/desktop-windows.mjs')
  const win = new BrowserWindow({ show: false, width: 1100, height: 700 })
  const windows = new DesktopWindows({ store: { data: { accounts: [] } }, stopped() {} })
  const origin = 'https://demo.invalid'
  const i = {
    id: 'personal',
    kind: 'personal',
    accountIds: [],
    sites: [origin],
    threads: [{ id: 'owner', name: 'Test' }],
    keys: [],
  }
  let updates = 0
  windows.send = (kind) => {
    if (kind === 'update') updates++
  }
  windows.bind(win)
  const initial = webContents.getAllWebContents().length
  await windows.start(i)
  const s = windows.active
  assert.equal(s.contexts.size, 0)
  const ctx = windows.context(s)
  // Policy checks only, without loading a page. Even a stale grant must not
  // expose a manual-only site to the agent or allow its subresources.
  const manualOnly = 'https://work-zilla.invalid'
  assert.equal(windows.permitted(ctx, manualOnly), true)
  assert.equal(windows.permitted(ctx, manualOnly, false), true)
  assert.equal(windows.permitted(ctx, 'file:///tmp/test'), false)
  i.sites.push(manualOnly)
  s.enabled = true
  assert.equal(windows.permitted(ctx, manualOnly), false)
  assert.equal(windows.permitted(ctx, manualOnly, false), false)
  assert.equal(windows.scope(i, new AbortController().signal, 'owner').allowURL(manualOnly), false)
  s.enabled = false
  i.sites.pop()
  let failed = false
  ctx.partition.protocol.handle('https', ({ url }) => {
    if (!failed && url === origin + '/retry') {
      failed = true
      return Response.error()
    }
    return new Response('<!doctype html><title>First</title><input type="password">', {
      headers: { 'Content-Type': 'text/html' },
    })
  })
  const [first] = windows.webTabs(i)
  assert.equal(s.selected, 'chat')
  assert.equal(first.title, 'Новая вкладка')
  for (let n = 0; n < 50; n++) await windows.newWebTab(i)
  const id = s.selected
  assert.equal(windows.selected.page, null)
  assert.ok(windows.webTabs(i).every((t) => t.blank && !t.loading && !t.back && !t.forward && !t.grant))
  for (const op of ['back', 'forward', 'reload', 'stopLoad', 'find', 'focusContent']) windows.command({ op })
  s.enabled = true
  assert.throws(() => windows.command({ op: 'navigate', value: 'outside.invalid' }), /не разрешён/)
  assert.equal(webContents.getAllWebContents().length, initial)
  assert.deepEqual(ctx.pages(), [])
  assert.equal(windows.command({ op: 'navigate', value: 'demo.invalid/first' }), id)
  const { view, webContents: wc } = windows.selected.page
  await once(wc, 'did-stop-loading')
  assert.equal(webContents.getAllWebContents().length, initial + 1)
  assert.equal(windows.activeView, view)
  const info = () => windows.webTabs(i).find((t) => t.id === id)
  assert.equal(info().title, 'First')
  assert.equal(info().grant, origin)
  assert.equal(info().secure, true)
  assert.equal(info().loading, false)
  const bounds = countCalls(view, 'setBounds')
  const visible = countCalls(view, 'setVisible')
  const titles = countCalls(wc, 'getTitle')
  for (let n = 0; n < 20; n++) {
    windows.update()
    assert.equal(info().title, 'First')
  }
  assert.deepEqual([bounds(), visible(), titles()], [0, 0, 0])
  await windows.focusTab(i, first.id)
  assert.equal(windows.activeView, null)
  await setImmediate()
  const before = updates
  const changed = once(wc, 'page-title-updated')
  await wc.executeJavaScript("document.title = 'Changed'")
  await changed
  await setImmediate()
  assert.ok(updates > before)
  assert.equal(info().title, 'Changed')
  assert.equal(titles(), 1)
  await windows.focusTab(i, id)
  assert.equal(windows.activeView, view)
  assert.deepEqual([bounds(), visible()], [0, 2])
  windows.command({ op: 'sidebar' })
  assert.equal(view.getBounds().x, 0)
  assert.equal(bounds(), 1)
  const resized = once(win, 'resize')
  win.setContentSize(960, 600)
  await resized
  assert.deepEqual(view.getBounds(), { x: 0, y: 92, width: 960, height: 508 })
  windows.command({ op: 'find' })
  assert.equal(view.getBounds().y, 134)
  windows.command({ op: 'find', close: true })
  assert.equal(view.getBounds().y, 92)
  const navigated = once(wc, 'did-navigate-in-page')
  await wc.executeJavaScript("history.pushState({}, '', '/second')", true)
  await navigated
  assert.equal(info().url, origin + '/second')
  assert.equal(info().back, true)
  const failure = once(wc, 'did-stop-loading')
  windows.command({ op: 'navigate', value: origin + '/retry' })
  await failure
  assert.ok(info().error)
  assert.equal(info().grant, undefined)
  assert.equal(windows.activeView, null)
  const retry = once(wc, 'did-stop-loading')
  windows.command({ op: 'reload' })
  await retry
  assert.equal(info().error, '')
  assert.equal(info().grant, origin)
  assert.equal(windows.activeView, view)

  const scope = windows.scope(i, new AbortController().signal, 'owner')
  assert.equal(scope.pages().length, 1)
  const { page } = await scope.newPage(origin)
  await page.goto(origin + '/agent')
  assert.equal(windows.activeView, view)
  assert.equal(windows.webTabs(i).at(-1).agent, 'Test')
  const blank = await windows.newWebTab(i)
  assert.equal(await page.webContents.executeJavaScript('document.title'), 'First')
  s.owners = new WeakMap()
  assert.equal(windows.webTabs(i).at(-2).agent, undefined)
  await page.close()
  windows.command({ op: 'closeTab', id: blank })
  assert.equal(windows.activeView, view)
  assert.equal(wc.isDestroyed(), false)
  const other = { ...i, id: 'other' }
  await windows.start(other)
  assert.equal(windows.active.contexts.size, 0)
  await windows.newWebTab(other)
  assert.equal(windows.active.contexts.size, 0)
  await setImmediate()
  const atSwitch = updates
  const backgroundTitle = once(wc, 'page-title-updated')
  await wc.executeJavaScript("document.title = 'Background'")
  await backgroundTitle
  await setImmediate()
  assert.equal(updates, atSwitch)
  await windows.start(i)
  assert.equal(info().title, 'Background')
  await checkAutoFill(windows, wc, origin)
  if (process.platform === 'darwin') await checkUntrustedCertificate(windows, i)
  await windows.close()
  assert.equal(s.tabs.size, 0)
  assert.equal(windows.activeView, null)
  win.destroy()
}

async function checkUntrustedCertificate(windows, instance) {
  const { readFile } = await import('node:fs/promises')
  const { createServer } = await import('node:https')
  const dir = await mkdtemp(join(tmpdir(), 'ordn-tls-'))
  const certificate = join(dir, 'test.crt')
  const key = join(dir, 'test.key')
  let server
  try {
    await promisify(execFile)('/usr/bin/openssl', [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-keyout',
      key,
      '-out',
      certificate,
    ])
    let requests = 0
    server = createServer({ cert: await readFile(certificate), key: await readFile(key) }, (_req, res) => {
      requests++
      res.end('unexpected')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const locked = { ...instance, id: 'tls-test', kind: 'protected', sites: [] }
    await windows.start(locked)
    windows.command({ op: 'navigate', value: 'https://127.0.0.1:' + server.address().port + '/' })
    await once(windows.selected.page.webContents, 'did-stop-loading')
    const [tab] = windows.webTabs(locked)
    assert.match(tab.error, /Сертификат/)
    assert.equal(tab.secure, false)
    assert.equal(windows.activeView, null)
    assert.equal(requests, 0)
  } finally {
    server?.close()
    await rm(dir, { recursive: true, force: true })
  }
}

async function checkAutoFill(windows, wc, origin) {
  const { Menu } = await import('electron')
  const s = windows.active
  const original = Menu.prototype.popup
  let shown
  // Inspect the options without opening macOS Passwords or displaying a menu.
  Menu.prototype.popup = (options) => {
    shown = options
  }
  const expected = (contents) => (process.platform === 'darwin' ? contents.mainFrame : undefined)
  function menu(contents, overrides = {}) {
    shown = undefined
    contents.emit(
      'context-menu',
      {},
      {
        frame: contents.mainFrame,
        pageURL: contents.getURL(),
        formControlType: 'input-password',
        isEditable: true,
        ...overrides,
      },
    )
    assert.equal(shown.window, windows.win)
    return shown.frame
  }
  try {
    await wc.executeJavaScript('document.querySelector("input").focus()')
    assert.equal(s.enabled, true)
    assert.equal(menu(wc), undefined)
    s.enabled = false
    assert.equal(menu(wc), expected(wc))
    assert.equal(menu(wc, { formControlType: 'input-email' }), expected(wc))
    assert.equal(menu(wc, { formControlType: 'input-search' }), undefined)
    assert.equal(menu(wc, { isEditable: false }), undefined)
    assert.equal(menu(wc, { frame: null }), undefined)
    assert.equal(menu(wc, { pageURL: origin + '/stale' }), undefined)

    s.enabled = true
    const login = windows.context(s, { id: 'isolated', origin }, true)
    const form = () => new Response('<input type="password">', { headers: { 'Content-Type': 'text/html' } })
    login.partition.protocol.handle('https', form)
    login.partition.protocol.handle('http', form)
    windows.openIn(login, origin, true)
    const isolated = windows.selected.page.webContents
    await once(isolated, 'did-stop-loading')
    await isolated.executeJavaScript('document.querySelector("input").focus()')
    assert.equal(isolated.focusedFrame, isolated.mainFrame)
    assert.equal(menu(isolated, { frame: wc.mainFrame }), undefined)
    assert.equal(menu(isolated), expected(isolated))
    assert.equal(windows.permitted(login, 'http://demo.invalid/login'), false)
    assert.equal(windows.permitted(login, 'http://demo.invalid/script', false), false)
    assert.throws(() => windows.command({ op: 'navigate', value: 'http://demo.invalid/login' }), /HTTPS/)
    assert.equal(menu(isolated, { pageURL: 'http://demo.invalid/login' }), undefined)
  } finally {
    Menu.prototype.popup = original
    s.enabled = true
  }
}
