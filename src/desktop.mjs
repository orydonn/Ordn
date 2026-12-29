import { app, BrowserWindow, ipcMain, Menu, clipboard, dialog, nativeTheme } from 'electron'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { takeProviderKey } from './providers.mjs'
import { Controller } from './controller.mjs'
import { DesktopWindows } from './desktop-windows.mjs'
import { serveGateway } from './gateway.mjs'
import { home, ensure } from './state.mjs'

process.umask(0o077)
takeProviderKey()
delete process.env.AGENT_BROWSER_KEY
const smoke = process.argv.includes('--smoke')
const dir = smoke
  ? mkdtempSync(join(tmpdir(), 'ab-shell-'))
  : process.env.AGENT_BROWSER_HOME || join(home, 'desktop')
const chrome = fileURLToPath(new URL('../ui/desktop.html', import.meta.url))
const preload = fileURLToPath(new URL('./desktop-preload.cjs', import.meta.url))
const userData = join(dir, 'chromium')
mkdirSync(userData, { recursive: true, mode: 0o700 })
app.setName('Agent Browser')
app.setPath('userData', userData)
app.setPath('sessionData', userData)
app.enableSandbox()
if (smoke) app.dock?.hide()
let win,
  controller,
  gateway,
  closing = false
let exitCode = 0

async function finish() {
  if (closing) return
  closing = true
  gateway?.close()
  await controller?.windows.close()
  app.exit(exitCode)
}
app.on('before-quit', (event) => {
  if (!closing) {
    event.preventDefault()
    finish()
  }
})
app.on('window-all-closed', finish)
app.on('quit', () => {
  if (smoke) rmSync(dir, { recursive: true, force: true })
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, finish)

function connect() {
  const windows = controller.windows
  // Coalesce bursts of provider tokens and MCP events without waking an
  // idle renderer. A view requested in the meantime already includes them.
  let progress, viewedThread
  controller.onChange = (streamingThread) => {
    if (streamingThread && (streamingThread !== viewedThread || windows.active?.selected !== 'chat')) return
    if (closing || progress) return
    progress = setTimeout(() => {
      progress = null
      if (!closing) windows.send('update')
    }, 32)
  }
  win.on('focus', () => windows.send('update'))
  const trusted = (event) =>
    !closing &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame &&
    event.senderFrame?.url === pathToFileURL(chrome).href
  const windowOps = new Set([
    'navigate',
    'closeTab',
    'back',
    'forward',
    'reload',
    'stopLoad',
    'sidebar',
    'find',
    'focusContent',
  ])
  ipcMain.on('browser:overlay', (event, open) => {
    if (!trusted(event)) return
    windows.overlay = open === true
    windows.layout(true)
  })
  ipcMain.handle('browser:command', async (event, msg) => {
    try {
      ensure(trusted(event) && typeof msg?.op === 'string')
      const s = windows.active
      const i = s.instance
      if (msg.op === 'view') {
        windows.consumeUpdate()
        clearTimeout(progress)
        progress = null
        const view = controller.view(i, msg.thread, msg.known)
        viewedThread = view.threadId
        return { value: { ...view, selected: s.selected, narrow: windows.narrow, finding: windows.finding } }
      }
      ensure(msg.instance === i.id, 'Инстанс уже сменился')
      if (msg.op === 'copyKey') {
        controller.store.lookup(msg.token)
        clipboard.writeText(msg.token)
        return {}
      }
      const value = windowOps.has(msg.op) ? windows.command(msg) : await controller.call(i, msg)
      // These controls always request a view when the command resolves.
      // Keep native changes synchronous and skip the redundant notification.
      if (['focusTab', 'closeTab', 'newTab', 'sidebar', 'find'].includes(msg.op)) windows.consumeUpdate()
      return { value }
    } catch (e) {
      return { error: e.message?.split('\n')[0].slice(0, 200) || 'Команда недоступна' }
    }
  })
}
function menu() {
  const doAction = (label, action) => ({
    label,
    click: () => {
      const w = controller.windows
      if (!w.overlay) {
        win.webContents.focus()
        w.send('shortcut', action)
      }
    },
  })
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Agent Browser',
        submenu: [
          { role: 'about', label: 'Об Agent Browser' },
          { type: 'separator' },
          { role: 'hide', label: 'Скрыть Agent Browser' },
          { role: 'quit', label: 'Завершить Agent Browser' },
        ],
      },
      {
        label: 'Вкладки',
        submenu: [
          doAction('Новая вкладка', 'new'),
          doAction('Закрыть вкладку', 'close'),
          doAction('Чат агента', 'chat'),
          { type: 'separator' },
          doAction('Следующая вкладка', 'next'),
          doAction('Предыдущая вкладка', 'previous'),
          doAction('Перейти к адресу', 'location'),
          doAction('Обновить', 'reload'),
        ],
      },
      {
        label: 'Правка',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
          { type: 'separator' },
          doAction('Найти на странице', 'find'),
        ],
      },
      {
        label: 'Окно',
        submenu: [
          doAction('Боковая панель', 'sidebar'),
          { role: 'minimize' },
          { role: 'togglefullscreen' },
          { role: 'close', accelerator: 'CmdOrCtrl+Shift+W' },
        ],
      },
    ]),
  )
}

async function start() {
  await app.whenReady()
  controller = new Controller({ dir, WindowManager: DesktopWindows })
  gateway = await serveGateway(controller)
  win = new BrowserWindow({
    title: 'Agent Browser',
    show: false,
    width: 1280,
    height: 826,
    minWidth: 860,
    minHeight: 560,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#192126' : '#fafcfc',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 15 },
    webPreferences: {
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      webSecurity: true,
      navigateOnDragDrop: false,
      spellcheck: false,
      partition: 'chrome-ui',
    },
  })
  const ui = win.webContents
  ui.setWindowOpenHandler(() => ({ action: 'deny' }))
  ui.on('will-navigate', (event) => event.preventDefault())
  ui.on('will-attach-webview', (event) => event.preventDefault())
  ui.session.setPermissionRequestHandler((_w, _p, reply) => reply(false))
  ui.session.setPermissionCheckHandler(() => false)
  ui.setZoomFactor(1)
  win.on('close', (event) => {
    if (!closing) {
      event.preventDefault()
      finish()
    }
  })
  controller.windows.bind(win)
  connect()
  menu()
  await controller.start()
  if (smoke) ui.on('console-message', (event) => console.log('Shell', event.message))
  await win.loadFile(chrome)
  await ui.setVisualZoomLevelLimits(1, 1)
  if (smoke) {
    const { checkDesktop } = await import('../test/desktop-smoke.mjs')
    await checkDesktop({ win, controller })
    await finish()
    return
  }
  win.show()
  win.focus()
}
if (!smoke && !app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      win.show()
      win.focus()
    }
  })
  start().catch(async (e) => {
    exitCode = 1
    console.error(e)
    if (!smoke) dialog.showErrorBox('Agent Browser', e.message.split('\n')[0])
    await finish()
  })
}
