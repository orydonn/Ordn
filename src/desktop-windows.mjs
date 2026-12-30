import { WebContentsView, session, Menu, clipboard, dialog } from 'electron'
import { randomUUID } from 'node:crypto'
import { Windows } from './browser.mjs'
import { ElectronPage } from './electron-page.mjs'
import { denyPermissions } from './desktop-policy.mjs'
import { addressURL, shortcut } from './omnibox.mjs'
import { webURL, agentURL, site, ensure } from './state.mjs'

const autoFillFields = new Set(['input-password', 'input-email', 'input-text', 'input-telephone'])

// Login views never belong to the agent, even in an agent-controlled instance.
const underAgentControl = (ctx) => ctx.s.enabled && !ctx.login
const requiresHTTPS = (ctx) => !!ctx.account || (ctx.s.instance.kind === 'protected' && !ctx.temporary)
function navigationDenied(ctx, url) {
  if (requiresHTTPS(ctx) && url?.startsWith('http:'))
    return 'Переход по HTTP остановлен. Для входа нужен HTTPS.'
  return underAgentControl(ctx)
    ? 'Сайт не разрешён агенту. Нажмите «Забрать управление».'
    : 'Нужна ссылка HTTP или HTTPS без логина и пароля.'
}

const guestPreferences = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webviewTag: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  devTools: false,
  spellcheck: false,
  enableWebSQL: false,
  navigateOnDragDrop: false,
  disableDialogs: true,
  disableHtmlFullscreenWindowResize: true,
}

function tabSnapshot(tab) {
  const { id, page, address: url, committed, error, blank } = tab
  const wc = page?.webContents
  const loading = wc?.isLoadingMainFrame() ?? false
  const host = url ? new URL(url).host : ''
  let grant
  if (committed && !error && !tab.ctx.account && tab.s.instance.kind !== 'protected') {
    try {
      grant = site(new URL(committed).origin)
    } catch {
      /* Local, HTTP and nonstandard ports cannot be granted. */
    }
  }
  return {
    id,
    grant,
    login: !!tab.ctx?.login,
    temporary: !!tab.ctx?.temporary,
    host,
    url,
    title: blank ? 'Новая вкладка' : wc.getTitle().slice(0, 200) || host,
    secure: !loading && !error && committed === url && url.startsWith('https://') && wc.getURL() === url,
    loading,
    error,
    blank,
    back: wc?.navigationHistory.canGoBack() ?? false,
    forward: wc?.navigationHistory.canGoForward() ?? false,
  }
}

