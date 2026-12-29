import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { Controller } from '../src/controller.mjs'
import { serveUI } from '../src/browser.mjs'
import { panelCommand, panelView, InstancePanel } from '../src/panel.mjs'

async function open(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ab-panel-'))
  const ui = await serveUI()
  const app = new Controller({ dir, chatURL: ui.url, headless: true })
  t.after(async () => {
    app.panel?.hide()
    await app.windows.close()
    ui.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const personal = await app.start()
  const page = app.windows.sessions.get(personal.id).chat
  page.setDefaultTimeout(5000)
  await page.getByText('Чем помочь?').waitFor()
  return { app, page, personal }
}

test('instance panel switches threads and launches instances without receiving any credentials or messages', async (t) => {
  const { app, page, personal } = await open(t)
  const id = personal.id
  const { instance, token } = app.store.create({ kind: 'agent', name: 'Проект', sites: ['site.invalid'] })
  personal.threads[0].messages.push({ role: 'user', content: 'Частное сообщение' })
  const view = await panelView(app)
  const output = JSON.stringify(view)
  assert.equal(view.instances.length, 2)
  assert.equal(view.instances[0].pids.length, 1)
  assert.deepEqual(view.instances[1].pids, [])
  for (const secret of [
    token,
    instance.keys[0].hash,
    'site.invalid',
    'Частное сообщение',
    app.windows.chatURL,
  ])
    assert.equal(output.includes(secret), false)
  const command = (op, props) => panelCommand(app, { id, op, ...props })
  await assert.rejects(command('control', { enabled: true }))
  await assert.rejects(command('key'))
  await assert.rejects(command('thread', { thread: instance.threads[0].id }))
  assert.equal(app.windows.sessions.get(id).enabled, false)
  await page.locator('textarea').fill('Первый черновик')
  await page.getByText('＋ Ещё агент').click()
  await page.getByText('Личное · Агент 2').waitFor()
  await page.locator('textarea').fill('Второй черновик')
  const result = await command('thread', { thread: personal.threads[0].id })
  assert.equal(result.activate, view.instances[0].pids[0])
  await page.getByText('Личное · Агент 1').waitFor()
  assert.equal(await page.locator('textarea').inputValue(), 'Первый черновик')
  await command('create')
  await page.locator('[name=name]').fill('Не закрывать')
  const busy = await command('thread', { thread: personal.threads[1].id })
  assert.match(busy.error, /закройте/)
  assert.equal(await page.locator('[name=name]').inputValue(), 'Не закрывать')
  await page.locator('#close').click()
  const other = await command('open', { id: instance.id })
  assert.notEqual(other.activate, result.activate)
  assert.equal(app.windows.sessions.get(instance.id).enabled, true)
  await command('take', { id: instance.id, enabled: true })
  assert.equal(app.windows.sessions.get(instance.id).enabled, false)
  assert.equal(instance.paused, true)
})

test(
  'macOS panel compiles, lays out without showing a window, and exits on pipe closure',
  { skip: process.platform !== 'darwin', timeout: 110000 },
  async (t) => {
    const { app, page, personal } = await open(t)
    app.panel = new InstancePanel(app, { smoke: true })
    const button = page.locator('#panel')
    await button.waitFor()
    await button.click()
    await page.getByText('Скрыть панель').waitFor({ timeout: 100000 })
    const child = app.panel.child
    assert.ok(child?.pid)
    const exit = once(child, 'exit', { signal: AbortSignal.timeout(6000) })
    await app.call(personal, { op: 'panel', open: false })
    const [code] = await exit
    assert.equal(code, 0)
    assert.equal(app.panel.open, false)
  },
)
