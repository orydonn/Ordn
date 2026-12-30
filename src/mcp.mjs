import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { tools } from './actions.mjs'
import { home, desktopDirectory, socketPath } from './state.mjs'

const desktop = socketPath(desktopDirectory(true))
const development = socketPath(desktopDirectory(false))
const endpoint = process.env.AGENT_BROWSER_HOME
  ? socketPath(home)
  : ([desktop, development].find(existsSync) ?? socketPath(home))
const token = process.env.AGENT_BROWSER_KEY
delete process.env.AGENT_BROWSER_KEY
if (!/^ab1_[A-Za-z0-9_-]{43}$/.test(token)) {
  process.stderr.write('Задайте AGENT_BROWSER_KEY в окружении MCP-клиента.\n')
  process.exit(1)
}
const jobs = new Map()
function call(id, name, args) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        method: 'POST',
        socketPath: endpoint,
        path: '/tool',
        timeout: 22000,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      },
      (res) => {
        let input = ''
        res.setEncoding('utf8')
        res.on('data', (s) => {
          input += s
        })
        res.on('error', reject)
        res.on('end', () => {
          try {
            resolve(JSON.parse(input))
          } catch {
            reject()
          }
        })
      },
    )
    jobs.set(id, req)
    req.on('timeout', () => req.destroy())
    req.on('error', reject)
    req.end(JSON.stringify({ name, args }))
  }).finally(() => jobs.delete(id))
}
const reply = (id, payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')
const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return reply(null, { error: { code: -32700, message: 'Parse error' } })
  }
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string')
    return reply(null, { error: { code: -32600, message: 'Invalid request' } })
  const { id, method, params = {} } = msg
  if (method === 'notifications/cancelled') jobs.get(params?.requestId)?.destroy()
  if (id == null) return
  if (method === 'initialize')
    return reply(id, {
      result: {
        protocolVersion: supported.includes(params?.protocolVersion) ? params.protocolVersion : supported[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-browser', version: '0.1.0' },
      },
    })
  if (method === 'ping') return reply(id, { result: {} })
  if (method === 'tools/list') return reply(id, { result: { tools } })
  if (method !== 'tools/call') return reply(id, { error: { code: -32601, message: 'Method not found' } })
  if (!tools.some((t) => t.name === params?.name) || jobs.has(id))
    return reply(id, { error: { code: -32602, message: 'Invalid params' } })
  const { data, error } = await call(id, params.name, params.arguments ?? {}).catch(() => ({
    error: 'Браузер недоступен или запрос отменён',
  }))
  reply(id, {
    result: { isError: !!error, content: [{ type: 'text', text: error || JSON.stringify(data) }] },
  })
})
rl.on('close', () => {
  for (const r of jobs.values()) r.destroy()
})
