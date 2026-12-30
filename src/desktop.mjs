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
  powerMonitor,
} from 'electron'
import { isAbsolute, join } from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { takeProviderKey } from './providers.mjs'
import { Controller } from './controller.mjs'
import { DesktopWindows } from './desktop-windows.mjs'
import { denyCertificates, denyPermissions, pauseAgents, unsafeLaunch } from './desktop-policy.mjs'
import { checkUpdates } from './update-check.mjs'
import { serveGateway } from './gateway.mjs'
import { desktopDirectory, ensure, Store } from './state.mjs'
import { prepareChromiumProfile } from './storage.mjs'
import { collectSites, matchSites, replaceSites } from './frequent-sites.mjs'

process.umask(0o077)
takeProviderKey()
delete process.env.AGENT_BROWSER_KEY
delete process.env.SSLKEYLOGFILE
const smoke = process.argv.includes('--smoke')
const importFile = process.argv
  .find((arg) => arg.startsWith('--import-safari='))
  ?.slice('--import-safari='.length)
if (unsafeLaunch(app.commandLine, process.argv, smoke)) {
  console.error('Запуск Ordn с отключённой защитой или внешней отладкой запрещён.')
  process.exit(1)
}
app.commandLine.appendSwitch('site-per-process')
denyCertificates(app)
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
let userData
try {
  userData = prepareChromiumProfile(dir, app.isPackaged)
} catch {
  dialog.showErrorBox('Ordn', 'Не удалось открыть профиль. Проверьте права на папку и версию сборки.')
  process.exit(1)
}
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
  let issuedKey,
    importing = false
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
    windows.suggestionRows = 0
    if (!windows.overlay) issuedKey = undefined
    windows.layout(true)
  })
  // WebContentsView draws above the shell. Reserve just the list height while
  // typing, leaving the page visible and the address field in focus.
  ipcMain.on('browser:suggestions', (event, instance, tab, rows) => {
    if (!trusted(event) || windows.overlay || !Number.isInteger(rows) || rows < 0 || rows > 5) return
    const s = windows.active
    if (s?.instance.kind !== 'protected' || s.instance.id !== instance || s.selected !== tab) return
    if (windows.suggestionRows !== rows) {
      windows.suggestionRows = rows
      windows.layout()
    }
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
        return {
          value: {
            ...view,
            selected: s.selected,
            narrow: windows.narrow,
            finding: windows.finding,
            packaged: app.isPackaged && process.platform === 'darwin',
            siteCount: i.kind === 'protected' ? (i.frequentSites?.length ?? 0) : 0,
          },
        }
      }
      ensure(msg.instance === i.id, 'Инстанс уже сменился')
      if (msg.op === 'matchSites') {
        ensure(!windows.overlay && msg.tab === s.selected && !windows.selected?.ctx?.temporary)
        return { value: matchSites(i, msg.text) }
      }
      if (msg.op === 'importSafari' || msg.op === 'forgetSites') {
        ensure(i.kind === 'protected' && windows.overlay && !s.clearing && !importing)
        if (msg.op === 'forgetSites') return { value: replaceSites(controller.store, i, []) }
        importing = true
        try {
          const picked = await dialog.showOpenDialog(win, {
            title: 'История Safari',
            buttonLabel: 'Импортировать сайты',
            properties: ['openFile', 'dontAddToRecent'],
            filters: [{ name: 'История Safari', extensions: ['zip', 'json'] }],
          })
          if (picked.canceled || !picked.filePaths.length) return {}
          const rows = await collectSites(picked.filePaths[0])
          ensure(!closing && s === windows.active && !s.closing && windows.overlay)
          return { value: replaceSites(controller.store, i, rows) }
        } finally {
          importing = false
        }
      }
      if (msg.op === 'copyKey') {
        const { key } = controller.store.lookup(msg.token)
        ensure(windows.overlay && issuedKey?.id === key.id && issuedKey.session === s, 'Ключ уже скрыт')
        clipboard.writeText(msg.token)
        return {}
      }
      if (msg.op === 'clearPersonalData') {
        ensure(i.kind === 'protected' && windows.overlay && !importing)
        const cleared = await windows.clearPersonalData(s)
        if (cleared && i.frequentSites) replaceSites(controller.store, i, [])
        return { value: cleared }
      }
      const value = windowOps.has(msg.op) ? await windows.command(msg) : await controller.call(i, msg)
      if (msg.op === 'key' || msg.op === 'create') {
        const token = msg.op === 'key' ? value : value.token
        issuedKey = token && { id: controller.store.lookup(token).key.id, session: s }
      }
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
  const encrypt = process.platform === 'darwin' && (!smoke || app.commandLine.hasSwitch('use-mock-keychain'))
  const store = encrypt ? await Store.openEncrypted(dir, safeStorage) : undefined
  // Explicit, offline first import. No socket, website, provider or shell is started.
  // Replacing an existing list requires using the interactive settings instead.
  if (importFile && !smoke) {
    ensure(
      store && app.isPackaged && isAbsolute(importFile),
      'Нужна сборка для Mac и полный путь к экспорту.',
    )
    const personal = store.data.instances.find((instance) => instance.kind === 'protected')
    ensure(personal && !personal.frequentSites?.length, 'Повторный импорт доступен в настройках профиля.')
    const rows = await collectSites(importFile)
    replaceSites(store, personal, rows)
    const verified = await Store.openEncrypted(dir, safeStorage)
    ensure(JSON.stringify(verified.instance(personal.id).frequentSites) === JSON.stringify(rows))
    console.log('Safari sites verified: ' + rows.length)
    await finish()
    return
  }
  controller = new Controller({ dir, store, WindowManager: DesktopWindows })
  if (!smoke) {
    const pause = () => {
      if (!closing) void pauseAgents(controller)
    }
    for (const event of ['lock-screen', 'suspend', 'user-did-resign-active']) powerMonitor.on(event, pause)
  }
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
      devTools: false,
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
  denyPermissions(ui.session)
  ui.session.on('will-download', (event) => event.preventDefault())
  ui.on('will-frame-navigate', (event) => event.preventDefault())
  ui.on('will-redirect', (event) => event.preventDefault())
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
if (!smoke && !app.requestSingleInstanceLock()) app.exit(importFile ? 1 : 0)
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
    if (!smoke && !importFile) dialog.showErrorBox('Agent Browser', e.message.split('\n')[0])
    await finish()
  })
}
