import http from 'node:http'
import net from 'node:net'
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs'
import { socketPath } from './state.mjs'

export async function serveGateway(controller) {
  const file = socketPath(controller.store.dir)
  if (existsSync(file)) {
    if (!lstatSync(file).isSocket()) throw new Error('Путь сокета занят')
    const stale = await new Promise((resolve) => {
      const check = net.connect(file).once('connect', () => {
        check.destroy()
        resolve(false)
      })
      check.once('error', (e) => resolve(e.code === 'ECONNREFUSED'))
    })
    if (!stale) throw new Error('Agent Browser уже запущен')
    unlinkSync(file)
  }
  const server = http.createServer(async (req, res) => {
    const ac = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) ac.abort()
    })
    const write = (data) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    try {
      if (req.method !== 'POST' || req.url !== '/tool' || req.headers.origin) throw new Error('Недоступно')
      let bytes = 0,
        body = []
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 65536) throw new Error('Слишком большой запрос')
        body.push(chunk)
      }
      const { name, args } = JSON.parse(Buffer.concat(body))
      const token = /^Bearer (ab1_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
      write({ data: await controller.external({ token, name, args }, ac.signal) })
    } catch (error) {
      write({ error: error instanceof SyntaxError ? 'Ошибка запроса' : error.message.slice(0, 200) })
    }
  })
  server.requestTimeout = 15000
  await new Promise((ok, bad) => server.once('error', bad).listen(file, ok))
  chmodSync(file, 0o600)
  return server
}