// Partition policies follow the live lease. No session data is copied into a
// renderer, and the login view never enters the set returned to an agent.
export class DesktopWindows extends Windows {
  constructor(options) {
    super(options)
    this.policies = new Map()
    this.current = null
    this.overlay = false
    this.narrow = false
    this.finding = false
    this.suggestionRows = 0
    this.activeView = null
  }
  bind(win) {
    this.win = win
    this.size = null
    win.on('resize', () => {
      this.size = null
      this.layout()
    })
    this.keyboard(win.webContents)
  }
  get active() {
    return this.sessions.get(this.current)
  }
  get selected() {
    return this.active?.tabs.get(this.active.selected)
  }
  send(...args) {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('browser:update', ...args)
  }
  consumeUpdate() {
    clearImmediate(this.pending)
    this.pending = null
  }
  update(focus = false) {
    this.layout(focus)
    if (this.pending) return
    this.pending = setImmediate(() => {
      this.pending = null
      this.send('update')
    })
  }
  keyboard(wc) {
    wc.on('before-input-event', (event, input) => {
      const action = shortcut(input)
      if (!action || (wc !== this.win.webContents && wc !== this.selected?.page?.webContents)) return
      event.preventDefault()
      if (this.overlay) return
      if (action === 'location' || action === 'find') this.win.webContents.focus()
      this.send('shortcut', action)
    })
  }
  fit(tab, foreground) {
    const [w, h] = (this.size ??= this.win.getContentSize())
    const x = foreground && this.narrow ? 0 : 242
    const suggestions = foreground && this.suggestionRows ? 8 + this.suggestionRows * 34 : 0
    const y = 92 + (foreground && this.finding ? 42 : 0) + suggestions
    const width = Math.max(1, w - x)
    const height = Math.max(1, h - y)
    const prev = tab.bounds
    if (prev && prev.x === x && prev.y === y && prev.width === width && prev.height === height) return
    tab.bounds = { x, y, width, height }
    tab.page.view.setBounds(tab.bounds)
  }
  layout(focus = false) {
    if (!this.win || this.win.isDestroyed()) return
    const tab = this.selected
    const visible =
      !this.overlay && tab && !tab.blank && !tab.error && !tab.page.isClosed() ? tab.page.view : null
    const switched = this.activeView !== visible
    if (switched && this.activeView && !this.activeView.webContents.isDestroyed())
      this.activeView.setVisible(false)
    this.activeView = visible
    if (!visible) {
      if (focus) this.win.webContents.focus()
      return
    }
    this.fit(tab, true)
    if (switched) visible.setVisible(true)
    if (focus) visible.webContents.focus()
  }
  async start(i) {
    if (i.kind === 'protected') ensure(!i.accountIds.length && !i.sites.length && !i.keys.length)
    let s = this.sessions.get(i.id)
    if (!s) {
      for (const a of this.accounts(i))
        ensure(
          !this.leases.has(a.id) && !this.logins.has(a.id),
          'Профиль «' + a.name + '» сейчас занят. Закройте вкладку входа или остановите другой инстанс.',
        )
      for (const a of this.accounts(i)) this.leases.set(a.id, i.id)
      s = {
        instance: i,
        enabled: i.kind === 'agent' && !i.paused,
        confirmActions: true,
        chat: { id: 'chat' },
        selected: 'chat',
        contexts: new Map(),
        tabs: new Map(),
        tabIds: new WeakMap(),
        owners: new WeakMap(),
      }
      this.sessions.set(i.id, s)
      if (i.kind !== 'agent') this.makeTab(s, i.kind === 'protected')
    }
    ensure(!s.closing)
    this.endFind()
    this.suggestionRows = 0
    this.current = i.id
    this.update(true)
  }
  async stop(i) {
    const s = this.sessions.get(i.id)
    if (!s) return
    if (s.closing) return s.closing
    this.stopped(i)
    s.enabled = false
    s.closing = Promise.resolve().then(async () => {
      await s.clearing?.catch(() => {})
      for (const tab of [...s.tabs.values()]) this.dispose(tab)
      for (const ctx of s.contexts.values()) {
        this.policies.delete(ctx.key)
        ctx.partition.flushStorageData()
        await ctx.partition.cookies.flushStore().catch(() => {})
      }
      for (const id of i.accountIds) this.leases.delete(id)
      this.sessions.delete(i.id)
      this.update()
    })
    return s.closing
  }
  async close() {
    await Promise.all([...this.sessions.values()].map((s) => this.stop(s.instance)))
  }
  scope(i, signal, owner) {
    const scope = super.scope(i, signal, owner)
    const s = this.sessions.get(i.id)
    if (s?.confirmActions !== false) {
      const actor = i.keys.find((k) => k.id === owner) || i.threads.find((t) => t.id === owner)
      scope.approveAction = async ({ name, origin, label }, abort) => {
        if (this.confirming || !actor || !scope.allowURL(origin) || abort.aborted) return false
        this.confirming = true
        try {
          const clean = (text) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 70)
          const action = name === 'fill' ? 'заполнить поле' : 'нажать на элемент'
          const { response } = await dialog.showMessageBox(this.win, {
            type: 'question',
            message: 'Разрешить агенту ' + action + '?',
            detail: [
              origin,
              'Инстанс «' + clean(i.name) + '» · ' + clean(actor.name),
              label ? 'Подпись на сайте «' + clean(label) + '»' : 'Элемент без подписи',
              'Действие будет выполнено от вашего имени. Если вы его не ожидаете, отклоните запрос.',
            ].join('\n\n'),
            buttons: ['Отклонить', 'Разрешить один раз'],
            defaultId: 0,
            cancelId: 0,
            signal: abort,
          })
          return response === 1 && !abort.aborted && scope.allowURL(origin)
        } finally {
          this.confirming = false
        }
      }
    }
    return scope
  }
  permitted(ctx, raw, navigation = true) {
    if (this.policies.get(ctx.key) !== ctx || ctx.s.closing || ctx.s.clearing) return false
    try {
      const controlled = underAgentControl(ctx)
      const url = controlled ? agentURL(raw) : webURL(raw)
      if (requiresHTTPS(ctx) && url.protocol !== 'https:') return false
      if (!controlled || !navigation) return true
      return ctx.account ? ctx.account.origin === url.origin : ctx.s.instance.sites.includes(url.origin)
    } catch {
      return false
    }
  }
  context(s, account, login = false, temporary = false) {
    ensure(s && !s.closing && !s.clearing)
    ensure(s.instance.kind !== 'protected' || (!account && !login), 'Здесь доступны только личные вкладки')
    ensure(!temporary || s.instance.kind === 'protected')
    const profile = temporary ? 'temporary' : account?.id || ''
    if (!login && s.contexts.has(profile)) return s.contexts.get(profile)
    const key = temporary
      ? 'temporary-' + randomUUID()
      : account
        ? 'account-' + profile
        : 'instance-' + s.instance.id
    ensure(!this.policies.has(key), 'Профиль занят')
    const partition = session.fromPartition(temporary ? key : 'persist:' + key)
    const ctx = {
      key,
      partition,
      s,
      account,
      login,
      temporary,
      pages: () => {
        const pages = []
        for (const t of s.tabs.values()) {
          if (t.ctx === ctx && t.page && !t.page.isClosed()) pages.push(t.page)
        }
        return pages
      },
      newPage: async () => {
        const tab = this.makeTab(s, false, ctx)
        try {
          return this.ensurePage(tab)
        } catch (error) {
          this.dispose(tab)
          throw error
        }
      },
    }
    this.policies.set(key, ctx)
    if (login) this.logins.set(profile, ctx)
    else s.contexts.set(profile, ctx)
    // Session objects outlive tabs. Resolve the current policy on each request.
    partition.webRequest.onBeforeRequest((details, done) => {
      const policy = this.policies.get(key)
      const navigation = ['mainFrame', 'subFrame'].includes(details.resourceType)
      const url = details.url.replace(/^ws(s?):/, 'http$1:')
      const internal = !navigation && /^(data|blob):/.test(url)
      done({ cancel: !policy || (!internal && !this.permitted(policy, url, navigation)) })
    })
    denyPermissions(partition)
    partition.removeAllListeners('will-download')
    partition.on('will-download', (event) => {
      event.preventDefault()
      this.send('notice', 'Загрузка файлов в этой версии отключена.')
    })
    return ctx
  }
  makeTab(s, activate = true, ctx = null) {
    ensure(s && !s.closing && !s.clearing && (!ctx || (ctx.s === s && this.policies.get(ctx.key) === ctx)))
    // The shell renders empty tabs. Only navigation or an agent needs a guest.
    const tab = { id: randomUUID(), page: null, s, ctx, blank: true, address: '', committed: '', error: '' }
    s.tabs.set(tab.id, tab)
    if (activate) this.select(s, tab.id)
    else this.update()
    return tab
  }
  ensurePage(tab) {
    if (tab.page) return tab.page
    const { ctx } = tab
    const { s } = ctx
    ensure(s.tabs.get(tab.id) === tab && !s.closing && this.policies.get(ctx.key) === ctx)
    const view = new WebContentsView({ webPreferences: { ...guestPreferences, session: ctx.partition } })
    tab.page = new ElectronPage(view)
    const wc = view.webContents
    view.setVisible(false)
    this.fit(tab, tab === this.selected)
    this.win.contentView.addChildView(view)
    this.keyboard(wc)
    const live = () => !s.closing && s.tabs.has(tab.id) && !wc.isDestroyed()
    const changed = () => {
      tab.snapshot = null
      if (live() && s === this.active) this.update()
    }
    const navigate = (e) => {
      if (this.permitted(ctx, e.url)) return
      e.preventDefault()
      if (e.isMainFrame && live() && tab === this.selected) this.send('notice', navigationDenied(ctx, e.url))
    }
    wc.on('will-frame-navigate', navigate)
    wc.on('will-redirect', navigate)
    wc.on('will-attach-webview', (event) => event.preventDefault())
    wc.setWindowOpenHandler(({ url, disposition, postBody }) => {
      if (live() && !postBody && this.permitted(ctx, url))
        this.openIn(ctx, url, tab === this.selected && disposition !== 'background-tab')
      return { action: 'deny' }
    })
    wc.on('did-start-navigation', (event) => {
      if (!live() || !event.isMainFrame) return
      if (this.permitted(ctx, event.url)) {
        tab.blank = false
        tab.error = ''
        if (!tab.committed) tab.address = event.url
      }
      changed()
    })
    const committed = (_event, value, isMainFrame = true) => {
      if (!live() || isMainFrame === false) return
      if (!this.permitted(ctx, value, false)) {
        tab.committed = ''
        tab.error = navigationDenied(ctx, value)
        changed()
        return
      }
      tab.blank = false
      tab.error = ''
      tab.address = tab.committed = value
      changed()
    }
    wc.on('did-navigate', committed)
    wc.on('did-navigate-in-page', committed)
    for (const event of [
      'did-start-loading',
      'did-finish-load',
      'did-stop-loading',
      'page-title-updated',
      'media-started-playing',
      'media-paused',
    ])
      wc.on(event, changed)
    wc.on('did-fail-load', (_e, code, _message, _url, isMainFrame) => {
      if (!live() || !isMainFrame || code === -3) return
      if (_url && this.permitted(ctx, _url, false)) tab.address = _url
      if (code <= -200 && code >= -299)
        tab.error = 'Сертификат сайта не прошёл проверку. Вход заблокирован. Проверьте адрес и дату на Mac.'
      else
        tab.error = code === -20 ? navigationDenied(ctx, _url) : 'Проверьте адрес и подключение к интернету.'
      changed()
    })
    wc.on('render-process-gone', () => {
      tab.error = 'Вкладка перестала отвечать. Загрузите страницу ещё раз.'
      changed()
    })
    wc.on('found-in-page', (_e, result) => {
      if (tab === this.selected && this.finding)
        this.send('found', { count: result.matches, active: result.activeMatchOrdinal })
    })
    wc.on('context-menu', (_e, params) => {
      if (!live() || this.selected !== tab || this.activeView !== view || this.overlay) return
      const items = []
      if (params.linkURL && this.permitted(ctx, params.linkURL))
        items.push(
          {
            label: 'Открыть в новой вкладке',
            click: () => {
              if (live()) this.openIn(ctx, params.linkURL, true)
            },
          },
          { label: 'Скопировать адрес ссылки', click: () => clipboard.writeText(params.linkURL) },
          { type: 'separator' },
        )
      if (params.isEditable)
        items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' })
      else if (params.selectionText) items.push({ role: 'copy' })
      else
        items.push(
          {
            label: 'Назад',
            enabled: wc.navigationHistory.canGoBack(),
            click: () => wc.navigationHistory.goBack(),
          },
          {
            label: 'Вперёд',
            enabled: wc.navigationHistory.canGoForward(),
            click: () => wc.navigationHistory.goForward(),
          },
          { label: 'Обновить', click: () => wc.reload() },
        )
      const popup = { window: this.win }
      // AppKit adds AutoFill for the supplied frame. Dedicated login tabs are always user-only.
      if (
        process.platform === 'darwin' &&
        !underAgentControl(ctx) &&
        !ctx.temporary &&
        !tab.error &&
        !wc.isLoadingMainFrame() &&
        params.isEditable &&
        autoFillFields.has(params.formControlType) &&
        tab.committed.startsWith('https://') &&
        tab.committed === params.pageURL &&
        tab.committed === wc.getURL() &&
        params.frame === wc.mainFrame &&
        params.frame === wc.focusedFrame
      )
        popup.frame = params.frame
      Menu.buildFromTemplate(items).popup(popup)
    })
    wc.once('destroyed', () => this.detach(tab))
    return tab.page
  }
  detach(tab) {
    const { s, ctx } = tab
    const ids = s.selected === tab.id && !s.closing ? [...s.tabs.keys()] : null
    if (!s.tabs.delete(tab.id)) return
    if (tab.page) {
      if (this.activeView === tab.page.view) this.activeView = null
      if (!this.win.isDestroyed()) this.win.contentView.removeChildView(tab.page.view)
    }
    if (ctx?.login && !ctx.pages().length) {
      this.logins.delete(ctx.account.id)
      this.policies.delete(ctx.key)
      ctx.partition.flushStorageData()
    }
    if (s.closing) return
    if (ids) {
      const idx = ids.indexOf(tab.id)
      this.select(s, ids[idx + 1] || ids[idx - 1] || 'chat')
    } else this.update()
  }
  dispose(tab) {
    this.detach(tab)
    if (tab.page && !tab.page.isClosed()) tab.page.webContents.close({ waitForBeforeUnload: false })
  }
  select(s, id) {
    ensure(id === 'chat' || s.tabs.has(id), 'Вкладка закрыта')
    const current = this.active === s
    if (current) {
      this.endFind()
      this.suggestionRows = 0
    }
    s.selected = id
    const page = s.tabs.get(id)?.page
    if (current && page) this.userFocused.add(page)
    this.update(current)
  }
  openIn(ctx, url, activate) {
    ensure(this.permitted(ctx, url), navigationDenied(ctx, url))
    const tab = this.makeTab(ctx.s, activate, ctx)
    try {
      this.load(tab, url)
      return tab.id
    } catch (error) {
      this.dispose(tab)
      throw error
    }
  }
  load(tab, url) {
    tab.ctx ??= this.context(tab.s)
    ensure(this.permitted(tab.ctx, url), navigationDenied(tab.ctx, url))
    const wc = this.ensurePage(tab).webContents
    tab.snapshot = null
    tab.blank = false
    tab.error = ''
    if (!tab.committed) tab.address = url
    wc.loadURL(url).catch((e) => {
      if (!wc.isDestroyed() && !wc.isLoadingMainFrame() && e.code !== 'ERR_ABORTED') {
        tab.error ||= 'Проверьте адрес и подключение к интернету.'
        tab.snapshot = null
        this.update()
      }
    })
    this.update()
  }
  async login(account) {
    ensure(account && !this.logins.has(account.id) && !this.leases.has(account.id), 'Этот профиль занят')
    this.openIn(this.context(this.active, account, true), account.origin, true)
  }
  async openAccount(i, id) {
    const a = this.accounts(i).find((a) => a.id === id)
    const s = this.sessions.get(i.id)
    ensure(s && a)
    const ctx = this.context(s, a)
    const existing = [...s.tabs.values()].find(
      (t) => t.ctx === ctx && t.page?.url().startsWith(a.origin + '/'),
    )
    if (existing) this.select(s, existing.id)
    else this.openIn(ctx, a.origin, true)
  }
  async newWebTab(i) {
    const s = this.sessions.get(i.id)
    return this.makeTab(s).id
  }
  async focusTab(i, id) {
    this.select(this.sessions.get(i.id), id)
  }
  webTabs(i) {
    const s = this.sessions.get(i.id)
    // Destruction detaches the tab. Page events invalidate only its snapshot,
    // while ownership can change independently when control is revoked.
    return Array.from(s.tabs.values(), (tab) => {
      tab.snapshot ??= tabSnapshot(tab)
      const owner = tab.page && s.owners.get(tab.page)
      const agent = owner && (i.threads.find((a) => a.id === owner) || i.keys.find((a) => a.id === owner))
      return { ...tab.snapshot, account: tab.ctx?.account?.name, agent: agent?.name }
    })
  }
  endFind() {
    if (!this.finding) return
    const page = this.selected?.page
    if (page && !page.isClosed()) page.webContents.stopFindInPage('clearSelection')
    this.finding = false
  }
  // Only an explicit address-bar submission can open HTTP outside the personal
  // partition. Never replay a form, a redirect or an embedded request here.
  async openTemporary(s, url) {
    ensure(s.instance.kind === 'protected' && !this.confirming && !this.overlay)
    const selected = s.selected
    this.confirming = true
    try {
      const { response } = await dialog.showMessageBox(this.win, {
        type: 'warning',
        message: 'Открыть сайт без шифрования?',
        detail:
          new URL(url).origin +
          '\n\nOrdn откроет сайт отдельно от личных аккаунтов. Адрес и содержимое могут видеть другие участники сети. Не вводите пароли или коды.',
        buttons: ['Отмена', 'Открыть во временной вкладке'],
        defaultId: 0,
        cancelId: 0,
      })
      if (response !== 1 || this.active !== s || selected !== s.selected || this.overlay) return
      return this.openIn(this.context(s, null, false, true), url, true)
    } finally {
      this.confirming = false
    }
  }
  async clearPersonalData(s) {
    ensure(s === this.active && s.instance.kind === 'protected' && this.overlay && !s.closing && !s.clearing)
    const { response } = await dialog.showMessageBox(this.win, {
      type: 'warning',
      message: 'Удалить данные сайтов в «Только я»?',
      detail:
        'Личные вкладки закроются. Подсказки из Safari и несохранённые данные исчезнут, на сайтах потребуется войти заново. Чаты Ordn, пароли в Связке ключей и другие профили сохранятся.',
      buttons: ['Отмена', 'Закрыть вкладки и удалить'],
      defaultId: 0,
      cancelId: 0,
    })
    if (response !== 1) return false
    ensure(s === this.active && !s.closing && !s.clearing && this.overlay)
    // Include a persistent partition even when no page has been opened since launch.
    this.context(s)
    s.clearing = Promise.resolve().then(async () => {
      this.endFind()
      s.selected = 'chat'
      for (const tab of [...s.tabs.values()]) this.dispose(tab)
      for (const { partition } of s.contexts.values()) {
        await partition.closeAllConnections()
        await partition.clearAuthCache()
        await partition.clearData()
        await partition.cookies.flushStore()
      }
    })
    try {
      await s.clearing
      return true
    } catch {
      throw new Error('Не удалось полностью очистить данные сайтов. Повторите попытку.')
    } finally {
      s.clearing = null
      if (!s.closing) this.makeTab(s)
    }
  }
  command(msg) {
    const s = this.active
    const tab = this.selected
    const wc = tab?.page?.webContents
    switch (msg.op) {
      case 'navigate': {
        const url = addressURL(msg.value)
        if (s.instance.kind === 'protected' && !tab?.ctx?.temporary && url.startsWith('http:'))
          return this.openTemporary(s, url)
        if (!tab) return this.openIn(this.context(s), url, true)
        this.load(tab, url)
        return tab.id
      }
      case 'closeTab': {
        const target = s.tabs.get(msg.id)
        ensure(target, 'Вкладка закрыта')
        this.dispose(target)
        return
      }
      case 'back':
        if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
        return
      case 'forward':
        if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
        return
      case 'reload':
        if (tab?.error) this.load(tab, tab.address)
        else if (wc && !tab.blank) wc.reload()
        return
      case 'stopLoad':
        wc?.stop()
        return
      case 'sidebar':
        this.narrow = !this.narrow
        this.update()
        return
      case 'find':
        if (!wc || tab.blank || tab.error) return
        if (msg.close) this.endFind()
        else {
          this.finding = true
          if (msg.text) wc.findInPage(msg.text, { forward: !msg.backward, findNext: !!msg.next })
          else wc.stopFindInPage('clearSelection')
        }
        this.update()
        return
      case 'focusContent':
        this.layout(true)
        return
      default:
        throw new Error('Неизвестная команда окна')
    }
  }
}
