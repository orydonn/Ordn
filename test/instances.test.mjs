import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { Store, socketPath, site } from '../src/state.mjs'
import { Controller } from '../src/controller.mjs'
import { serveUI } from '../src/browser.mjs'
import { serveGateway } from '../src/gateway.mjs'
import { tools } from '../src/actions.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'ab-'))
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true })
async function run(t, provider) {
  const dir = tmp()
  const ui = await serveUI()
  const app = new Controller({ dir, chatURL: ui.url, headless: true, provider })
  t.after(async () => {
    await app.windows.close()
    ui.close()
    cleanup(dir)
  })
  return app
}
const allowed = 'https://demo.invalid'
const spec = { name: 'Мой агент', kind: 'agent', sites: [allowed] }
const external = (app, token, name = 'list_tabs', args = {}) =>
  app.external({ token, name, args }, new AbortController().signal)
const chat = (app, i) => app.windows.sessions.get(i.id).chat
async function fakePage(ctx, title = 'Fixture') {
  await ctx.route(allowed + '/**', (route) =>
    route.fulfill({
      contentType: 'text/html;charset=utf-8',
      body:
        '<title>' +
        title +
        '</title><h1>Проверка</h1><input type="text" aria-label="Поиск"><button>Далее</button>',
    }),
  )
}
async function waitJob(app, thread) {
  for (let n = 0; n < 150; n++) {
    if (!app.jobs.has(thread)) return
    await delay(25)
  }
  assert.fail('Job did not finish')
}
test('key material is shown once, scoped, expires, and revocation survives reopening', () => {
  const dir = tmp()
  try {
    const db = new Store(dir)
    const { token, instance } = db.create(spec)
    const second = db.issue(instance, 'Другая программа')
    assert.notEqual(token, second)
    assert.equal(statSync(db.path).mode & 0o777, 0o600)
    assert.equal(readFileSync(db.path, 'utf8').includes(token), false)
    const { key } = db.lookup(token)
    assert.throws(() => db.lookup(key.hash))
    assert.equal(new Store(dir).lookup(token).i.id, instance.id)
    db.revoke(instance, key.id)
    assert.throws(() => new Store(dir).lookup(token))
    db.lookup(second).key.until = Date.now() - 1
    assert.throws(() => db.lookup(second))
    for (const url of [
      'http://demo.invalid',
      'file:///etc',
      'https://127.0.0.1',
      'http://[::1]',
      'https://x:y@demo.invalid',
      'https://demo.invalid/path',
      'https://foo.local',
    ])
      assert.throws(() => site(url))
    assert.throws(() => db.create({ ...spec, accountIds: ['missing'] }))
  } finally {
    cleanup(dir)
  }
})

test('two instances, unprivileged lookalikes, exclusive account leases, take-over and revocation', async (t) => {
  const app = await run(t)
  const personal = await app.start()
  const account = app.store.account('Команда', 'workspace.invalid')
  const { instance: i, token } = app.store.create({ ...spec, accountIds: [account.id] })
  const { instance: other } = app.store.create({ ...spec, accountIds: [account.id] })
  const personalKey = app.store.issue(personal, 'Внешний агент')
  await app.windows.start(i)
  await assert.rejects(app.windows.start(other), /занят/)
  assert.equal(app.windows.sessions.size, 2)
  assert.equal(app.windows.sessions.get(i.id).contexts.size, 1, 'no account pages before explicit use')
  const own = chat(app, i)
  const ctx = own.context()
  const spoof = await ctx.newPage()
  await spoof.goto(app.windows.chatURL)
  assert.equal(await spoof.evaluate(() => typeof window.workspaceCommand), 'undefined')
  assert.equal((await fetch(new URL('/control', app.windows.chatURL))).status, 404)
  assert.equal((await fetch(app.windows.chatURL)).headers.get('cross-origin-opener-policy'), 'same-origin')
  await spoof.close()
  assert.equal(JSON.stringify(app.view(i)).includes(token), false)
  assert.equal(JSON.stringify(app.view(i)).includes(i.keys[0].hash), false)
  await assert.rejects(external(app, personalKey), /управление/i)
  await assert.rejects(external(app, token, 'open_tab', { url: 'http://127.0.0.1/chat' }), /not allowed/)
  await assert.rejects(
    external(app, token, 'open_tab', { url: 'https://demo.invalid.evil.invalid/' }),
    /not allowed/,
  )
  await fakePage(ctx)
  const { tab } = await external(app, token, 'open_tab', { url: allowed })
  assert.equal((await external(app, token)).tabs.length, 1)
  await app.call(personal, { op: 'control', enabled: true })
  await assert.rejects(external(app, personalKey, 'snapshot', { tab }), /unavailable/)
  assert.deepEqual((await external(app, personalKey)).tabs, [])
  const { controls } = await external(app, token, 'snapshot', { tab })
  assert.equal(controls[0].name, 'Поиск')
  await external(app, token, 'fill', { tab, ref: controls[0].ref, value: 'текст' })
  assert.equal(
    await ctx
      .pages()
      .find((p) => p.url().startsWith(allowed))
      .locator('input')
      .inputValue(),
    'текст',
  )
  await app.call(i, { op: 'control', enabled: false })
  await assert.rejects(external(app, token), /управление/i)
  await app.call(i, { op: 'control', enabled: true })
  await app.call(i, { op: 'revoke', id: i.keys[0].id })
  await assert.rejects(external(app, token), /недействителен/)
  await app.windows.stop(i)
  await app.windows.start(other)
  assert.equal(app.windows.leases.get(account.id), other.id)
  await assert.rejects(external(app, token))
})

