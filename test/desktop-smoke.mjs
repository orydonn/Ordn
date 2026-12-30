import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, clipboard, dialog } from 'electron'
import { pauseAgents } from '../src/desktop-policy.mjs'

// This only runs inside the packaging smoke test with its disposable profile.
// Check the storage representation of a synthetic cookie without reading any values.
async function checkCookieEncryption(partition, dir) {
  const root = partition.storagePath
  assert.ok(root.startsWith(join(dir, 'chromium', 'Partitions') + '/'))
  await partition.cookies.set({
    url: 'https://fixture.invalid/',
    name: 'ordn_smoke',
    value: 'sample',
    httpOnly: true,
    secure: true,
    expirationDate: Date.now() / 1000 + 300,
  })
  await partition.cookies.flushStore()
  const path = [join(root, 'Cookies'), join(root, 'Network', 'Cookies')].find(existsSync)
  assert.ok(path)
  const query =
    "SELECT count(*) FROM cookies WHERE name='ordn_smoke' AND host_key='fixture.invalid' AND length(value)=0 AND length(encrypted_value)>0"
  const count = execFileSync('/usr/bin/sqlite3', ['-init', '/dev/null', '-readonly', path, query], {
    encoding: 'utf8',
  })
  assert.equal(count.trim(), '1')
  console.log('Encrypted cookie verified.')
}

