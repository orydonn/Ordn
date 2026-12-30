import childProcess from 'node:child_process'
import fs from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { containsAccessKey } from './omnibox.mjs'

const MAX_INPUT = 256 * 1024
const MAX_OUTPUT = 128 * 1024
const MAX_WIRE = 8 * 1024 * 1024
const CODEX_DISCOVERY_TTL_MS = 2_000
const DEFAULT_INSTRUCTIONS =
  'Отвечай на языке пользователя. Ты видишь только сообщения чата. Не утверждай, что выполнил действия в браузере или на компьютере.'
const CODEX_FAILURE =
  'Codex не завершил запрос. Проверьте вход через ChatGPT в Codex CLI и доступность модели.'

// Only these messages can cross the boundary to the browser. Provider errors can contain credentials.
class ChatError extends Error {}

function findCodex(searchPath, home) {
  const dirs = [...searchPath.split(delimiter), join(home, '.local', 'bin')]
  for (const dir of dirs.filter(isAbsolute)) {
    const file = join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex')
    try {
      fs.accessSync(file, fs.constants.X_OK)
      if (fs.statSync(file).isFile()) return file
    } catch {
      /* Continue with the next location. */
    }
  }
}

// Only UI snapshots may reuse a hit or miss. Login and chat always resolve the executable afresh.
let codexDiscovery
function codexPath({ allowCached = false } = {}) {
  const searchPath = process.env.PATH ?? ''
  const home = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME']
  if (
    allowCached &&
    codexDiscovery?.searchPath === searchPath &&
    codexDiscovery.home === home &&
    performance.now() < codexDiscovery.expiresAt
  ) {
    return codexDiscovery.file
  }
  const file = findCodex(searchPath, home || homedir())
  codexDiscovery = { searchPath, home, file, expiresAt: performance.now() + CODEX_DISCOVERY_TTL_MS }
  return file
}

let temporaryKey = ''
let inheritedKey = ''
// The desktop main process keeps the provider key in memory. Newly created
// renderer and utility processes must not inherit it through their environment.
export function takeProviderKey() {
  inheritedKey = process.env.OPENAI_API_KEY?.trim() || ''
  delete process.env.OPENAI_API_KEY
}
let loginActive = false
export function setTemporaryKey(value) {
  if (typeof value !== 'string' || (value !== '' && !/^sk-[A-Za-z0-9_-]{16,512}$/.test(value)))
    throw new ChatError('Проверьте формат ключа OpenAI API.')
  temporaryKey = value
}
function codexEnv() {
  const env = {}
  // CLI launchers may resolve helpers via PATH. Never search the working directory.
  const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter)
  if (path) env.PATH = path
  for (const name of ['HOME', 'USER', 'TMPDIR', 'CODEX_HOME', 'LANG', 'SystemRoot', 'USERPROFILE']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}
// Only an explicit click in the trusted UI can start the official OAuth flow.
export async function loginCodex() {
  const file = codexPath()
  if (!file || loginActive) throw new ChatError('Codex CLI недоступен или вход уже начат.')
  loginActive = true
  try {
    await new Promise((ok, bad) => {
      const cli = childProcess.spawn(file, ['login'], {
        cwd: tmpdir(),
        env: codexEnv(),
        shell: false,
        stdio: 'ignore',
        timeout: 180000,
      })
      cli.once('error', bad)
      cli.once('exit', (code) => (code === 0 ? ok() : bad()))
    })
  } catch {
    // Both synchronous spawn errors and error events can contain local paths.
    throw new ChatError('Вход не завершён. Можно выполнить codex login в терминале.')
  } finally {
    loginActive = false
  }
}

export function listProviders() {
  const cli = Boolean(codexPath({ allowCached: true }))
  const api = Boolean(temporaryKey || inheritedKey || process.env.OPENAI_API_KEY?.trim())
  return [
    {
      id: 'codex',
      label: 'Codex · ChatGPT',
      available: cli,
      ...(!cli && { reason: 'Установите Codex CLI и войдите через ChatGPT.' }),
    },
    {
      id: 'openai',
      temporary: Boolean(temporaryKey),
      label: 'OpenAI API',
      available: api,
      ...(!api && { reason: 'Задайте OPENAI_API_KEY при запуске приложения.' }),
    },
  ]
}