test('chat UI creates a separate instance, changes threads, streams a response and issues a new key', async (t) => {
  const app = await run(t, async function* () {
    yield 'Ответ'
    yield ' готов'
  })
  const personal = await app.start()
  const page = chat(app, personal)
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  await page.getByText('Чем помочь?').waitFor()
  await page.locator('#create').click()
  await page.locator('[name=name]').fill('Покупки')
  await page.locator('[name=sites]').fill('demo.invalid')
  await page.getByText('Создать и получить ключ').click()
  const key = await page.locator('[name=token]').inputValue()
  const { i } = app.store.lookup(key)
  assert.equal(i.name, 'Покупки')
  await page.getByText('Открыть инстанс').click()
  await page.locator('dialog').waitFor({ state: 'hidden' })
  assert.equal(await page.locator('[name=token]').count(), 0)
  const instance = chat(app, i)
  instance.setDefaultTimeout(5000)
  await instance.getByText('＋ Ещё агент').click()
  await instance.getByText('Покупки · Агент 2').waitFor()
  await instance.locator('textarea').fill('Проверка')
  await instance.locator('#send').evaluate((e) => e.requestSubmit())
  await instance.getByText('Ответ готов').waitFor()
  assert.equal(i.threads.length, 2)
  assert.equal(i.threads[0].messages.length, 0)
  assert.equal(i.threads[1].messages.length, 2)
  await instance.locator('#access').click()
  await instance.getByText('Отозвать').click()
  await instance.getByText('Отозвать').waitFor({ state: 'hidden' })
  assert.throws(() => app.store.lookup(key))
  assert.deepEqual(errors, [])
})

test('embedded agent loop uses the same restricted operations, respects cancellation and separates threads', async (t) => {
  const app = await run(t, async function* ({ messages, instructions }) {
    if (messages[0].content === 'Поздний ответ') {
      await delay(120)
      yield JSON.stringify({ tool: 'open_tab', args: { url: allowed } })
    } else if (!instructions) yield 'Только чат'
    else if (messages.length === 1) yield JSON.stringify({ tool: 'open_tab', args: { url: allowed } })
    else if (messages.length === 3) {
      const response = JSON.parse(messages.at(-1).content)
      yield JSON.stringify({ tool: 'snapshot', args: { tab: response.untrustedToolData.tab } })
    } else yield JSON.stringify({ answer: JSON.parse(messages.at(-1).content).untrustedToolData.text })
  })
  const { instance: i } = app.store.create(spec)
  await app.windows.start(i)
  const ctx = chat(app, i).context()
  await fakePage(ctx)
  const thread = i.threads[0].id
  const send = (thread, text, useBrowser = true) =>
    app.call(i, { op: 'send', thread, provider: 'mock', text, useBrowser })
  const other = app.store.addThread(i)
  await Promise.all([send(thread, 'Прочитай'), send(other, 'Диалог', false)])
  await waitJob(app, thread)
  await waitJob(app, other)
  assert.match(i.threads[0].messages.at(-1).content, /Проверка/)
  assert.equal(i.threads[1].messages.at(-1).content, 'Только чат')
  const late = app.store.addThread(i)
  await send(late, 'Поздний ответ')
  await app.call(i, { op: 'control', enabled: false })
  await app.call(i, { op: 'control', enabled: true })
  await waitJob(app, late)
  assert.match(i.threads.at(-1).error, /Остановлено/)
  assert.equal(ctx.pages().length, 2)
})

