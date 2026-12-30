import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/state.mjs'

// Keep all key material in memory. Never contact an OS credential store.
function fakeStorage() {
  const keys = new Map()
  return {
    rotate: false,
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(text) {
      const handle = randomBytes(32)
      keys.set(handle.toString('hex'), text)
      return handle
    },
    async decryptStringAsync(handle) {
      const result = keys.get(handle.toString('hex'))
      if (!result) throw new Error('test provider refused a private identifier')
      return { result, shouldReEncrypt: this.rotate }
    },
  }
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ordn-storage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'instances.json')
  const storage = fakeStorage()
  return { dir, path, storage, read: () => readFileSync(path, 'utf8') }
}

test('protected stores reopen and use fresh nonces without per-save Keychain requests', async (t) => {
  const { dir, path, storage, read } = fixture(t)
  const db = await Store.openEncrypted(dir, storage)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.deepEqual((await Store.openEncrypted(dir, storage)).data, db.data)
  const { instance } = db.create({ name: 'Private browser', kind: 'personal' }, false)
  instance.threads[0].messages.push({ role: 'user', content: 'Тестовое сообщение 🔐' })
  db.save()
  const previous = JSON.parse(read())
  db.save()
  const saved = JSON.parse(read())
  assert.equal(previous.wrapped, saved.wrapped)
  assert.notEqual(previous.iv, saved.iv)
  assert.notEqual(previous.body, saved.body)
  assert.doesNotMatch(read(), /Private browser|Тестовое сообщение/)
  assert.deepEqual((await Store.openEncrypted(dir, storage)).data, db.data)
  assert.throws(() => new Store(dir))
  assert.deepEqual(JSON.parse(read()), saved)
})

test('migration and key rotation preserve accounts, conversations and capabilities', async (t) => {
  const { dir, path, storage, read } = fixture(t)
  const legacy = new Store(dir)
  const account = legacy.account('Project', 'demo.invalid')
  const { instance, token } = legacy.create({ kind: 'agent', name: 'Team', accountIds: [account.id] })
  instance.threads[0].messages.push({ role: 'user', content: 'private draft' })
  legacy.save()
  writeFileSync(path + '.new', 'interrupted plaintext update')
  const db = await Store.openEncrypted(dir, storage)
  assert.deepEqual(readdirSync(dir), ['instances.json'])
  assert.equal(db.lookup(token).i.id, instance.id)
  assert.deepEqual(db.data, legacy.data)
  assert.throws(() => legacy.save(), /изменён/)
  assert.doesNotMatch(read(), /private draft|demo\.invalid|Project/)
  const wrapped = JSON.parse(read()).wrapped
  storage.rotate = true
  await Store.openEncrypted(dir, storage)
  assert.notEqual(JSON.parse(read()).wrapped, wrapped)
  storage.rotate = false
  assert.deepEqual((await Store.openEncrypted(dir, storage)).data, legacy.data)
})

test('a sole legacy .new is recovered, while failed verification preserves the original files', async (t) => {
  const { dir, path, storage, read } = fixture(t)
  const legacy = new Store(dir)
  legacy.create({ name: 'Private instance', kind: 'personal' }, false)
  const original = read()
  writeFileSync(path + '.new', 'private pending change')
  const cancelled = async () => {
    throw new Error('private provider details')
  }
  for (const changes of [
    { isAsyncEncryptionAvailable: async () => false },
    { encryptStringAsync: cancelled },
    { encryptStringAsync: async (value) => Buffer.from(value) },
    { decryptStringAsync: cancelled },
    { decryptStringAsync: async () => ({ result: randomBytes(32).toString('base64') }) },
  ]) {
    await assert.rejects(
      Store.openEncrypted(dir, { ...storage, ...changes }),
      (e) => !/private/i.test(e.message),
    )
    assert.equal(read(), original)
    assert.equal(readFileSync(path + '.new', 'utf8'), 'private pending change')
  }
  renameSync(path, path + '.new')
  const recovered = await Store.openEncrypted(dir, storage)
  assert.deepEqual(recovered.data, legacy.data)
  assert.deepEqual(readdirSync(dir), ['instances.json'])
  assert.doesNotMatch(read(), /Private instance/)
})

test('a concurrent update during a Keychain prompt is not overwritten', async (t) => {
  const { dir, storage, read } = fixture(t)
  const legacy = new Store(dir)
  legacy.save()
  await assert.rejects(
    Store.openEncrypted(dir, {
      ...storage,
      async encryptStringAsync(text) {
        legacy.create({ kind: 'personal', name: 'Updated' }, false)
        return storage.encryptStringAsync(text)
      },
    }),
  )
  assert.deepEqual(JSON.parse(read()), legacy.data)
  assert.deepEqual(readdirSync(dir), ['instances.json'])
})

test('unavailable keys and damaged records never reset a profile or fall back to plaintext', async (t) => {
  const { dir, path, storage, read } = fixture(t)
  await assert.rejects(Store.openEncrypted(dir, undefined))
  assert.deepEqual(readdirSync(dir), [])
  const db = await Store.openEncrypted(dir, storage)
  db.create({ name: 'Private instance', kind: 'personal' }, false)
  const original = read()
  await assert.rejects(Store.openEncrypted(dir, fakeStorage()), (e) => !e.message.includes('private'))
  assert.equal(read(), original)
  const envelope = JSON.parse(original)
  const body = Buffer.from(envelope.body, 'base64')
  body[0] ^= 1
  writeFileSync(path + '.new', JSON.stringify(db.data))
  for (const text of [
    JSON.stringify({ ...envelope, body: body.toString('base64') }),
    JSON.stringify({ ...envelope, tag: '' }),
    JSON.stringify({ ...envelope, version: 3 }),
    '{"version":1,"private":true}',
    'private malformed content',
  ]) {
    writeFileSync(path, text)
    await assert.rejects(Store.openEncrypted(dir, storage), (e) => !e.message.includes('private'))
    assert.equal(read(), text)
  }
})
