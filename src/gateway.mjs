import http from 'node:http'
import net from 'node:net'
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs'
import { ActionError } from './actions.mjs'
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
    const write = (data) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    }
    try {
      const token = /^Bearer (ab1_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
      if (req.method !== 'POST' || req.url !== '/tool' || req.headers.origin !== undefined || !token)
        return write({ error: 'Недоступно' })
      let bytes = 0,
        body = []
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 65536) return write({ error: 'Слишком большой запрос' })
        body.push(chunk)
      }
      const { name, args } = JSON.parse(Buffer.concat(body))
      write({ data: await controller.external({ token, name, args }, ac.signal) })
    } catch (error) {
      // Only fixed tool errors are public. Native failures may include URLs or profile data.
      write({ error: error instanceof ActionError ? error.message : 'Проверьте запрос, ключ и передачу управления' })
    }
  })
  server.requestTimeout = 15000
  await new Promise((ok, bad) => server.once('error', bad).listen(file, ok))
  chmodSync(file, 0o600)
  return server
}
