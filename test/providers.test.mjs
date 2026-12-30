import assert from 'node:assert/strict'
import { test } from 'node:test'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { listProviders, loginCodex, streamChat } from '../src/providers.mjs'

const messages = [
  { role: 'user', content: 'Привет' },
  { role: 'assistant', content: 'Да' },
  { role: 'user', content: 'Повтори $(date)' },
]
const api = { provider: 'openai', messages, instructions: 'Return JSON.' }
const cli = { ...api, provider: 'codex' }
const withMetadata = messages.map((message) => ({
  ...message,
  url: 'https://private.invalid/',
  cookies: 'private-cookie',
  account: 'private-account',
}))
const collect = async (request) => Array.fromAsync(streamChat(request))
const executable = process.platform === 'win32' ? 'codex.exe' : 'codex'

function mockEnvironment(t, executables) {
  const prev = process.env
  process.env = { PATH: '/mock', OPENAI_API_KEY: 'test-secret', PRIVATE_BROWSER_TOKEN: 'never-forward' }
  t.after(() => {
    process.env = prev
  })
  t.mock.method(fs, 'accessSync', (file) => {
    if (executables && !executables.has(file)) throw new Error('ENOENT')
  })
  t.mock.method(fs, 'statSync', () => ({ isFile: () => true }))
}

test('discovery reports configuration, without returning secrets or spawning a CLI', (t) => {
  mockEnvironment(t)
  const spawn = t.mock.method(childProcess, 'spawn', () => assert.fail())
  assert.deepEqual(
    listProviders().map((p) => [p.id, p.available]),
    [
      ['codex', true],
      ['openai', true],
    ],
  )
  assert.doesNotMatch(JSON.stringify(listProviders()), /test-secret|never-forward/)
  delete process.env.OPENAI_API_KEY
  assert.equal(listProviders()[1].available, false)
  assert.equal(spawn.mock.callCount(), 0)
})

test('discovery caches hits and misses without extending their lifetime on each snapshot', (t) => {
  const files = new Set()
  mockEnvironment(t, files)
  t.mock.method(childProcess, 'spawn', () => assert.fail())
  let now = 0
  t.mock.method(performance, 'now', () => now)
  process.env.PATH = resolve('mock-discovery')
  const file = join(process.env.PATH, executable)
  const probes = () => [fs.accessSync.mock.callCount(), fs.statSync.mock.callCount()]
  function checkSnapshots(available) {
    const before = probes()
    for (let i = 0; i < 100; i++) assert.equal(listProviders()[0].available, available)
    assert.deepEqual(probes(), before)
  }

  assert.equal(listProviders()[0].available, false)
  assert.ok(fs.accessSync.mock.callCount() > 0)
  files.add(file)
  now = 1_000
  checkSnapshots(false)
  now = 2_000
  assert.equal(listProviders()[0].available, true)
  assert.equal(fs.statSync.mock.callCount(), 1)
  files.delete(file)
  now = 3_000
  checkSnapshots(true)
  now = 4_000
  assert.equal(listProviders()[0].available, false)
})

test('changes to PATH or the fallback home invalidate discovery immediately', (t) => {
  const bin = resolve('mock-bin')
  const home = resolve('mock-home')
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  mockEnvironment(t, new Set([join(bin, executable), join(home, '.local', 'bin', executable)]))
  t.mock.method(childProcess, 'spawn', () => assert.fail())
  t.mock.method(performance, 'now', () => 0)
  process.env[homeKey] = resolve('mock-empty-home')
  process.env.PATH = bin
  assert.equal(listProviders()[0].available, true)
  process.env.PATH = resolve('mock-empty')
  assert.equal(listProviders()[0].available, false)
  process.env[homeKey] = home
  assert.equal(listProviders()[0].available, true)
  process.env[homeKey] = resolve('mock-empty-home')
  assert.equal(listProviders()[0].available, false)
  process.env.PATH = bin
  assert.equal(listProviders()[0].available, true)
})

