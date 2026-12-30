import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  clipboard,
  dialog,
  nativeTheme,
  safeStorage,
  protocol,
} from 'electron'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { takeProviderKey } from './providers.mjs'
import { Controller } from './controller.mjs'
import { DesktopWindows } from './desktop-windows.mjs'
import { checkUpdates } from './update-check.mjs'
import { serveGateway } from './gateway.mjs'
import { desktopDirectory, ensure, Store } from './state.mjs'

process.umask(0o077)
takeProviderKey()
delete process.env.AGENT_BROWSER_KEY
const smoke = process.argv.includes('--smoke')
// The packaged browser encrypts cookies. Never reuse its profile with stock Electron.
const dir = smoke ? mkdtempSync(join(tmpdir(), 'ab-shell-')) : desktopDirectory(app.isPackaged)
const chrome = 'ordn://shell/desktop.html'
protocol.registerSchemesAsPrivileged([{ scheme: 'ordn', privileges: { standard: true, secure: true } }])

// Serve only these packaged assets, only on the shell session. A request never
// supplies a filesystem path and guest partitions have no handler for ordn:.
function serveShell(session) {
  const assets = new Map()
  for (const [file, type] of [
    ['desktop.html', 'text/html'],
    ['desktop.css', 'text/css'],
    ['forms.js', 'text/javascript'],
    ['desktop.js', 'text/javascript'],
    ['swift.svg', 'image/svg+xml'],
  ]) {
    const body = readFileSync(new URL('../ui/' + file, import.meta.url))
    assets.set(new URL(file, chrome).href, { body, type })
  }
  session.protocol.handle('ordn', ({ url, method }) => {
    const asset = assets.get(url)
    if (method !== 'GET' || !asset) return new Response(null, { status: 404 })
    return new Response(asset.body, {
      headers: {
        'Content-Type': asset.type + '; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; connect-src 'none'",
      },
    })
  })
}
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
    event.senderFrame?.url === chrome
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
let checking
async function checkVersions(manual) {
  if (closing || smoke) return
  checking ??= checkUpdates({
    ordn: JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version,
    electron: process.versions.electron,
  }).finally(() => {
    checking = null
  })
  const results = await checking
  if (closing || win.isDestroyed()) return
  const newer = results.some((item) => item.newer)
  const unavailable = results.some((item) => item.unavailable)
  const title = newer ? 'Есть обновления' : unavailable ? 'Проверка не завершена' : 'Новых версий нет'
  const menuItem = Menu.getApplicationMenu()?.getMenuItemById('check-updates')
  if (menuItem) menuItem.label = newer ? 'Доступны обновления…' : 'Проверить обновления…'
  if (!manual) {
    if (newer && controller.store.data.checkUpdates !== false)
      controller.windows.send('notice', 'Есть обновления. Откройте меню Agent Browser.')
    return
  }
  const lines = results.map(
    ({ name, installed, latest, unavailable }) =>
      name + ' ' + installed + (unavailable ? ' — нет ответа' : ' · доступна версия ' + latest),
  )
  await dialog.showMessageBox(win, {
    type: 'info',
    message: title,
    detail: [
      ...lines,
      '',
      'Для обновления нужна новая сборка Ordn. Установка автоматически не запускается.',
    ].join('\n'),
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
          { id: 'check-updates', label: 'Проверить обновления…', click: () => checkVersions(true) },
          {
            type: 'checkbox',
            label: 'Автоматически проверять обновления',
            checked: controller.store.data.checkUpdates !== false,
            click: (item) => {
              controller.store.data.checkUpdates = item.checked
              controller.store.save()
              if (item.checked) checkVersions(false)
            },
          },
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
  if (!smoke) {
    const unsafe = [
      'use-mock-keychain',
      'ignore-certificate-errors',
      'no-sandbox',
      'disable-web-security',
      'remote-debugging-port',
      'remote-debugging-pipe',
    ]
    ensure(!unsafe.some((name) => app.commandLine.hasSwitch(name)), 'Запуск с отключённой защитой запрещён.')
  }
  const encrypt = process.platform === 'darwin' && (!smoke || app.commandLine.hasSwitch('use-mock-keychain'))
  const store = encrypt ? await Store.openEncrypted(dir, safeStorage) : undefined
  controller = new Controller({ dir, store, WindowManager: DesktopWindows })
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
  serveShell(ui.session)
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
  await controller.start('protected')
  if (smoke) ui.on('console-message', (event) => console.log('Shell', event.message))
  await win.loadURL(chrome)
  await ui.setVisualZoomLevelLimits(1, 1)
  if (smoke) {
    const { checkDesktop } = await import('../test/desktop-smoke.mjs')
    await checkDesktop({ win, controller })
    if (encrypt) {
      ensure(JSON.parse(readFileSync(store.path, 'utf8')).version === 2)
      const reopened = await Store.openEncrypted(dir, safeStorage)
      ensure(reopened.data.instances[0].id === store.data.instances[0].id)
      console.log('Encrypted store reopened.')
    }
    await finish()
    return
  }
  win.show()
  win.focus()
  const background = () => {
    if (controller.store.data.checkUpdates !== false) checkVersions(false)
  }
  setTimeout(background, 10000).unref()
  setInterval(background, 24 * 3600000).unref()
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