function validate(messages, instructions) {
  if (
    typeof instructions !== 'string' ||
    !Array.isArray(messages) ||
    !messages.length ||
    messages.length > 512
  ) {
    throw new ChatError('Некорректная или слишком длинная история чата.')
  }
  let bytes = Buffer.byteLength(instructions)
  const input = []
  for (const message of messages) {
    const { role, content } = message ?? {}
    if (!['user', 'assistant'].includes(role) || typeof content !== 'string' || !content.trim()) {
      throw new ChatError('Ожидаются текстовые сообщения пользователя или ассистента.')
    }
    bytes += Buffer.byteLength(content)
    if (bytes > MAX_INPUT) throw new ChatError('История превышает 256 КиБ. Начните новый чат.')
    input.push({ role, content })
  }
  // Restored history and previous assistant turns bypass the new-message check.
  if (containsAccessKey(instructions) || input.some(({ content }) => containsAccessKey(content))) {
    throw new ChatError('В запросе обнаружен ключ доступа. Начните новый чат без ключей.')
  }
  return input
}

async function* lines(source) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = '',
    bytes = 0
  for await (const chunk of source) {
    bytes += chunk.byteLength
    if (bytes > MAX_WIRE) throw new ChatError('Превышен размер потока провайдера.')
    const parts = (buffer + decoder.decode(chunk, { stream: true })).split('\n')
    buffer = parts.pop()
    for (const line of parts) yield line.replace(/\r$/, '')
  }
  buffer += decoder.decode()
  if (buffer) yield buffer
}

async function* events(source) {
  let data = []
  for await (const line of lines(source)) {
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
    if (line || !data.length) continue
    const event = data.join('\n')
    if (event === '[DONE]') return
    yield JSON.parse(event)
    data = []
  }
}

const isAnswer = (item) => item.phase == null || item.phase === 'final_answer'

async function* openai(input, instructions, signal) {
  const key = temporaryKey || inheritedKey || process.env.OPENAI_API_KEY?.trim()
  if (!key) throw new ChatError('Задайте OPENAI_API_KEY при запуске приложения.')
  const model = process.env.OPENAI_MODEL?.trim() || 'gpt-5.4-mini'
  if (containsAccessKey(model)) throw new ChatError('Проверьте имя модели OpenAI API.')
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({
      model,
      input,
      instructions,
      stream: true,
      store: false,
      tools: [],
      tool_choice: 'none',
      max_output_tokens: 8192,
    }),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    if (response.status === 401) throw new ChatError('OpenAI API отклонил ключ.')
    if (response.status === 429) throw new ChatError('Достигнут лимит OpenAI API.')
    throw new ChatError('Ошибка OpenAI API (HTTP ' + response.status + ').')
  }
  const answers = new Set()
  for await (const event of events(response.body)) {
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const { item, output_index: index } = event
      if (!['message', 'reasoning'].includes(item?.type) || !Number.isInteger(index)) {
        throw new ChatError('OpenAI API прислал неожиданный тип ответа.')
      }
      answers.delete(index)
      if (
        event.type === 'response.output_item.added' &&
        item.type === 'message' &&
        item.role === 'assistant' &&
        isAnswer(item)
      ) {
        answers.add(index)
      }
    }
    if (event.type === 'response.completed') return
    if (['response.incomplete', 'response.failed', 'error'].includes(event.type)) {
      throw new ChatError('OpenAI API не завершил ответ.')
    }
    if (
      answers.has(event.output_index) &&
      ['response.output_text.delta', 'response.refusal.delta'].includes(event.type)
    ) {
      yield event.delta
    }
  }
  throw new ChatError('Поток OpenAI API прервался до подтверждения ответа.')
}