test('login and chat recheck the executable before launch and update discovery', async (t) => {
  const files = new Set()
  mockEnvironment(t, files)
  t.mock.method(performance, 'now', () => 0)
  process.env.PATH = resolve('mock-launch')
  const file = join(process.env.PATH, executable)
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('exit', 0))
    return child
  })

  assert.equal(listProviders()[0].available, false)
  files.add(file)
  await loginCodex()
  assert.deepEqual(spawn.mock.calls[0].arguments.slice(0, 2), [file, ['login']])
  assert.deepEqual(spawn.mock.calls[0].arguments[2].env, { PATH: process.env.PATH })
  assert.equal(listProviders()[0].available, true)
  files.delete(file)
  await assert.rejects(collect(cli), /CLI не найден/)
  assert.equal(spawn.mock.callCount(), 1)
  assert.equal(listProviders()[0].available, false)
})

test('login hides synchronous and asynchronous CLI errors and releases the login lock', async (t) => {
  mockEnvironment(t)
  let sync = true
  t.mock.method(childProcess, 'spawn', () => {
    const error = new Error('test-secret')
    if (sync) throw error
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('error', error))
    return child
  })
  const safe = (err) => /Вход не завершён/.test(err.message) && !err.message.includes('test-secret')
  await assert.rejects(loginCodex(), safe)
  sync = false
  await assert.rejects(loginCodex(), safe)
})