test('local MCP client uses only its bearer capability and loses access on revoke', async (t) => {
  const app = await run(t)
  const { instance: i, token } = app.store.create(spec)
  await app.windows.start(i)
  await fakePage(chat(app, i).context())
  const server = await serveGateway(app)
  const cli = spawn(process.execPath, ['src/mcp.mjs'], {
    env: { AGENT_BROWSER_HOME: app.store.dir, AGENT_BROWSER_KEY: token },
  })
  try {
    assert.equal(statSync(socketPath(app.store.dir)).mode & 0o777, 0o600)
    const reader = createInterface({ input: cli.stdout })
    const request = async (id, method, params) => {
      cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      const [line] = await once(reader, 'line', { signal: AbortSignal.timeout(6000) })
      assert(!line.includes(token))
      return JSON.parse(line).result
    }
    assert.equal(
      (await request(1, 'initialize', { protocolVersion: '2025-11-25' })).serverInfo.name,
      'agent-browser',
    )
    const available = (await request(2, 'tools/list')).tools
    assert.equal(available.length, tools.length)
    for (const name of ['navigate', 'go_back', 'go_forward', 'wait_for_text', 'close_tab'])
      assert.ok(available.some((t) => t.name === name))
    const opened = await request(3, 'tools/call', { name: 'open_tab', arguments: { url: allowed } })
    assert.equal(opened.isError, false)
    const list = () => request(4, 'tools/call', { name: 'list_tabs', arguments: {} })
    assert.equal(JSON.parse((await list()).content[0].text).tabs[0].title, 'Fixture')
    app.store.revoke(i, i.keys[0].id)
    assert.equal((await list()).isError, true)
  } finally {
    cli.kill()
    server.close()
  }
})

test('separate account profile can be lent again without exposing other profiles or web logins', async (t) => {
  const app = await run(t)
  const account = app.store.account('Команда', 'demo.invalid')
  const { instance: i, token } = app.store.create({ ...spec, sites: [], accountIds: [account.id] })
  await app.windows.start(i)
  const session = app.windows.sessions.get(i.id)
  const ctx = await app.windows.context(session, account)
  await fakePage(ctx)
  const { tab } = await external(app, token, 'open_tab', { url: allowed })
  const page = ctx.pages().find((p) => p.url().startsWith(allowed))
  assert.ok(page)
  await page.evaluate(() => localStorage.setItem('test-layout', 'wide'))
  const primary = chat(app, i).context()
  assert.notEqual(primary, ctx)
  assert.equal(primary.pages().length, 1)
  await app.windows.stop(i)
  const { instance: guest, token: guestKey } = app.store.create(spec)
  await app.windows.start(guest)
  const clean = chat(app, guest).context()
  await fakePage(clean)
  await external(app, guestKey, 'open_tab', { url: allowed })
  assert.equal(
    await clean
      .pages()
      .find((p) => p.url().startsWith(allowed))
      .evaluate(() => localStorage.getItem('test-layout')),
    null,
  )
  await assert.rejects(external(app, guestKey, 'snapshot', { tab }), /unavailable/)
  await app.windows.stop(guest)
  const { instance: second, token: secondKey } = app.store.create({
    ...spec,
    sites: [],
    accountIds: [account.id],
  })
  await app.windows.start(second)
  const next = await app.windows.context(app.windows.sessions.get(second.id), account)
  await fakePage(next)
  await external(app, secondKey, 'open_tab', { url: allowed })
  assert.equal(
    await next
      .pages()
      .find((p) => p.url().startsWith(allowed))
      .evaluate(() => localStorage.getItem('test-layout')),
    'wide',
  )
})