function threadParams(instructions) {
  return {
    modelProvider: 'openai',
    sandbox: 'read-only',
    approvalPolicy: 'never',
    isolatedDynamicTools: true,
    ephemeral: true,
    environments: [],
    baseInstructions:
      'You are a browser chat assistant. Input is a JSON transcript. Respond to the last user message using previous messages as context. Reply directly without calling tools.',
    developerInstructions: instructions,
    // Isolation requires a function definition. There is deliberately no handler for any tool.
    dynamicTools: [
      {
        type: 'function',
        name: 'unavailable',
        description: 'Unavailable. Do not call.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ],
  }
}

function isolatedThread(result) {
  const empty = (list) => Array.isArray(list) && list.length === 0
  const thread = result?.thread
  if (
    result?.isolatedDynamicTools !== true ||
    result.modelProvider !== 'openai' ||
    // Reject conflicting policy echoes even on a thread with no execution environments.
    (result.approvalPolicy !== undefined && result.approvalPolicy !== 'never') ||
    (result.sandbox !== undefined &&
      (result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false)) ||
    thread?.ephemeral !== true ||
    (thread.modelProvider !== undefined && thread.modelProvider !== 'openai') ||
    typeof thread.id !== 'string' ||
    !thread.id ||
    !empty(thread.environments) ||
    !empty(result.instructionSources)
  ) {
    throw new ChatError('Codex CLI не подтвердил изоляцию чата. Обновите Codex CLI.')
  }
  return thread.id
}

async function* codex(input, instructions, signal) {
  const file = codexPath()
  if (!file) throw new ChatError('Codex CLI не найден.')
  const env = codexEnv()
  const child = childProcess.spawn(file, ['app-server', '--stdio', '--forced-login-method', 'chatgpt'], {
    env,
    cwd: tmpdir(),
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const fail = () => child.stdout.destroy(new ChatError(CODEX_FAILURE))
  child.on('error', fail)
  child.stdin.on('error', fail)
  const stop = () => {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
    child.stdout.destroy()
  }
  signal.addEventListener('abort', stop, { once: true })
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n')
  let pending = 1,
    threadId,
    turnId
  const streaming = new Set()
  const sent = new Set()
  try {
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'agent_browser', title: 'Agent Browser', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      },
    })
    for await (const line of lines(child.stdout)) {
      signal.throwIfAborted()
      if (!line.trim()) continue
      const { id, method, result, error, params } = JSON.parse(line)
      if (id !== undefined) {
        // Fail closed on server requests (tools, approvals, user input, MCP, etc.).
        if (method !== undefined || id !== pending || id > 3 || error || !result) {
          throw new ChatError(CODEX_FAILURE)
        }
        pending++
        if (id === 1) {
          send({ method: 'initialized', params: {} })
          send({ id: 2, method: 'thread/start', params: threadParams(instructions) })
        } else if (id === 2) {
          threadId = isolatedThread(result)
          send({
            id: 3,
            method: 'turn/start',
            params: {
              threadId,
              input: [{ type: 'text', text: JSON.stringify(input), text_elements: [] }],
            },
          })
        } else if (id === 3) {
          turnId = result.turn?.id
          if (typeof turnId !== 'string' || !turnId) throw new ChatError(CODEX_FAILURE)
        }
        continue
      }
      if (!turnId || params?.threadId !== threadId) continue
      if (method === 'turn/completed' && params.turn?.id === turnId) {
        if (params.turn.status !== 'completed') throw new ChatError(CODEX_FAILURE)
        return
      }
      if (params.turnId !== turnId) continue
      const item = params.item
      if (method === 'item/started' || method === 'item/completed') {
        if (!['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(item?.type)) {
          throw new ChatError(CODEX_FAILURE)
        }
        if (item.type !== 'agentMessage' || !isAnswer(item)) continue
        if (typeof item.id !== 'string' || !item.id) throw new ChatError(CODEX_FAILURE)
        if (method === 'item/started') streaming.add(item.id)
        else {
          streaming.delete(item.id)
          if (!sent.has(item.id)) yield item.text
        }
      }
      if (method === 'item/agentMessage/delta' && streaming.has(params.itemId)) {
        sent.add(params.itemId)
        yield params.delta
      }
    }
    throw new ChatError(CODEX_FAILURE)
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}

export async function* streamChat({ provider, messages, instructions = '', signal }) {
  const run = provider === 'codex' ? codex : provider === 'openai' ? openai : null
  if (!run) throw new ChatError('Неизвестный провайдер чата.')
  const input = validate(messages, instructions)
  const timeout = AbortSignal.timeout(180_000)
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
  let bytes = 0
  try {
    deadline.throwIfAborted()
    for await (const delta of run(input, instructions.trim() || DEFAULT_INSTRUCTIONS, deadline)) {
      deadline.throwIfAborted()
      if (typeof delta !== 'string') throw new ChatError('Провайдер прислал некорректный ответ.')
      if (!delta) continue
      bytes += Buffer.byteLength(delta)
      if (bytes > MAX_OUTPUT) throw new ChatError('Ответ превышает 128 КиБ.')
      yield delta
    }
    deadline.throwIfAborted()
    if (!bytes) throw new ChatError('Провайдер вернул пустой ответ.')
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Запрос отменён.', 'AbortError')
    if (timeout.aborted) throw new ChatError('Провайдер не ответил за три минуты.')
    if (error instanceof ChatError) throw error
    throw new ChatError(provider === 'codex' ? CODEX_FAILURE : 'Не удалось прочитать ответ OpenAI API.')
  }
}
