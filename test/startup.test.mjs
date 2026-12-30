import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { serveUI } from '../src/browser.mjs'
import { desktopDirectory, home } from '../src/state.mjs'

const root = resolve(import.meta.dirname, '..')
const sourceOnly = ['--permission', '--allow-fs-read=./src', '--allow-fs-read=./package.json']

test('default production, development and legacy profile paths are distinct', () => {
  const saved = process.env.AGENT_BROWSER_HOME
  try {
    delete process.env.AGENT_BROWSER_HOME
    assert.equal(desktopDirectory(true), join(home, 'desktop-v2'))
    assert.equal(desktopDirectory(false), join(home, 'desktop-dev'))
    process.env.AGENT_BROWSER_HOME = '/explicit/test/profile'
    assert.equal(desktopDirectory(true), process.env.AGENT_BROWSER_HOME)
  } finally {
    if (saved === undefined) delete process.env.AGENT_BROWSER_HOME
    else process.env.AGENT_BROWSER_HOME = saved
  }
})

test('shared startup and scope work without access to node_modules or UI files', () => {
  const check = `
    import assert from 'node:assert/strict'
    import './src/controller.mjs'
    import { Windows, chromiumPath } from './src/browser.mjs'
    const windows = new Windows({ store: { data: { accounts: [] } } })
    const scope = windows.scope({ id: 'test', accountIds: [] }, new AbortController().signal, 'owner')
    assert.deepEqual(scope.pages(), [])
    assert.equal(chromiumPath(), process.env.CHROMIUM_PATH)
  `
  execFileSync(process.execPath, [...sourceOnly, '--input-type=module', '-e', check], {
    cwd: root,
    env: { CHROMIUM_PATH: '/mock/chromium' },
  })
})

test('classic UI still serves its five public assets and excludes desktop files', async (t) => {
  const ui = await serveUI()
  t.after(ui.close)
  for (const [path, file, mime] of [
    ['/chat', 'index.html', 'text/html'],
    ['/style.css', 'style.css', 'text/css'],
    ['/chat.js', 'chat.js', 'text/javascript'],
    ['/forms.js', 'forms.js', 'text/javascript'],
    ['/icon.svg', 'icon.svg', 'image/svg+xml'],
  ]) {
    const response = await fetch(new URL(path, ui.url), { redirect: 'error' })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), mime + ';charset=utf-8')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(join(root, 'ui', file)))
  }
  assert.equal((await fetch(new URL('/desktop.js', ui.url), { redirect: 'error' })).status, 404)
})

test('dry source includes smoke checks without Playwright or writes to the output directory', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'ab-dry-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const args = [
    ...sourceOnly,
    '--allow-fs-read=./scripts',
    '--allow-fs-read=./ui',
    '--allow-fs-read=./test/desktop-smoke.mjs',
    '--allow-fs-read=' + tmp,
    '--allow-fs-write=' + tmp,
    'scripts/package-mac.mjs',
    '--dry-source',
  ]
  for (const out of ['', 'custom output']) {
    const env = { TMPDIR: tmp, TMP: tmp, TEMP: tmp, AGENT_BROWSER_OUT: out }
    const { files, out: target } = JSON.parse(execFileSync(process.execPath, args, { cwd: root, env }))
    assert.equal(target, resolve(root, out || 'dist'))
    assert.ok(files.includes(join('src', 'desktop.mjs')))
    assert.ok(files.includes(join('test', 'desktop-smoke.mjs')))
    assert.ok(!files.includes('node_modules'))
    assert.deepEqual(readdirSync(tmp), [])
  }
})
