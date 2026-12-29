import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

if (process.versions.electron) {
  const { app, BaseWindow, WebContentsView, session } = await import('electron')
  app.dock?.hide()
  app.on('window-all-closed', () => {})
  app.whenReady().then(async () => {
    const isolated = session.fromPartition('synthetic')
    isolated.protocol.handle('https', respond)
    const window = new BaseWindow({ show: false })
    const view = new WebContentsView({ webPreferences: { session: isolated, sandbox: true } })
    window.contentView.addChildView(view)
    view.setBounds({ x: 0, y: 0, width: 800, height: 600 })
    await verify(view)
    window.destroy()
    console.log('Electron checks passed')
    app.exit(0)
  }).catch((error) => {
    console.error(error)
    app.exit(1)
  })
} else {
  const { default: test } = await import('node:test')
  test('Electron page with synthetic, in-memory HTTPS responses', async () => {
    const { default: binary } = await import('electron')
    const dir = await mkdtemp(join(tmpdir(), 'agent-page-'))
    const { PATH, LANG, DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR } = process.env
    const env = { HOME: dir, TMPDIR: dir, PATH, LANG, DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR }
    try {
      const { stdout } = await promisify(execFile)(binary, [
        '--user-data-dir=' + dir,
        '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND',
        '--no-proxy-server',
        fileURLToPath(import.meta.url),
      ], { env, timeout: 25000 })
      assert.match(stdout, /Electron checks passed/)
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
}

const base = 'https://demo.invalid'
const blocked = Promise.withResolvers()

function respond({ url }) {
  const { pathname } = new URL(url)
  if (pathname === '/hang') return new Promise(() => {})
  if (pathname === '/pending') return blocked.promise
  if (pathname === '/redirect') return Response.redirect(base + '/ready')
  if (pathname === '/error') return Response.error()
  const title = pathname === '/untitled' ? '' : '<title>Demo</title>'
  return new Response(`<!doctype html>${title}
    <body style="height:2000px">
    <h1>Booking</h1>
    <input type="password" value="sensitive-A">
    <input aria-label="City" value="sensitive-B" oninput="document.querySelector('h1').textContent=this.value">
    <button onclick="this.textContent='Done'">Search</button>
    <a href="https://blocked.invalid/">Blocked</a>
    <iframe srcdoc="<button>other frame</button>"></iframe>
    ${pathname === '/slow' ? '<img src="/pending">' : ''}`, { headers: { 'Content-Type': 'text/html' } })
}

async function verify(view) {
  const { execute } = await import('../src/actions.mjs')
  const { ElectronPage } = await import('../src/electron-page.mjs')
  const page = new ElectronPage(view)
  const { webContents: wc } = view
  const tab = 'test'
  const entries = [{ id: tab, page }]
  const scope = {
    pages: () => entries.filter(({ page }) => !page.isClosed()),
    newPage: async () => entries[0],
    ownsPage: (p) => p === page,
    allowURL: (url) => new URL(url).origin === base,
  }
  const run = (name, args) => execute(name, { tab, ...args }, scope)
  const ref = async (name) => (await run('snapshot')).controls.find((c) => c.name === name).ref
  const navigated = []
  page.on('framenavigated', (frame) => {
    assert.equal(frame, page.mainFrame())
    navigated.push(frame.url())
  })
  assert.equal(page.url(), 'about:blank')
  const first = base + '/start?hidden=1#private'
  const info = await execute('open_tab', { url: first }, scope)
  assert.deepEqual(info, { tab, title: 'Demo', url: base + '/start' })
  assert.equal(page.url(), first)
  assert.deepEqual(navigated, [first])
  const snap = await run('snapshot')
  assert.equal(await wc.mainFrame.executeJavaScript('typeof window.agentSnapshot'), 'undefined')
  assert.doesNotMatch(JSON.stringify(snap), /sensitive-|other frame|hidden=1|private/)
  assert.deepEqual(snap.controls.map((c) => c.name), ['City', 'Search'])
  assert.match(snap.text, /Booking/)
  await run('fill', { ref: await ref('City'), value: 'Berlin' })
  assert.equal((await run('wait_for_text', { text: 'Berlin' })).found, true)
  await run('click', { ref: await ref('Search') })
  assert.match((await run('snapshot')).text, /Done/)
  assert.ok((await run('scroll', { deltaY: 400 })).scrollY > 0)

  await assert.rejects(run('go_back'), /History entry unavailable/)
  await run('navigate', { url: base + '/next' })
  assert.equal((await run('go_back')).url, base + '/start')
  assert.equal(page.url(), first)
  assert.equal((await run('go_forward')).url, base + '/next')
  const stale = await ref('Search')
  await wc.loadURL(base + '/next#other')
  await wc.loadURL(base + '/next')
  assert.deepEqual(navigated.slice(-2), [base + '/next#other', base + '/next'])
  await assert.rejects(run('click', { ref: stale }), /stale/)
  await run('go_back')
  assert.equal(page.url(), base + '/next#other')
  await run('go_forward')
  assert.equal(page.url(), base + '/next')

  await run('navigate', { url: base + '/untitled?private#hidden' })
  assert.deepEqual((await execute('list_tabs', {}, scope)).tabs, [
    { id: tab, title: '', url: base + '/untitled', owned: true },
  ])
  await page.goto(base + '/slow', { waitUntil: 'domcontentloaded', timeout: 2000 })
  assert.equal(wc.isLoadingMainFrame(), true)
  blocked.resolve(new Response(''))
  await page.waitForLoadState('load', { timeout: 2000 })
  await assert.rejects(page.goto(base + '/error'), /failed/i)

  await page.goto(base + '/redirect', { timeout: 2000 })
  assert.equal(page.url(), base + '/ready')
  await run('navigate', { url: base + '/ready#anchor' })
  assert.equal(page.url(), base + '/ready#anchor')

  // A pushState from the old document cannot commit a pending load.
  const loading = page.goto(base + '/hang', { waitUntil: 'domcontentloaded', timeout: 500 })
  const failed = assert.rejects(loading, { name: 'TimeoutError' })
  await wc.mainFrame.executeJavaScript("history.pushState({}, '', '#fake')")
  await failed
  await page.goto(base + '/ready')

  const { newCDPSession } = page.context()
  await assert.rejects(newCDPSession({}), /unavailable/)
  wc.debugger.attach()
  await assert.rejects(newCDPSession(page), /already in use/)
  assert.equal(wc.debugger.isAttached(), true)
  wc.debugger.detach()
  const a = await newCDPSession(page)
  const b = await newCDPSession(page)
  await assert.rejects(a.send('Runtime.evaluate'), /Unsupported/)
  const interrupted = assert.rejects(a.send('Page.getFrameTree'), /detached/)
  await a.detach()
  await interrupted
  await a.detach()
  await assert.rejects(a.send('Page.getFrameTree'), /detached/)
  assert.equal((await b.send('Page.getFrameTree')).frameTree.frame.url, page.url())
  wc.debugger.detach()
  await assert.rejects(b.send('Page.getFrameTree'), /detached/)

  await assert.rejects(run('wait_for_text', { text: 'Missing', timeoutMs: 100 }), /timed out/)
  assert.equal(wc.debugger.isAttached(), false)
  await assert.rejects(page.goto(base + '/hang', { timeout: 100 }), { name: 'TimeoutError' })
  assert.equal(page.url(), base + '/ready')
  const controller = new AbortController()
  const before = page.listenerCount('framenavigated')
  const pending = page.waitForEvent('framenavigated', { predicate: () => false, signal: controller.signal })
  const navigation = page.goto(base + '/hang', { signal: controller.signal })
  assert.equal(wc.isLoadingMainFrame(), true)
  controller.abort()
  await assert.rejects(navigation, { name: 'AbortError' })
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(page.goto(base + '/ignored', { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(page.listenerCount('framenavigated'), before)
  assert.equal(page.url(), base + '/ready')

  await page.goto(base + '/again', { waitUntil: 'commit', timeout: 2000 })
  await page.waitForLoadState('domcontentloaded', { timeout: 2000 })
  assert.equal((await run('snapshot')).title, 'Demo')
  const closing = assert.rejects(page.waitForEvent('framenavigated'), /closed/)
  assert.deepEqual(await run('close_tab'), { tab, ok: true })
  await closing
  assert.ok(page.isClosed())
  await page.close()
}
