import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { denyCertificates, denyPermissions, pauseAgents, unsafeLaunch } from '../src/desktop-policy.mjs'

test('rejects unsafe launch options before opening a desktop profile', () => {
  const command = (...names) => {
    const switches = new Set(names)
    return { hasSwitch: (name) => switches.has(name), removeSwitch: (name) => switches.delete(name) }
  }
  const defaults = command('allow-file-access-from-files')
  assert.equal(unsafeLaunch(defaults, []), false)
  assert.equal(defaults.hasSwitch('allow-file-access-from-files'), false)
  assert.equal(unsafeLaunch(command('use-mock-keychain', 'user-data-dir'), [], true), false)
  assert.equal(unsafeLaunch(command('disable-web-security'), [], true), true)
  assert.equal(unsafeLaunch(command(), ['Agent Browser']), false)
  for (const name of [
    'use-mock-keychain',
    'ignore-certificate-errors',
    'ignore-certificate-errors-spki-list',
    'disable-web-security',
    'no-sandbox',
    'remote-debugging-port',
    'remote-debugging-pipe',
    'allow-insecure-localhost',
    'user-data-dir',
    'log-net-log',
    'ssl-key-log-file',
  ])
    assert.equal(unsafeLaunch(command(name), []), true, name)
  assert.equal(unsafeLaunch(command(), ['--disable-features=Example']), true)
})

test('never selects a client certificate or proceeds past TLS errors', () => {
  const app = new EventEmitter()
  denyCertificates(app)
  const events = []
  const event = { preventDefault: () => events.push('prevented') }
  app.emit('certificate-error', event, {}, 'https://test.invalid/', 'invalid', {}, (ok) => events.push(ok))
  app.emit('select-client-certificate', event, {}, 'https://test.invalid/', [{}], (cert) => events.push(cert))
  assert.deepEqual(events, [false, 'prevented', undefined])
})

test('denies access to devices, screen capture, clipboard and system permissions', () => {
  const handlers = {}
  denyPermissions({
    setPermissionRequestHandler: (fn) => {
      handlers.request = fn
    },
    setPermissionCheckHandler: (fn) => {
      handlers.check = fn
    },
    setDevicePermissionHandler: (fn) => {
      handlers.device = fn
    },
    setDisplayMediaRequestHandler: (fn) => {
      handlers.screen = fn
    },
  })
  for (const name of ['media', 'geolocation', 'notifications', 'clipboard-read', 'fullscreen', 'usb']) {
    let response
    handlers.request(null, name, (value) => {
      response = value
    })
    assert.equal(response, false)
    assert.equal(handlers.check(null, name), false)
  }
  assert.equal(handlers.device({}), false)
  let streams
  handlers.screen({}, (value) => {
    streams = value
  })
  assert.equal(streams, null)
})

test('screen lock pauses all active grants even if an earlier save failed', async () => {
  const sessions = [
    { instance: 'private', enabled: false },
    { instance: 'a', enabled: true },
    { instance: 'b', enabled: true },
  ]
  const revoked = []
  const notifications = []
  await pauseAgents({
    windows: { sessions, send: (kind) => notifications.push(kind) },
    async call(instance, message) {
      assert.deepEqual(message, { op: 'control', enabled: false })
      revoked.push(instance)
      if (instance === 'a') throw new Error('test')
    },
  })
  assert.deepEqual(revoked, ['a', 'b'])
  assert.deepEqual(notifications, ['update', 'notice'])
})
