import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { execute } from '../src/actions.mjs'
import { Windows } from '../src/browser.mjs'
import { ElectronPage } from '../src/electron-page.mjs'

const url = 'https://demo.invalid/'

function fixture({ classic = false } = {}) {
  const windows = new Windows({ store: { data: { accounts: [] } }, chatURL: 'https://chat.invalid/' })
  const instance = {
    id: 'one',
    kind: 'personal',
    sites: [new URL(url).origin],
    accountIds: [],
    threads: [{ id: 'creator' }],
    keys: [],
  }
  const controller = new AbortController()
  const creating = Promise.withResolvers()
  const created = Promise.withResolvers()
  const loading = Promise.withResolvers()
  const tabs = new Map()
  const ctx = {
    pages: () => [...tabs.values()].map((tab) => tab.page),
    newPage: async () => {
      tabs.set('guest', { page })
      creating.resolve()
      return created.promise
    },
  }
  const s = {
    instance,
    enabled: true,
    chat: {},
    ...(classic ? { userTabs: new WeakMap() } : { selected: 'chat', tabs }),
    tabIds: new WeakMap(),
    owners: new WeakMap(),
    contexts: new Map([['', ctx]]),
  }
  windows.sessions.set(instance.id, s)
  const wc = Object.assign(new EventEmitter(), {
    getURL: () => url,
    isLoadingMainFrame: () => false,
    isDestroyed: () => !tabs.has('guest'),
    loadURL: async () => loading.resolve(), // Never commit. Cancellation must interrupt goto.
    close: () => {
      tabs.delete('guest')
      wc.emit('destroyed')
    },
  })
  const page = new ElectronPage({ webContents: wc })
  const scope = windows.scope(instance, controller.signal, 'creator')
  return { windows, instance, controller, creating, created, loading, ctx, page, scope, s }
}

const preserve = {
  'the user selected the tab': ({ s }) => (s.selected = 'guest'),
  'the user took control': ({ s }) => (s.enabled = false),
  'control was revoked and restored': ({ s }) => (s.owners = new WeakMap()),
  'the creator changed': ({ s, page }) => s.owners.set(page, 'other'),
  'the window is closing': ({ s }) => (s.closing = true),
  'the session was replaced': ({ windows, instance, s }) => windows.sessions.set(instance.id, { ...s }),
}

for (const phase of ['newPage', 'goto']) {
  for (const [reason, change] of Object.entries({ '': null, ...preserve })) {
    const expected = change ? 'keeps the tab when ' + reason : 'discards the unfinished guest'
    test('open_tab cancelled during ' + phase + ' ' + expected, async () => {
      const f = fixture()
      const { controller, creating, created, loading, page, scope, s } = f
      const pending = execute('open_tab', { url }, scope)
      if (phase === 'newPage') await creating.promise
      else {
        created.resolve(page)
        await loading.promise
        assert.equal(scope.ownsPage(page), true)
      }
      change?.(f)
      controller.abort()
      if (phase === 'newPage') created.resolve(page)
      await assert.rejects(pending, { name: 'AbortError' })
      assert.equal(page.isClosed(), !change)
      assert.equal(scope.ownsPage(page), false)
      assert.equal(scope.allowURL(url), false)
      assert.deepEqual(scope.pages(), [])
      if (phase === 'newPage' && change) assert.notEqual(s.owners.get(page), 'creator')
    })
  }
}

test('cancellation permits only cleanup of this opening, never normal tab access', async () => {
  const { controller, created, page, scope, windows, instance } = fixture()
  created.resolve(page)
  await scope.newPage(url)
  const another = windows.scope(instance, new AbortController().signal, scope.owner)
  controller.abort()
  assert.equal(scope.canDiscardOpening(page), true)
  assert.equal(scope.ownsPage(page), false)
  assert.equal(another.ownsPage(page), true)
  assert.equal(another.canDiscardOpening(page), false)
  await page.close()
  assert.equal(scope.canDiscardOpening(page), false)
})

test('classic Chromium keeps a tab explicitly selected by the user during navigation', async () => {
  const { controller, created, loading, page, scope, windows, instance } = fixture({ classic: true })
  page.bringToFront = async () => {}
  created.resolve(page)
  const pending = execute('open_tab', { url }, scope)
  await loading.promise
  await windows.focusTab(instance, windows.webTabs(instance)[0].id)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(page.isClosed(), false)
})

test('open_tab still discards a guest on ordinary navigation failure', async () => {
  const { created, page, scope } = fixture()
  page.webContents.loadURL = async () => {
    throw new Error('Load failed')
  }
  created.resolve(page)
  await assert.rejects(execute('open_tab', { url }, scope), /Browser action failed/)
  assert.equal(page.isClosed(), true)
})

test('a grant change while waiting for the context prevents newPage altogether', async () => {
  const { ctx, windows, scope, s } = fixture()
  windows.context = async () => {
    s.owners = new WeakMap()
    return ctx
  }
  await assert.rejects(scope.newPage(url), /Управление отозвано/)
  assert.equal(s.tabs.size, 0)
})