export async function checkDesktop({ win, controller }) {
  const ui = win.webContents
  const windows = controller.windows
  const js = (code) => ui.executeJavaScript(code, true)
  const wait = async (fn, what) => {
    for (let n = 0; n < 100; n++) {
      if (await fn()) return
      await delay(50)
    }
    throw new Error('Desktop smoke timeout: ' + what)
  }
  const until = (code) => wait(() => js(code), code)
  const click = async (selector) => js('document.querySelector(' + JSON.stringify(selector) + ').click()')
  const capture = async (name) => {
    if (!process.env.AB_CAPTURE) return
    await delay(150)
    mkdirSync(process.env.AB_CAPTURE, { recursive: true })
    writeFileSync(join(process.env.AB_CAPTURE, name + '.png'), (await ui.capturePage()).toPNG())
  }
  const mock = (ctx) =>
    ctx.partition.protocol.handle('https', ({ url }) => {
      if (url === 'https://outside.invalid/redirect') return Response.redirect('https://result.invalid/page')
      return new Response(
        '<!doctype html><meta charset="utf-8"><title>Пример</title><h1>Проверка</h1><input aria-label="Город"><button>Далее</button><a href="/second">Другой адрес</a><p>' +
          new URL(url).pathname +
          '</p>',
        { headers: { 'Content-Type': 'text/html' } },
      )
    })
  const enter = (value) =>
    js(
      "document.querySelector('#address').value=" +
        JSON.stringify(value) +
        "; document.querySelector('#url').requestSubmit()",
    )
  const locked = windows.active
  const privateInstance = locked.instance
  assert.equal(privateInstance.kind, 'protected')
  assert.equal(ui.getURL(), 'ordn://shell/desktop.html')
  await until("document.querySelector('#control span').textContent === 'Только я'")
  await capture('protected')
  assert.equal(await js("document.querySelector('#browse').hidden"), true)
  await click('#control')
  await until("document.querySelector('dialog').open")
  await capture('protection')
  assert.equal(await js("!!document.querySelector('dialog [name=grantDomain]')"), false)
  await click('#close')
  await wait(() => !windows.overlay, 'protected dialog closed')
  mock(windows.context(locked))
  const fixture = join(controller.store.dir, 'History.json')
  writeFileSync(
    fixture,
    JSON.stringify({
      history: [
        { url: 'https://www.daily.invalid/private/path' },
        { url: 'https://www.daily.invalid/?code=hidden', title: 'Private' },
        { url: 'https://data.invalid/' },
      ],
    }),
  )
  const originalPicker = dialog.showOpenDialog
  const typePrefix = (id, value) =>
    js(`(() => {
    const field = document.getElementById(${JSON.stringify(id)})
    field.focus()
    field.value = ${JSON.stringify(value)}
    field.setSelectionRange(field.value.length, field.value.length)
    field.dispatchEvent(new InputEvent('input', {inputType:'insertText'}))
  })()`)
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] })
    await click('#siteImport')
    await wait(() => windows.overlay, 'import dialog')
    await click('dialog .strong')
    await until(
      "!document.querySelector('dialog').open && document.querySelector('#siteImport').textContent.includes('2')",
    )
    assert.deepEqual(privateInstance.frequentSites, [
      ['www.daily.invalid', 2],
      ['data.invalid', 1],
    ])
    assert.ok(!JSON.stringify(controller.view(privateInstance)).includes('daily.invalid'))
    await typePrefix('search', 'da')
    await until("document.querySelector('#search').value === 'daily.invalid'")
    assert.equal(await js("document.querySelector('#search').selectionStart"), 2)
    await capture('safari-search')
    await js(
      "document.querySelector('#search').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',cancelable:true}))",
    )
    assert.equal(await js("document.querySelector('#search').value"), 'da')
    await typePrefix('search', 'da')
    await until("!document.querySelector('#searchList').hidden")
    await js("document.querySelector('#searchBox').requestSubmit()")
    await wait(() => windows.selected?.page.url() === 'https://www.daily.invalid/', 'open Safari domain')
    await typePrefix('address', 'da')
    await wait(() => windows.suggestionRows === 3, 'native page makes room for list')
    assert.equal(windows.activeView.getBounds().y, 92 + 8 + 34 * 3)
    assert.equal(await js("document.querySelector('#addressList').getBoundingClientRect().height"), 110)
    await capture('safari-address')
    await js(
      "address.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown',cancelable:true})); address.form.requestSubmit()",
    )
    await wait(() => windows.selected?.page.url() === 'https://data.invalid/', 'arrow chooses second result')
    await wait(() => windows.activeView.getBounds().y === 92, 'restore page bounds')
    await typePrefix('address', 'da')
    await until("!document.querySelector('#addressList').hidden")
    await click('#addressList [role=option]:last-child')
    await wait(
      () => windows.selected.page.url() === 'https://www.google.com/search?q=da',
      'search typed prefix',
    )
    await click('#new')
    await until("!document.querySelector('#start').hidden")
    const [visited] = locked.tabs.values()
    windows.dispose(visited)
  } finally {
    dialog.showOpenDialog = originalPicker
  }
  const waitForSearch = (query) => {
    const expected = 'https://www.google.com/search?' + new URLSearchParams({ q: query })
    return wait(() => {
      const page = windows.selected?.page
      return page?.url() === expected && !page.webContents.isLoadingMainFrame()
    }, 'Google search for ' + query)
  }
  assert.match(await js("document.querySelector('#search').placeholder"), /Google/)
  await js(
    "document.querySelector('#search').value='кофе + чай'; document.querySelector('#searchBox').requestSubmit()",
  )
  await waitForSearch('кофе + чай')
  await enter('C++ & C#')
  await waitForSearch('C++ & C#')
  await enter('demo.invalid/private')
  await wait(() => windows.selected?.page?.url() === 'https://demo.invalid/private', 'private tab')
  const privateGuest = windows.selected.page.webContents
  await until("!!document.querySelector('#scheme .lock')")
  assert.equal(await js('document.title'), 'Только я — Agent Browser')
  await js("address.focus(); address.value = 'other.invalid'; address.dispatchEvent(new Event('input'))")
  assert.equal(await js("!!document.querySelector('#scheme .lock')"), false)
  await js("address.blur(); address.dispatchEvent(new Event('blur'))")
  assert.equal(await js("document.querySelector('#address').value"), 'https://demo.invalid/private')
  assert.equal(await js("!!document.querySelector('#scheme .lock')"), true)
  const personalContext = windows.context(locked)
  if (app.isPackaged && process.platform === 'darwin')
    await checkCookieEncryption(personalContext.partition, controller.store.dir)
  for (const navigation of [true, false])
    assert.equal(windows.permitted(personalContext, 'http://demo.invalid/unsafe', navigation), false)
  for (const name of ['will-frame-navigate', 'will-redirect']) {
    let blocked = false
    privateGuest.emit(name, {
      isMainFrame: true,
      url: 'http://demo.invalid/unsafe',
      preventDefault: () => {
        blocked = true
      },
    })
    assert.equal(blocked, true)
  }
  await privateGuest.executeJavaScript("localStorage.setItem('test','private')")
  await privateGuest.executeJavaScript("document.cookie='fixture=private; Secure; SameSite=Strict; Path=/'")
  assert.equal(await privateGuest.executeJavaScript('document.cookie'), 'fixture=private')
  const originalDialog = dialog.showMessageBox
  try {
    let choice = 0
    dialog.showMessageBox = async (parent, options) => {
      assert.equal(parent, win)
      assert.equal(options.defaultId, 0)
      assert.equal(options.cancelId, 0)
      assert.doesNotMatch(options.detail, /private-query/)
      return { response: choice }
    }
    const http = 'http://demo.invalid/?private-query'
    await windows.command({ op: 'navigate', value: http })
    assert.equal(locked.tabs.size, 1)
    const isolated = windows.context(locked, null, false, true)
    assert.equal(isolated.partition.isPersistent(), false)
    isolated.partition.protocol.handle('http', () => new Response('temporary'))
    mock(isolated)
    choice = 1
    await windows.command({ op: 'navigate', value: http })
    await wait(() => windows.selected?.page.url() === http, 'isolated HTTP tab')
    await until("document.querySelector('#transport').textContent === 'Не защищено'")
    await enter('https://demo.invalid/')
    await wait(() => windows.selected?.page.url() === 'https://demo.invalid/', 'temporary HTTPS')
    const separate = windows.selected.page.webContents
    assert.equal(await separate.executeJavaScript("localStorage.getItem('test')"), null)
    assert.equal(await separate.executeJavaScript('document.cookie'), '')
    windows.dispose(windows.selected)
    await wait(() => windows.selected?.page.webContents === privateGuest, 'return to personal tab')
  } finally {
    dialog.showMessageBox = originalDialog
  }
  assert.equal(windows.webTabs(privateInstance)[0].grant, undefined)
  assert.throws(() => controller.store.issue(privateInstance, 'key'))
  for (const op of ['control', 'site', 'key', 'login', 'accountTab'])
    await assert.rejects(controller.call(privateInstance, { op, enabled: true }), /Только я/)
  await assert.rejects(
    controller.action(privateInstance, 'user', new AbortController().signal, 'list_tabs', {}),
  )
  assert.equal(locked.enabled, false)
  await controller.start('personal')
  const personal = windows.active
  assert.deepEqual(
    (
      await js(
        'window.desktop.call(' +
          JSON.stringify({
            op: 'matchSites',
            text: 'da',
            instance: personal.instance.id,
            tab: personal.selected,
          }) +
          ')',
      )
    ).value,
    [],
  )
  mock(windows.context(personal))
  await until("document.querySelector('.instance.active b')?.textContent === 'Личное'")
  await capture('chat')
  await js("document.querySelector('textarea').value='Первый черновик'")
  await click('#tabs .pick')
  await until("!document.querySelector('#start').hidden")
  await click('#new')
  await until("document.querySelectorAll('#tabs .pick').length===2")
  await click('#tabs .tab:first-child .remove')
  await until("document.querySelectorAll('#tabs .pick').length===1")
  await until("!document.querySelector('#start').hidden")
  await capture('new')
  await enter('demo.invalid/first')
  await wait(() => windows.selected?.page.url() === 'https://demo.invalid/first', 'new tab load')
  const guest = windows.selected.page.webContents
  assert.deepEqual(
    await guest.executeJavaScript('[typeof window.desktop,typeof window.require,typeof window.process]'),
    ['undefined', 'undefined', 'undefined'],
  )
  assert.equal(await guest.executeJavaScript("localStorage.getItem('test')"), null)
  assert.equal(await guest.executeJavaScript('document.cookie'), '')
  await guest.executeJavaScript("localStorage.setItem('test','personal')")
  assert.equal(windows.activeView, windows.selected.page.view)
  const bounds = windows.activeView.getBounds()
  assert.equal(bounds.x, 242)
  assert.equal(bounds.y, 92)
  await wait(() => !guest.isLoadingMainFrame(), 'wait initial load')
  await guest.executeJavaScript("document.querySelector('a').click()", true)
  await wait(() => guest.getURL().endsWith('/second'), 'click')
  await until("!document.querySelector('#back').disabled")
  await click('#back')
  await wait(() => guest.getURL().endsWith('/first'), 'back')
  await until("!document.querySelector('#forward').disabled")
  await click('#forward')
  await wait(() => guest.getURL().endsWith('/second'), 'forward')
  await click('#collapse')
  await wait(() => windows.activeView.getBounds().x === 0, 'collapse')
  await click('#expand')
  await wait(() => windows.activeView.getBounds().x === 242, 'expand')
  windows.send('shortcut', 'find')
  await until("!document.querySelector('#find').hidden")
  assert.equal(windows.activeView.getBounds().y, 134)
  await click('#endFind')
  await until("document.querySelector('#find').hidden")
  await click('#control')
  await until(
    "!!document.querySelector('dialog input[value]') || !!document.querySelector('dialog [type=checkbox]')",
  )
  assert.equal(await js("document.querySelector('dialog [type=checkbox]').value"), 'https://demo.invalid')
  assert.equal(await js("document.querySelector('dialog [type=checkbox]').checked"), false)
  await capture('handoff')
  await click('dialog [type=checkbox]')
  await click('dialog .strong')
  await wait(() => personal.enabled && !windows.overlay, 'user granted the checked origin')
  assert.deepEqual(personal.instance.sites, ['https://demo.invalid'])
  assert.equal(personal.confirmActions, true)
  const followLink = () =>
    guest.executeJavaScript(
      `document.querySelector('a').href = 'https://outside.invalid/redirect';
      document.querySelector('a').click()`,
      true,
    )
  await followLink()
  await until(
    "!document.querySelector('#notice').hidden && document.querySelector('#notice').textContent.includes('Забрать управление')",
  )
  assert.equal(guest.getURL(), 'https://demo.invalid/second')
  const size = win.getSize()
  win.setSize(860, 560)
  await until('innerWidth === 860')
  assert.ok(
    await js(`(() => {
      const notice = document.querySelector('#notice')
      const rect = notice.getBoundingClientRect()
      return rect.width > 0 && rect.left >= document.querySelector('#url').getBoundingClientRect().right &&
        rect.right <= document.querySelector('#control').getBoundingClientRect().left &&
        notice.scrollHeight <= notice.clientHeight
    })()`),
    'navigation notice fits between the address bar and control button at minimum width',
  )
  win.setSize(...size)
  await click('#control')
  await wait(() => !personal.enabled, 'stop control')
  await controller.call(personal.instance, { op: 'control', enabled: true, confirmActions: false })
  assert.equal(
    windows.scope(personal.instance, new AbortController().signal, personal.instance.threads[0].id)
      .approveAction,
    undefined,
  )
  await controller.call(personal.instance, { op: 'control', enabled: false })
  assert.equal(personal.confirmActions, true)
  await until("document.querySelector('#notice').hidden")
  await followLink()
  await wait(() => guest.getURL() === 'https://result.invalid/page', 'manual link and cross-site redirect')
  await until("document.querySelector('#address').value === 'https://result.invalid/page'")
  assert.deepEqual(personal.instance.sites, ['https://demo.invalid'])
  await click('#back')
  await wait(() => guest.getURL() === 'https://demo.invalid/second', 'back after redirect')
  await click('#create')
  await wait(() => windows.overlay && !windows.activeView, 'hide for modal')
  await capture('create')
  await js(
    "document.querySelector('[name=name]').value='Исследование';document.querySelector('[name=sites]').value='demo.invalid';document.querySelector('dialog form').requestSubmit()",
  )
  await until("!!document.querySelector('[name=token]')")
  const token = await js("document.querySelector('[name=token]').value")
  const { i } = controller.store.lookup(token)
  const write = clipboard.writeText
  let copies = 0
  clipboard.writeText = (value) => {
    if (value === token) copies++
  }
  try {
    await click('dialog .actions button')
    await until("document.querySelector('dialog .actions button').textContent === 'Скопировано'")
    assert.equal(copies, 1)
  } finally {
    clipboard.writeText = write
  }
  await click('dialog .strong')
  await until(
    "document.querySelector('.instance.active b').textContent==='Исследование' && !document.querySelector('dialog').open",
  )
  await wait(() => !windows.overlay, 'modal close')
  clipboard.writeText = () => {
    copies++
  }
  try {
    const request = JSON.stringify({ op: 'copyKey', token, instance: i.id })
    assert.ok((await js('window.desktop.call(' + request + ')')).error)
    assert.equal(copies, 1)
  } finally {
    clipboard.writeText = write
  }
  assert.equal(windows.active.instance, i)
  assert.equal(windows.active.selected, 'chat')
  assert.equal(await js("document.querySelector('textarea').value"), '')
  mock(windows.context(windows.active))
  await capture('agent')
  const external = (name, args = {}) =>
    controller.external({ token, name, args }, new AbortController().signal)
  await assert.rejects(external('open_tab', { url: 'https://outside.invalid/' }))
  const { tab } = await external('open_tab', { url: 'https://demo.invalid/start' })
  assert.equal(windows.active.selected, 'chat', 'agent cannot steal focus')
  const disposable = await external('open_tab', { url: 'https://demo.invalid/close' })
  await external('close_tab', { tab: disposable.tab })
  assert.equal(windows.active.tabs.size, 1)
  const snap = await external('snapshot', { tab })
  assert.match(snap.text, /Проверка/)
  assert.equal((await external('list_tabs')).tabs[0].owned, true)
  const ask = dialog.showMessageBox
  let confirmations = 0
  try {
    dialog.showMessageBox = async (parent, options) => {
      assert.equal(parent, win)
      assert.equal(options.defaultId, options.cancelId)
      assert.ok(options.signal)
      assert.match(options.detail, /https:\/\/demo\.invalid/)
      assert.doesNotMatch(options.detail, /Казань|\/start/)
      return { response: confirmations++ === 0 ? 0 : 1 }
    }
    await assert.rejects(
      external('fill', { tab, ref: snap.controls[0].ref, value: 'Казань' }),
      /not approved/,
    )
    const retry = await external('snapshot', { tab })
    await external('fill', { tab, ref: retry.controls[0].ref, value: 'Казань' })
    assert.equal(confirmations, 2)
  } finally {
    dialog.showMessageBox = ask
  }
  // No UI command or tab change drives this activity indication.
  const pending = new AbortController()
  const operation = controller.external(
    { token, name: 'wait_for_text', args: { tab, text: 'absent phrase', timeoutMs: 9000 } },
    pending.signal,
  )
  const interrupted = assert.rejects(operation, { name: 'AbortError' })
  await until("document.querySelector('.external small')?.textContent === 'Работает'")
  pending.abort()
  await interrupted
  await until("document.querySelector('.external small')?.textContent === 'MCP'")
  await until("!!document.querySelector('#tabs .pick')")
  await click('#tabs .pick')
  await wait(() => !!windows.activeView, 'agent tab')
  const other = windows.activeView.webContents
  assert.notEqual(guest, other)
  assert.equal(await other.executeJavaScript("localStorage.getItem('test')"), null)
  assert.equal(await other.executeJavaScript('document.cookie'), '')
  assert.equal(await other.executeJavaScript("document.querySelector('input').value"), 'Казань')
  await click('#control')
  await wait(() => !windows.active.enabled, 'take over')
  await assert.rejects(external('list_tabs'), /управление/i)
  await click('.instance:nth-child(2) .selectInstance')
  await wait(
    () => windows.active === personal && windows.activeView?.webContents === guest,
    'instance switch',
  )
  await until("document.querySelector('#address').value.endsWith('/second')")
  await click('#pinned')
  await until("!document.querySelector('#conversation').hidden")
  assert.equal(await js("document.querySelector('textarea').value"), 'Первый черновик')
  await click('#addThread')
  await until("document.querySelector('#threads .selected').textContent==='Агент 2'")
  assert.equal(await js("document.querySelector('textarea').value"), '')
  await click('#threads .thread')
  await until("document.querySelector('textarea').value==='Первый черновик'")
  await capture('multiple')
  await click('#theme')
  await capture('alternative')
  win.setSize(860, 560)
  await capture('compact')
  // The fake provider is injected only after the actual UI workflow and
  // never connects to a signed-in service.
  controller.provider = async function* () {
    yield 'Готово'
  }
  await js("document.querySelector('#send').requestSubmit()")
  await until("document.querySelector('.assistant')?.textContent.includes('Готово')")
  assert.equal(personal.instance.threads[0].messages[0].content, 'Первый черновик')
  assert.equal(personal.instance.threads[1].messages.length, 0)
  const first = Promise.withResolvers()
  const finish = Promise.withResolvers()
  controller.provider = async function* () {
    yield 'Первая'
    await first.promise
    yield ' часть'
    await finish.promise
    yield ' ответа'
  }
  await js(
    "window.savedRow = document.querySelector('.assistant'); document.querySelector('textarea').value='Поток'; document.querySelector('#send').requestSubmit()",
  )
  await until(
    "document.querySelectorAll('.assistant')[1]?.textContent.endsWith('Первая') && !!document.querySelector('.progress')",
  )
  await js('window.streamRow = document.querySelectorAll(".assistant")[1]; true')
  first.resolve()
  await until("window.streamRow.textContent.endsWith('Первая часть')")
  finish.resolve()
  await until(
    "window.streamRow.textContent.endsWith('Первая часть ответа') && !document.querySelector('.progress')",
  )
  assert.equal(
    await js(
      "window.savedRow === document.querySelector('.assistant') && window.streamRow === document.querySelectorAll('.assistant')[1]",
    ),
    true,
  )
  assert.equal(await js("document.querySelectorAll('#chat .message').length"), 4)
  await click('#clear')
  await click('dialog .danger')
  await until("!document.querySelector('#chat .message') && !document.querySelector('dialog').open")
  await click('.remove')
  await wait(() => guest.isDestroyed(), 'tab close')
  assert.equal(windows.active.selected, 'chat')
  const profile = controller.store.account('Команда', 'demo.invalid')
  const login = windows.context(personal, profile, true)
  mock(login)
  windows.openIn(login, profile.origin, true)
  await wait(() => windows.selected?.page.url() === 'https://demo.invalid/', 'login')
  await controller.call(personal.instance, { op: 'control', enabled: true })
  const signal = new AbortController().signal
  const personalOwner = personal.instance.threads[0].id
  assert.deepEqual(windows.scope(personal.instance, signal, personalOwner).pages(), [])
  const team = controller.store.create({ name: 'Команда', kind: 'agent', accountIds: [profile.id] })
  await assert.rejects(windows.start(team.instance), /занят/)
  await windows.selected.page.webContents.executeJavaScript("localStorage.setItem('test','account-only')")
  windows.dispose(windows.selected)
  assert.equal(windows.logins.size, 0)
  await windows.start(team.instance)
  await windows.openAccount(team.instance, profile.id)
  await wait(() => windows.selected?.page.url() === 'https://demo.invalid/', 'borrowed profile')
  assert.equal(
    await windows.selected.page.webContents.executeJavaScript("localStorage.getItem('test')"),
    'account-only',
  )
  assert.equal(windows.scope(team.instance, signal, team.instance.threads[0].id).pages().length, 1)
  await windows.start(personal.instance)
  await windows.stop(team.instance)
  assert.equal(windows.leases.size, 0)
  const temporary = controller.store.issue(personal.instance, 'Короткий ключ')
  controller.store.lookup(temporary).key.until = Date.now() + 500
  windows.send('update')
  await until("!!document.querySelector('.external')")
  await until("!document.querySelector('.external')")
  assert.throws(() => controller.store.lookup(temporary))
  await windows.start(privateInstance)
  assert.equal(await privateGuest.executeJavaScript("localStorage.getItem('test')"), 'private')
  assert.deepEqual(windows.scope(personal.instance, signal, personalOwner).pages(), [])
  await controller.call(personal.instance, { op: 'control', enabled: true, confirmActions: false })
  await pauseAgents(controller)
  assert.equal(personal.enabled, false)
  assert.equal(personal.confirmActions, true)
  await until("document.querySelector('#control span').textContent === 'Только я'")
  await click('#protection')
  await wait(() => windows.overlay, 'protection settings')
  try {
    dialog.showMessageBox = async (_parent, options) => {
      assert.equal(options.defaultId, options.cancelId)
      return { response: 0 }
    }
    assert.equal(await windows.clearPersonalData(locked), false)
    assert.equal(await privateGuest.executeJavaScript('document.cookie'), 'fixture=private')
    await assert.rejects(windows.clearPersonalData(personal))
    dialog.showMessageBox = async () => ({ response: 1 })
    await click('dialog button.danger')
    await wait(() => privateGuest.isDestroyed() && !windows.overlay && windows.selected?.blank, 'clear data')
    assert.equal(privateInstance.frequentSites, undefined)
  } finally {
    dialog.showMessageBox = originalDialog
  }
  await enter('demo.invalid/private')
  await wait(() => windows.selected?.page?.url() === 'https://demo.invalid/private', 'clean personal tab')
  const cleanGuest = windows.selected.page.webContents
  assert.equal(await cleanGuest.executeJavaScript("localStorage.getItem('test')"), null)
  assert.equal(await cleanGuest.executeJavaScript('document.cookie'), '')
  assert.equal(await other.executeJavaScript("document.querySelector('input').value"), 'Казань')
  console.log('Desktop checks passed. Navigation, tabs, isolated agents, handoff, chat and drafts.')
}