test('personal owner can grant and remove a site, no stale references after hand-off', async (t) => {
  const app = await run(t)
  const i = await app.start()
  const token = app.store.issue(i, 'Тест')
  await fakePage(chat(app, i).context())
  await app.call(i, { op: 'site', value: allowed })
  await app.call(i, { op: 'control', enabled: true })
  const { tab } = await external(app, token, 'open_tab', { url: allowed })
  const { controls } = await external(app, token, 'snapshot', { tab })
  await app.call(i, { op: 'control', enabled: false })
  await app.call(i, { op: 'control', enabled: true })
  await assert.rejects(
    external(app, token, 'fill', { tab, ref: controls[0].ref, value: 'делать нельзя' }),
    /unavailable/,
  )
  const fresh = (await external(app, token)).tabs[0].id
  assert.notEqual(fresh, tab)
  await app.call(i, { op: 'control', enabled: false })
  await app.call(i, { op: 'site', value: allowed, remove: true })
  await app.call(i, { op: 'control', enabled: true })
  assert.deepEqual((await external(app, token)).tabs, [])
})

test('two profiles on the same origin require explicit account selection', async (t) => {
  const app = await run(t)
  const accounts = ['Личный', 'Работа'].map((name) => app.store.account(name, allowed))
  const { instance: i, token } = app.store.create({
    ...spec,
    sites: [],
    accountIds: accounts.map((a) => a.id),
  })
  await app.windows.start(i)
  const session = app.windows.sessions.get(i.id)
  assert.deepEqual(
    (await external(app, token)).accounts.map((a) => a.name),
    ['Личный', 'Работа'],
  )
  await assert.rejects(external(app, token, 'open_tab', { url: allowed }), /Specify one account/)
  await assert.rejects(external(app, token, 'open_tab', { url: allowed, account: 'unknown' }), /unavailable/)
  assert.equal(session.contexts.size, 1)
  await fakePage(await app.windows.context(session, accounts[1]))
  const opened = await external(app, token, 'open_tab', { url: allowed, account: 'Работа' })
  assert.equal(opened.account, 'Работа')
  assert(!session.contexts.has(accounts[0].id))
  assert.equal((await external(app, token)).tabs[0].account, 'Работа')
})

test('navigation and closing are bound to the creating key or chat, and end with handoff', async (t) => {
  const app = await run(t)
  const { instance: i, token } = app.store.create(spec)
  const second = app.store.issue(i, 'Агент 2')
  await app.windows.start(i)
  const ctx = chat(app, i).context()
  await fakePage(ctx)
  const manual = await ctx.newPage()
  await manual.goto(allowed + '/manual')
  const manualId = (await external(app, token)).tabs[0].id
  await assert.rejects(external(app, token, 'close_tab', { tab: manualId }), /not owned/)
  const { tab } = await external(app, token, 'open_tab', { url: allowed + '/first' })
  const navigate = { tab, url: allowed + '/second' }
  const owned = async (key, id) => (await external(app, key)).tabs.find((item) => item.id === id).owned
  assert.equal(await owned(token, tab), true)
  assert.equal(await owned(token, manualId), false)
  assert.equal(await owned(second, tab), false)
  await assert.rejects(external(app, second, 'navigate', navigate), /not owned/)
  await assert.rejects(external(app, second, 'close_tab', { tab }), /not owned/)
  const thread = (name, args) => app.action(i, i.threads[0].id, new AbortController().signal, name, args)
  await assert.rejects(thread('close_tab', { tab }), /not owned/)
  const own = await thread('open_tab', { url: allowed + '/chat' })
  await assert.rejects(external(app, token, 'close_tab', { tab: own.tab }), /not owned/)
  await thread('close_tab', { tab: own.tab })
  assert.equal((await external(app, token, 'navigate', navigate)).url, navigate.url)
  assert.equal((await external(app, token, 'go_back', { tab })).url, allowed + '/first')
  assert.equal((await external(app, token, 'go_forward', { tab })).url, navigate.url)
  const pending = external(app, token, 'wait_for_text', { tab, text: 'Никогда', timeoutMs: 9000 })
  const aborted = assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(external(app, second, 'snapshot', { tab }), /занята/)
  await app.call(i, { op: 'control', enabled: false })
  await app.call(i, { op: 'control', enabled: true })
  await aborted
  const fresh = (await external(app, token)).tabs.find((item) => item.url === navigate.url)
  assert.notEqual(fresh.id, tab)
  assert.equal(fresh.owned, false)
  await assert.rejects(external(app, token, 'close_tab', { tab: fresh.id }), /not owned/)
  assert.equal(ctx.pages().length, 3)
  assert.equal(manual.isClosed(), false)
})

