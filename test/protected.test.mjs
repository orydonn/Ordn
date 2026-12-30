import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { execute } from '../src/actions.mjs'
import { Controller } from '../src/controller.mjs'
import { serveGateway } from '../src/gateway.mjs'
import { Store, digest, socketPath } from '../src/state.mjs'

const origin = 'https://demo.invalid'
const secret = 'ab1_' + 's'.repeat(43)
const signal = () => new AbortController().signal

// Use the real controller, scopes and key store. No Chromium, credentials or provider processes.
function fixture(t, provider) {
  const dir = mkdtempSync(join(tmpdir(), 'ordn-private-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const app = new Controller({ dir, provider, chatURL: 'https://chat.invalid/' })
  const { store, windows } = app
  const { instance: locked, token } = store.create({ kind: 'protected', name: 'Только я' })
  assert.equal(token, null)
  function open(instance) {
    const s = {
      instance,
      enabled: instance.kind === 'agent',
      chat: {},
      tabIds: new WeakMap(),
      userTabs: new WeakMap(),
      owners: new WeakMap(),
      contexts: new Map(),
    }
    windows.sessions.set(instance.id, s)
    return s
  }
  return { app, store, windows, locked, session: open(locked), open }
}

test('only the human can navigate protected tabs, even with stale automation state', async (t) => {
  const { app, store, windows, locked, session } = fixture(t)
  const seen = []
  const page = {
    isClosed: () => false,
    url: () => origin + '/private',
    goto: async (url) => seen.push(url),
    bringToFront: async () => {},
    title: () => assert.fail('private title read'),
  }
  session.contexts.set('', { pages: () => [page], newPage: async () => page })
  const urls = ['https://outside.invalid/a?b=1', 'http://manual.invalid:8080/local']
  for (const url of urls) await windows.newWebTab(locked, url)
  assert.deepEqual(seen, urls)
  for (const op of ['control', 'site', 'key', 'revoke', 'account', 'accountTab', 'login', 'send'])
    await assert.rejects(app.call(locked, { op, enabled: true, useBrowser: true }), /Только я/)
  assert.throws(() => store.issue(locked, 'test'))
  assert.throws(() => store.issue({ ...locked, kind: 'agent' }, 'test'))
  assert.throws(() => store.create({ kind: 'protected', name: 'duplicate', sites: [origin] }))

  session.enabled = true
  locked.sites.push(origin)
  locked.accountIds.push(store.account('Fixture', origin).id)
  locked.keys.push({ id: 'stale', name: 'Private key', hash: digest(secret), until: Date.now() + 60000 })
  assert.throws(() => store.lookup(secret), /недействителен/)
  const view = app.view(locked)
  assert.equal(view.tabs.length, 1)
  assert.equal(view.instances[0].enabled, false)
  assert.deepEqual([view.keys, view.sites, view.accountIds, view.instances[0].external], [[], [], [], []])
  await assert.rejects(app.action(locked, 'stale', signal(), 'list_tabs', {}))
  for (const i of [locked, { ...locked, kind: 'agent' }]) {
    const scope = windows.scope(i, signal(), 'stale')
    assert.deepEqual(scope.accounts, [])
    assert.deepEqual(scope.pages(), [])
    assert.equal(scope.allowURL(origin), false)
    await assert.rejects(execute('list_tabs', {}, scope))
    await assert.rejects(execute('open_tab', { url: origin }, scope))
    await assert.rejects(scope.newPage(origin))
  }
  assert.deepEqual(seen, urls)
  assert.equal(app.events.size, 0)
})

test('plain chat sends only the selected transcript and never interprets a tool request', async (t) => {
  const requests = []
  const text = JSON.stringify({ tool: 'list_tabs', args: {} })
  const { app, locked, windows } = fixture(t, async function* ({ messages, instructions }) {
    requests.push({ messages, instructions })
    yield text
  })
  for (const method of ['accounts', 'webTabs', 'scope'])
    windows[method] = () => assert.fail('plain chat accessed ' + method)
  const thread = locked.threads[0]
  thread.messages.push({ role: 'user', content: 'first', privateMetadata: secret })
  const send = () => app.call(locked, { op: 'send', text: 'next', provider: 'mock', thread: thread.id })
  await send()
  await setImmediate()
  assert.deepEqual(requests, [
    {
      instructions: '',
      messages: [
        { role: 'user', content: 'first' },
        { role: 'user', content: 'next' },
      ],
    },
  ])
  assert.equal(thread.messages.at(-1).content, text)
  assert.equal(app.events.size, 0)
  thread.messages.push({ role: 'assistant', content: secret })
  await send()
  await setImmediate()
  assert.match(thread.error, /ключ доступа/)
  assert.equal(requests.length, 1)
})

test('created workspace and its key stay separate from the protected session and chat', async (t) => {
  const { app, store, windows, locked, session, open } = fixture(t)
  const { id, token } = await app.call(locked, { op: 'create', kind: 'agent', name: 'Work', sites: [origin] })
  const { i, key } = store.lookup(token)
  assert.equal(i.id, id)
  assert.notEqual(i.id, locked.id)
  assert.equal(locked.keys.length, 0)
  const work = open(i)
  const privateThread = locked.threads[0].id
  await assert.rejects(app.call(i, { instance: locked.id, op: 'control', enabled: false }))
  await assert.rejects(app.call(i, { op: 'send', thread: privateThread, text: 'wrong thread' }))
  await assert.rejects(app.action(i, privateThread, signal(), 'list_tabs', {}))
  assert.ok(!JSON.stringify(app.view(i, privateThread)).includes(privateThread))
  assert.equal(windows.scope(locked, signal(), key.id).isActive(), false)
  for (const ctx of [{ s: session }, { s: work, login: true }, { s: work, temporary: true }]) {
    work.contexts.set('', {
      ...ctx,
      pages: () => assert.fail('private context read'),
      newPage: () => assert.fail('private context opened'),
    })
    const scope = windows.scope(i, signal(), key.id)
    assert.deepEqual(await execute('list_tabs', {}, scope), { tabs: [] })
    await assert.rejects(scope.newPage(origin))
  }
})

test('disabled and superseded grants cannot release account metadata or late results', async (t) => {
  const { app, store, windows, open } = fixture(t)
  const a = store.account('Work', origin)
  const { instance: i, token } = store.create({ kind: 'personal', name: 'W', accountIds: [a.id] })
  const s = open(i)
  const scope = () => windows.scope(i, signal(), i.keys[0].id)
  const control = (enabled) => app.call(i, { op: 'control', enabled })
  const disabled = scope()
  await control(true)
  const current = scope()
  assert.deepEqual(disabled.accounts, [])
  assert.deepEqual(current.accounts, [{ name: 'Work', origin }])
  const title = Promise.withResolvers()
  const page = { url: () => origin, isClosed: () => false, title: () => title.promise }
  s.contexts.set(a.id, { pages: () => [page] })
  const pending = app.external({ token, name: 'list_tabs', args: {} }, signal())
  await control(false)
  await control(true)
  title.resolve('sensitive')
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(current.accounts, [])
  await assert.rejects(execute('list_tabs', {}, current))
  const fresh = scope()
  assert.equal(fresh.accounts.length, 1)
  store.revoke(i, fresh.owner)
  await assert.rejects(execute('list_tabs', {}, fresh))
  assert.equal(windows.scope(i, signal(), fresh.owner).isActive(), false)
})

test('a failed save cannot activate a grant or keep a revoked grant alive', async (t) => {
  const { app, store, windows, open } = fixture(t)
  const { instance: i } = store.create({ kind: 'agent', name: 'Work', sites: [origin] })
  const s = open(i)
  const grant = windows.scope(i, signal(), i.keys[0].id)
  assert.equal(grant.isActive(), true)
  store.save = () => {
    throw new Error('test write error')
  }
  await assert.rejects(app.call(i, { op: 'control', enabled: false }), /write error/)
  assert.equal(grant.isActive(), false)
  await assert.rejects(app.call(i, { op: 'site', value: 'extra.invalid' }), /write error/)
  assert.deepEqual(i.sites, [origin])
  await assert.rejects(
    app.call(i, { op: 'control', enabled: true, sites: ['extra.invalid'], confirmActions: false }),
    /write error/,
  )
  assert.equal(s.enabled, false)
  assert.equal(s.confirmActions, true)
  assert.equal(i.paused, true)
  assert.deepEqual(i.sites, [origin])
})

test('tool results containing access keys cannot be sent back to the model', async (t) => {
  const requests = []
  const { app, store, open } = fixture(t, async function* ({ messages }) {
    requests.push(messages.slice())
    yield JSON.stringify({ tool: 'list_tabs', args: {} })
  })
  const { instance: i } = store.create({ kind: 'agent', name: 'Work', sites: [origin] })
  const s = open(i)
  const page = { url: () => origin, isClosed: () => false, title: async () => secret }
  s.contexts.set('', { pages: () => [page] })
  const thread = i.threads[0]
  await app.call(i, { op: 'send', text: 'test', provider: 'mock', thread: thread.id, useBrowser: true })
  await setImmediate()
  assert.equal(app.jobs.size, 0)
  assert.deepEqual(requests, [[{ role: 'user', content: 'test' }]])
  assert.match(thread.error, /Access key/)
  assert.ok(!JSON.stringify(thread).includes(secret))
  const args = { url: origin + '/?key=' + secret }
  await assert.rejects(app.action(i, thread.id, signal(), 'open_tab', args), /Access keys/)
})

test('restoring profiles rejects shared partition and chat IDs and protected grants', (t) => {
  const { store } = fixture(t)
  store.create({ kind: 'agent', name: 'Work' })
  for (const change of [
    (p, w) => (w.id = p.id),
    (p, w) => (w.threads[0].id = p.threads[0].id),
    (p, w) => (p.keys = w.keys.splice(0)),
    (p) => p.sites.push(origin),
    (p) => (p.kind = 'unknown'),
  ]) {
    const data = structuredClone(store.data)
    change(...data.instances)
    writeFileSync(store.path, JSON.stringify(data))
    assert.throws(() => new Store(store.dir), /профилей/)
  }
})

test('local gateway does not disclose stale keys, private results or host errors', async (t) => {
  const { app, store, locked, open } = fixture(t)
  const { instance: i, token } = store.create({ kind: 'agent', name: 'Work', sites: [origin] })
  const s = open(i)
  locked.keys.push({ id: 'stale', hash: digest(secret), until: Date.now() + 60000 })
  const server = await serveGateway(app)
  t.after(() => server.close())
  const call = (key, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: socketPath(store.dir),
          method: 'POST',
          path: '/tool',
          headers: { authorization: 'Bearer ' + key, ...headers },
        },
        (res) => {
          let body = ''
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () => resolve(JSON.parse(body)))
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify({ name: 'list_tabs', args: {} }))
    })
  assert.deepEqual(await call(token), { data: { tabs: [] } })
  assert.ok((await call(token, { origin })).error)
  assert.ok((await call(secret)).error)
  const page = { url: () => origin, isClosed: () => false, title: async () => secret }
  s.contexts.set('', { pages: () => [page] })
  const withheld = await call(token)
  assert.ok(withheld.error && !JSON.stringify(withheld).includes(secret))
  app.external = async () => {
    throw new Error('private data ' + secret)
  }
  const error = await call(token)
  assert.ok(error.error && !JSON.stringify(error).includes('private data'))
})
