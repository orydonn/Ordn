import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Controller } from '../src/controller.mjs'

function stub(t, provider) {
  const dir = mkdtempSync(join(tmpdir(), 'ab-events-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const app = new Controller({ dir, provider })
  const { instance: i } = app.store.create({ name: 'Test', kind: 'agent', sites: ['demo.invalid'] }, false)
  app.windows.sessions.set(i.id, {
    instance: i,
    owners: new WeakMap(),
    chat: {},
    tabs: new Map(),
    contexts: new Map(),
  })
  const id = i.threads[0].id
  const send = async (text, useBrowser = false) => {
    await app.call(i, { op: 'send', thread: id, text, provider: 'mock', useBrowser })
    await setImmediate()
    assert.equal(app.jobs.size, 0)
  }
  return { app, i, id, send }
}

test('access keys are blocked before entering chat history or reaching a provider', async (t) => {
  let calls = 0
  const { app, i, id, send } = stub(t, async function* () {
    calls++
    yield 'unused'
  })
  for (const prefix of ['sk-proj-', 'ab1_', 'ghp_', '%73k-']) {
    await assert.rejects(send('Example ' + prefix + 'A'.repeat(44)), /ключ доступа/)
  }
  assert.equal(calls, 0)
  assert.deepEqual(app.view(i, id).thread.messages, [])
})

test('thread deltas handle missed versions, switches, clear, failures and a new turn', async (t) => {
  const { app, i, id, send } = stub(t, async function* ({ messages }) {
    if (messages.at(-1).content === 'fail') throw new Error('test failure')
    yield 'stream'
    yield 'ed'
  })
  const view = (known) => app.view(i, id, known)
  const known = () => ({ id, version: view().threadVersion })
  const original = known()
  assert.equal(view(original).thread, null)
  await send('first')
  const afterFirst = known()
  assert.deepEqual(
    view(original).thread.messages.map((m) => m.content),
    ['first', 'streamed'],
  )
  await send('second')
  assert.equal(view(afterFirst).threadFrom, 2)
  assert.deepEqual(
    view(afterFirst).thread.messages.map((m) => m.content),
    ['second', 'streamed'],
  )
  assert.equal(view(original).thread.messages.length, 4)
  assert.equal(view(known()).thread, null)
  assert.equal(app.view(i, app.store.addThread(i), known()).thread.name, 'Агент 2')
  const afterSecond = known()
  await send('fail')
  const failure = view(afterSecond)
  assert.equal(failure.threadFrom, 4)
  assert.equal(failure.thread.error, 'test failure')
  assert.equal(failure.thread.messages.length, 1)
  await app.call(i, { op: 'clear', thread: id })
  assert.deepEqual(view(afterSecond).thread.messages, [])
  await send('after clear')
  assert.equal(view(afterSecond).threadFrom, 0)
  assert.equal(view(afterSecond).thread.messages.length, 2)
  assert.equal(view().thread.error, undefined)
})

test('handoff validates the entire site list and writes permissions only once', async (t) => {
  const { app, i, send } = stub(t, async function* ({ instructions }) {
    yield JSON.stringify({ answer: instructions })
  })
  const realSave = app.store.save.bind(app.store)
  let saves = 0
  app.store.save = () => {
    saves++
    realSave()
  }
  const grant = (sites) => app.call(i, { op: 'control', enabled: true, sites })
  const session = app.windows.sessions.get(i.id)
  await assert.rejects(grant(['a.invalid', 'http://b.invalid']))
  await assert.rejects(grant(Array.from({ length: 30 }, (_, n) => n + '.invalid')))
  assert.equal(saves, 0)
  assert.ok(!session.enabled)
  assert.deepEqual(i.sites, ['https://demo.invalid'])
  await grant(['a.invalid', 'a.invalid', 'b.invalid'])
  assert.deepEqual(i.sites, ['https://demo.invalid', 'https://a.invalid', 'https://b.invalid'])
  assert.equal(saves, 1)
  assert.equal(session.enabled, true)
  await assert.rejects(grant(['c.invalid']))
  const { token } = app.store.create({ name: 'Another', kind: 'agent' })
  assert.equal(saves, 2)
  assert.ok(app.store.lookup(token))
  await send('start', true)
  assert.match(i.threads[0].messages.at(-1).content, /сразу вызови open_tab/)
  session.tabs.set('one', {})
  await send('continue', true)
  assert.match(i.threads[0].messages.at(-1).content, /Сначала узнай состояние через list_tabs/)
})