test('address bar navigation from chat preserves drafts and opens a separate unprivileged tab', async (t) => {
  const app = await run(t)
  const personal = await app.start()
  const main = chat(app, personal)
  main.setDefaultTimeout(5000)
  const ctx = main.context()
  await fakePage(ctx)
  await main.getByText('Чем помочь?').waitFor()
  await main.locator('textarea').fill('Сохранить при переходе')
  const opened = ctx.waitForEvent('page', { timeout: 5000 })
  const target = allowed + '/page?private=hidden'
  // Chromium signals ERR_ABORTED when a top-level 204 keeps the old document.
  await main.goto(target).catch((e) => assert.match(e.message, /ERR_ABORTED/))
  const tab = await opened
  await tab.waitForURL(target, { timeout: 5000 })
  assert.equal(main.url(), app.windows.chatURL)
  assert.equal(await main.locator('textarea').inputValue(), 'Сохранить при переходе')
  assert.equal(await tab.evaluate(() => typeof window.workspaceCommand), 'undefined')
  const tabs = app.view(personal).tabs
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].host, 'demo.invalid')
  assert.equal(JSON.stringify(tabs).includes('hidden'), false)
  const { instance, token } = app.store.create(spec)
  await app.windows.start(instance)
  await assert.rejects(app.call(instance, { op: 'focusTab', id: tabs[0].id }), /закрыта/)
  await assert.rejects(external(app, token, 'focusTab', { id: tabs[0].id }), /инструмент/)
  await main.bringToFront()
  await main.locator('.webTab').getByText('demo.invalid').click()
  await tab.close()
  await assert.rejects(app.call(personal, { op: 'focusTab', id: tabs[0].id }), /закрыта/)
  await main.locator('.webTab').waitFor({ state: 'hidden' })
  const newTab = ctx.waitForEvent('page', { timeout: 5000 })
  await main.getByText('＋ Новая вкладка').click()
  const empty = await newTab
  await empty.waitForURL(/^chrome:\/\/new-?tab/, { timeout: 5000 })
  assert.equal(await empty.evaluate(() => typeof window.workspaceCommand), 'undefined')
  assert.equal(await main.locator('textarea').inputValue(), 'Сохранить при переходе')
})

test('handoff separates control references, keeps browser tabs, and forbids unlisted addresses in chat', async (t) => {
  const app = await run(t)
  const { instance: i, token } = app.store.create(spec)
  const second = app.store.issue(i, 'Второй агент')
  await app.windows.start(i)
  const main = chat(app, i)
  main.setDefaultTimeout(5000)
  const ctx = main.context()
  await fakePage(ctx)
  const { tab } = await external(app, token, 'open_tab', { url: allowed })
  const [shown] = app.view(i).tabs
  assert.equal(shown.agent, 'Внешний агент')
  assert.notEqual(shown.id, tab)
  const { controls } = await external(app, token, 'snapshot', { tab })
  await assert.rejects(external(app, second, 'fill', { tab, ref: controls[0].ref, value: 'чужой' }), /stale/)
  await assert.rejects(external(app, second, 'snapshot', { tab: shown.id }), /unavailable/)
  await main.goto('https://outside.invalid/path').catch((e) => assert.match(e.message, /ERR_ABORTED/))
  await main
    .locator('#notice')
    .getByText(/Проверьте адрес/)
    .waitFor()
  assert.equal(ctx.pages().length, 2)
  assert.equal(main.url(), app.windows.chatURL)
  await app.call(i, { op: 'control', enabled: false })
  const [after] = app.view(i).tabs
  assert.equal(after.id, shown.id)
  assert.equal(after.agent, undefined)
  await app.call(i, { op: 'focusTab', id: after.id })
})
