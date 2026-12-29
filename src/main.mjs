import { Controller } from './controller.mjs'
import { serveUI } from './browser.mjs'
import { serveGateway } from './gateway.mjs'
import { InstancePanel } from './panel.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.umask(0o077)
const smoke = process.argv.includes('--smoke')
const dir = smoke ? mkdtempSync(join(tmpdir(), 'ab-')) : undefined
const ui = await serveUI()
const app = new Controller({ dir, chatURL: ui.url, headless: smoke })
if (process.platform === 'darwin' && !smoke) app.panel = new InstancePanel(app)
let gateway,
  closing = false
async function exit() {
  if (closing) return
  closing = true
  app.panel?.hide()
  gateway?.close()
  await app.windows.close()
  ui.close()
  if (smoke) rmSync(dir, { recursive: true, force: true })
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, exit)
try {
  gateway = await serveGateway(app)
  const personal = await app.start()
  if (smoke) {
    const session = app.windows.sessions.get(personal.id)
    await session.chat.getByText('Чем помочь?').waitFor({ timeout: 5000 })
    if (process.env.AGENT_BROWSER_FORK === '1') {
      const chats = session.chat.context().pages().filter((p) => p.url() === ui.url)
      if (session.startupChatCount !== 1 || chats.length !== 1)
        throw new Error('Проверка форка не пройдена. Chromium должен сам открыть ровно один чат при запуске.')
      console.log('Chromium открыл одну стартовую вкладку чата. Закрепление проверяют тесты Chromium.')
    }
    console.log('Изолированный запуск и соединение с чатом проверены.')
    await exit()
  } else {
    console.log('Agent Browser запущен. Для выхода закройте все окна.')
    setInterval(() => {
      if (!app.windows.sessions.size && !app.windows.logins.size) exit()
    }, 1000).unref()
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
  await exit()
}