test('bad input, oversize requests, and pre-cancelled prompts cannot start a request', async (t) => {
  mockEnvironment(t)
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail())
  await assert.rejects(collect({ ...api, provider: 'local' }), /Неизвестный/)
  await assert.rejects(collect({ ...api, messages: [{ role: 'system', content: 'x' }] }), /сообщения/)
  await assert.rejects(collect({ ...api, instructions: 'x'.repeat(262145) }), /256/)
  await assert.rejects(collect({ ...api, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(fetch.mock.callCount(), 0)
})

test('keys in restored history, instructions or API model never reach a provider', async (t) => {
  mockEnvironment(t)
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail())
  const spawn = t.mock.method(childProcess, 'spawn', () => assert.fail())
  const key = 'ab1_' + 'X'.repeat(43)
  for (const request of [api, cli]) {
    const history = [{ role: 'assistant', content: key }, ...messages]
    await assert.rejects(collect({ ...request, messages: history }), /ключ доступа/)
    await assert.rejects(collect({ ...request, instructions: '%73k-' + 'A'.repeat(32) }), /ключ доступа/)
  }
  process.env.OPENAI_MODEL = key
  await assert.rejects(collect(api), /имя модели/)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(spawn.mock.callCount(), 0)
})

function response(events) {
  const raw = Buffer.from(events.map((e) => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join(''))
  return new Response(
    new ReadableStream({
      start(c) {
        // Split even multi-byte characters and the CRLF separator.
        const size = raw.length > 2000 ? 16384 : 1
        for (let i = 0; i < raw.length; i += size) c.enqueue(raw.subarray(i, i + size))
        c.close()
      },
    }),
  )
}

const answer = {
  type: 'response.output_item.added',
  output_index: 1,
  item: { type: 'message', role: 'assistant' },
}

test('Responses API streams UTF-8 once, ignores commentary and explicitly requests no tools or storage', async (t) => {
  mockEnvironment(t)
  // Keep the captured startup key scoped to this test's module instance.
  const desktop = await import('../src/providers.mjs?desktop')
  desktop.takeProviderKey()
  assert.equal(process.env.OPENAI_API_KEY, undefined)
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    response([
      { type: 'response.output_text.delta', output_index: 1, delta: 'skip' },
      { ...answer, output_index: 0, item: { ...answer.item, phase: 'commentary' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'skip' },
      answer,
      { type: 'response.output_text.delta', output_index: 1, delta: 'Прив' },
      { type: 'response.output_text.delta', output_index: 1, delta: 'ет!' },
      { ...answer, type: 'response.output_item.done' },
      { type: 'response.output_text.delta', output_index: 1, delta: 'skip' },
      { type: 'response.completed' },
    ]),
  )
  const text = await Array.fromAsync(desktop.streamChat({ ...api, messages: withMetadata }))
  assert.deepEqual(text, ['Прив', 'ет!'])
  const [url, options] = fetch.mock.calls[0].arguments
  assert.equal(url, 'https://api.openai.com/v1/responses')
  assert.equal(options.redirect, 'error')
  assert.equal(options.credentials, 'omit')
  assert.equal(options.referrerPolicy, 'no-referrer')
  assert.equal(options.cache, 'no-store')
  assert.equal(options.headers.Authorization, 'Bearer test-secret')
  const body = JSON.parse(options.body)
  assert.equal(body.instructions, api.instructions)
  assert.deepEqual(body.input, messages)
  assert.equal(body.store, false)
  assert.equal(body.tool_choice, 'none')
  assert.deepEqual(body.tools, [])
})

test('Responses API rejects partial, failed, oversized and unauthenticated responses with safe diagnostics', async (t) => {
  mockEnvironment(t)
  const replies = [
    response([answer, { type: 'response.output_text.delta', output_index: 1, delta: 'partial' }]),
    response([{ type: 'response.failed', message: 'test-secret' }]),
    response([{ ...answer, item: { type: 'function_call', arguments: 'test-secret' } }]),
    response([answer, { type: 'response.output_text.delta', output_index: 1, delta: 'x'.repeat(131073) }]),
    new Response('test-secret', { status: 401 }),
    new Response('test-secret', { status: 429 }),
  ]
  t.mock.method(globalThis, 'fetch', async () => replies.shift())
  for (const match of [/прервался/, /не завершил/, /неожиданный/, /128/, /ключ/, /лимит/]) {
    await assert.rejects(
      collect(api),
      (error) => match.test(error.message) && !error.message.includes('test-secret'),
    )
  }
})

function mockCodex(t, { override = {}, onTurn } = {}) {
  mockEnvironment(t)
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.kill = t.mock.fn(() => {
    child.signalCode = 'SIGKILL'
  })
  const requests = []
  const emit = (obj) => child.stdout.write(Buffer.from(JSON.stringify(obj) + '\n'))
  const thread = { id: 'thread', ephemeral: true, environments: [] }
  child.stdin.on('data', (data) => {
    const req = JSON.parse(data.toString())
    requests.push(req)
    if (req.method === 'initialize') emit({ id: 1, result: {} })
    if (req.method === 'thread/start')
      emit({
        id: 2,
        result: {
          isolatedDynamicTools: true,
          thread,
          instructionSources: [],
          modelProvider: 'openai',
          approvalPolicy: 'never',
          sandbox: { type: 'readOnly', networkAccess: false },
          ...override,
        },
      })
    if (req.method === 'turn/start') {
      emit({ id: 3, result: { turn: { id: 'turn' } } })
      onTurn?.(emit, child)
    }
  })
  const spawn = t.mock.method(childProcess, 'spawn', () => child)
  return { spawn, requests, child }
}

test('Codex uses a private, ephemeral thread and streams only the matching answer', async (t) => {
  const { spawn, requests, child } = mockCodex(t, {
    onTurn(emit) {
      const send = (method, params) =>
        emit({ method, params: { threadId: 'thread', turnId: 'turn', ...params } })
      send('item/started', { item: { type: 'agentMessage', id: 'a', phase: 'commentary' } })
      send('item/agentMessage/delta', { itemId: 'a', delta: 'skip' })
      const item = { type: 'agentMessage', id: 'b', phase: 'final_answer' }
      send('item/started', { item })
      send('item/agentMessage/delta', { itemId: 'b', delta: 'skip', threadId: 'wrong' })
      send('item/agentMessage/delta', { itemId: 'b', delta: 'one' })
      send('item/agentMessage/delta', { itemId: 'b', delta: 'two' })
      send('item/completed', { item: { ...item, text: 'onetwo' } })
      send('item/agentMessage/delta', { itemId: 'b', delta: 'skip' })
      send('turn/completed', { turn: { id: 'turn', status: 'completed' } })
    },
  })
  const bin = resolve('mock-bin')
  const home = resolve('mock-codex-home')
  Object.assign(process.env, {
    PATH: ['', bin, '.', 'relative'].join(delimiter),
    CODEX_HOME: home,
    AGENT_BROWSER_HOME: 'private-profile',
    AGENT_BROWSER_KEY: 'private-key',
    NODE_OPTIONS: 'private-options',
    OPENAI_BASE_URL: 'https://private.invalid/',
  })
  assert.deepEqual(await collect({ ...cli, messages: withMetadata }), ['one', 'two'])
  const [, args, options] = spawn.mock.calls[0].arguments
  assert.deepEqual(args, ['app-server', '--stdio', '--forced-login-method', 'chatgpt'])
  assert.equal(options.shell, false)
  assert.deepEqual(options.env, { PATH: bin, CODEX_HOME: home })
  assert.deepEqual(
    requests.map((r) => r.method),
    ['initialize', 'initialized', 'thread/start', 'turn/start'],
  )
  const params = requests[2].params
  assert.equal(params.approvalPolicy, 'never')
  assert.equal(params.sandbox, 'read-only')
  assert.equal(params.developerInstructions, cli.instructions)
  assert.equal(params.isolatedDynamicTools, true)
  assert.equal(params.ephemeral, true)
  assert.deepEqual(params.environments, [])
  assert.deepEqual(JSON.parse(requests[3].params.input[0].text), messages)
  assert.equal(child.kill.mock.callCount(), 1)
})

for (const override of [
  { isolatedDynamicTools: false },
  { modelProvider: 'other' },
  { approvalPolicy: 'on-request' },
  { sandbox: { type: 'workspaceWrite', networkAccess: false } },
  { sandbox: { type: 'readOnly', networkAccess: true } },
  { thread: { id: 'x', ephemeral: false, environments: [] } },
  { thread: { id: 'x', ephemeral: true, environments: ['local'] } },
  { instructionSources: ['local'] },
]) {
  test('Codex blocks the prompt before an unsafe turn ' + JSON.stringify(override), async (t) => {
    const { requests, child } = mockCodex(t, { override })
    await assert.rejects(collect(cli), /изоляцию/)
    assert.equal(
      requests.some((r) => r.method === 'turn/start'),
      false,
    )
    assert.equal(child.kill.mock.callCount(), 1)
  })
}

test('Codex refuses tool requests and never leaks server error payloads', async (t) => {
  const { requests } = mockCodex(t, {
    onTurn(emit) {
      emit({ id: 11, method: 'item/tool/call', params: { tool: 'test-secret' } })
    },
  })
  await assert.rejects(
    collect(cli),
    (err) => /Codex/.test(err.message) && !err.message.includes('test-secret'),
  )
  assert.equal(requests.length, 4)
})

test('Codex stops on unexpected tool activity even without an approval request', async (t) => {
  const { child } = mockCodex(t, {
    onTurn(emit) {
      emit({
        method: 'item/started',
        params: { threadId: 'thread', turnId: 'turn', item: { type: 'mcpToolCall', name: 'test-secret' } },
      })
      emit({
        method: 'turn/completed',
        params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } },
      })
    },
  })
  await assert.rejects(
    collect(cli),
    (err) => /Codex/.test(err.message) && !err.message.includes('test-secret'),
  )
  assert.equal(child.kill.mock.callCount(), 1)
})

test('Codex stops the subprocess if the user cancels an active turn', async (t) => {
  const abort = new AbortController()
  const { child } = mockCodex(t, {
    onTurn() {
      setImmediate(() => abort.abort())
    },
  })
  await assert.rejects(collect({ ...cli, signal: abort.signal }), { name: 'AbortError' })
  assert.equal(child.kill.mock.callCount(), 1)
})

test('a session API key is temporary and never appears in provider metadata', async (t) => {
  mockEnvironment(t)
  const { setTemporaryKey } = await import('../src/providers.mjs')
  delete process.env.OPENAI_API_KEY
  assert.throws(() => setTemporaryKey('invalid'))
  const value = 'sk-' + 'test'.repeat(8)
  try {
    setTemporaryKey(value)
    assert.equal(listProviders()[1].available, true)
    assert.equal(listProviders()[1].temporary, true)
    assert(!JSON.stringify(listProviders()).includes(value))
  } finally {
    setTemporaryKey('')
  }
  assert.equal(listProviders()[1].available, false)
})
