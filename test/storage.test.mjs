import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/state.mjs'
import { encryptedFile, prepareChromiumProfile } from '../src/storage.mjs'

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

test('Chromium checks permissions, links and runtime before using a profile', (t) => {
  const { dir } = fixture(t)
  const target = join(dir, 'target')
  mkdirSync(target)
  chmodSync(target, 0o755)
  writeFileSync(join(target, 'unrelated'), 'test')
  assert.throws(() => prepareChromiumProfile(target, true))
  assert.equal(statSync(target).mode & 0o777, 0o755)
  for (const path of ['profile', 'profile/chromium', 'profile/chromium/Partitions']) {
    const alias = join(dir, path)
    symlinkSync(target, alias)
    assert.throws(() => prepareChromiumProfile(join(dir, 'profile'), true))
    assert.equal(statSync(target).mode & 0o777, 0o755)
    rmSync(alias)
    mkdirSync(alias)
  }
  const root = join(dir, 'profile')
  const data = prepareChromiumProfile(root, true)
  assert.equal(prepareChromiumProfile(root, true), data)
  for (const path of [root, data, join(data, 'Partitions')]) assert.equal(statSync(path).mode & 0o777, 0o700)
  assert.throws(() => prepareChromiumProfile(root, false))
  assert.throws(() => prepareChromiumProfile(join(dir, 'desktop-v2'), false))
  assert.throws(() => prepareChromiumProfile(join(dir, 'desktop-dev'), true))
})

test('invalid identities block migration without replacing the original record', async (t) => {
  const { dir, path, read, storage } = fixture(t)
  const data = JSON.stringify({ version: 1, accounts: [], instances: [{ id: 'invalid' }] })
  writeFileSync(path, data, { mode: 0o600 })
  await assert.rejects(Store.openEncrypted(dir, storage))
  assert.equal(read(), data)
})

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

test('reopening desktop-v2 tightens permissions without replacing the file or rewrapping its key', async (t) => {
  const { dir: root, storage } = fixture(t)
  const dir = join(root, 'desktop-v2')
  const db = await Store.openEncrypted(dir, storage)
  const { instance } = db.create({ name: 'Local only', kind: 'protected' }, false)
  instance.threads[0].messages.push({ role: 'user', content: 'private draft' })
  db.data.checkUpdates = false
  db.save()
  const { path } = db
  const saved = readFileSync(path, 'utf8')
  const inode = statSync(path).ino
  chmodSync(dir, 0o755)
  chmodSync(path, 0o644)
  let unlocks = 0
  const reopened = await Store.openEncrypted(dir, {
    ...storage,
    encryptStringAsync: assert.fail,
    decryptStringAsync(handle) {
      unlocks++
      return storage.decryptStringAsync(handle)
    },
  })
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(path).ino, inode)
  assert.equal(readFileSync(path, 'utf8'), saved)
  assert.deepEqual(reopened.data, db.data)
  reopened.save()
  assert.equal(unlocks, 1)
  assert.notEqual(statSync(path).ino, inode)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).wrapped, JSON.parse(saved).wrapped)
  assert.deepEqual((await Store.openEncrypted(dir, storage)).data, db.data)
})

test('profile links, shared files and non-files are refused before reading or changing the target', async (t) => {
  const { dir, path, storage } = fixture(t)
  const target = join(dir, 'other')
  mkdirSync(target)
  const original = join(target, 'instances.json')
  const data = JSON.stringify({ version: 1, accounts: [], instances: [] })
  writeFileSync(original, data)
  chmodSync(target, 0o755)
  chmodSync(original, 0o644)
  const alias = join(dir, 'alias')
  symlinkSync(target, alias)
  await assert.rejects(Store.openEncrypted(alias + '/', storage))
  assert.throws(() => new Store(alias))
  assert.equal(statSync(target).mode & 0o777, 0o755)
  for (const file of [path, path + '.new']) {
    const cases = [() => symlinkSync(original, file), () => linkSync(original, file), () => mkdirSync(file)]
    for (const create of cases) {
      create()
      await assert.rejects(Store.openEncrypted(dir, storage))
      assert.throws(() => new Store(dir))
      assert.equal(statSync(original).mode & 0o777, 0o644)
      assert.equal(readFileSync(original, 'utf8'), data)
      rmSync(file, { recursive: true })
    }
  }
})

test('failed staging preserves the committed copy and a competing save wins during verification', async (t) => {
  const { dir, path, storage, read } = fixture(t)
  const file = await encryptedFile(dir, storage)
  const original = read()
  const value = { ...file.data, checkUpdates: false }
  let staged
  assert.throws(
    () =>
      file.write(value, () => {
        const tmp = join(
          dir,
          readdirSync(dir).find((entry) => entry.startsWith('instances.json.new-')),
        )
        staged = { original: read(), mode: statSync(tmp).mode & 0o777, text: readFileSync(tmp, 'utf8') }
        throw new Error('private verification details')
      }),
    /Не удалось сохранить данные Ordn\.$/,
  )
  assert.equal(staged.original, original)
  assert.equal(staged.mode, 0o600)
  assert.doesNotMatch(staged.text, /checkUpdates/)
  assert.equal(read(), original)
  assert.deepEqual(readdirSync(dir), ['instances.json'])
  const other = await Store.openEncrypted(dir, storage)
  assert.throws(() => file.write(value, () => other.save()), /изменён/)
  assert.deepEqual(readdirSync(dir), ['instances.json'])
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual((await Store.openEncrypted(dir, storage)).data, other.data)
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
    { isAsyncEncryptionAvailable: async () => 'false' },
    { isAsyncEncryptionAvailable: cancelled },
    { encryptStringAsync: cancelled },
    { encryptStringAsync: async (value) => Buffer.from(value) },
    { encryptStringAsync: async (value) => Buffer.from(value, 'base64') },
    { decryptStringAsync: cancelled },
    {
      decryptStringAsync: async () => ({
        result: randomBytes(32).toString('base64'),
        shouldReEncrypt: false,
      }),
    },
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

test('switching profile directories during setup cannot initialize a different profile', async (t) => {
  const { dir: root, storage } = fixture(t)
  const dir = join(root, 'desktop-v2')
  const moved = join(root, 'previous')
  await assert.rejects(
    Store.openEncrypted(dir, {
      ...storage,
      async encryptStringAsync(text) {
        renameSync(dir, moved)
        mkdirSync(dir, { mode: 0o700 })
        return storage.encryptStringAsync(text)
      },
    }),
  )
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(readdirSync(moved), [])
})

test('unlock rejects stale encrypted data and preserves a new recovery file during a prompt', async (t) => {
  const { dir, path, storage, read } = fixture(t)
  const active = await Store.openEncrypted(dir, storage)
  const duringUnlock = (change) =>
    Store.openEncrypted(dir, {
      ...storage,
      async decryptStringAsync(handle) {
        change()
        return storage.decryptStringAsync(handle)
      },
    })
  await assert.rejects(duringUnlock(() => active.create({ name: 'Updated', kind: 'protected' }, false)))
  assert.deepEqual((await Store.openEncrypted(dir, storage)).data, active.data)
  const saved = read()
  await assert.rejects(duringUnlock(() => writeFileSync(path + '.new', 'new pending data', { mode: 0o600 })))
  assert.equal(read(), saved)
  assert.equal(readFileSync(path + '.new', 'utf8'), 'new pending data')
})

test('a failed key rotation or invalid save leaves a readable v2 profile untouched', async (t) => {
  const { dir, storage, read } = fixture(t)
  const active = await Store.openEncrypted(dir, storage)
  active.create({ name: 'Preserved', kind: 'protected' }, false)
  const saved = read()
  await assert.rejects(
    Store.openEncrypted(dir, {
      ...storage,
      async decryptStringAsync(handle) {
        return { ...(await storage.decryptStringAsync(handle)), shouldReEncrypt: 'false' }
      },
    }),
  )
  await assert.rejects(
    Store.openEncrypted(dir, {
      ...storage,
      rotate: true,
      encryptStringAsync: async () => {
        throw new Error('private provider details')
      },
    }),
    (error) => !error.message.includes('private'),
  )
  const invalid = await Store.openEncrypted(dir, storage)
  invalid.data.instances = null
  assert.throws(() => invalid.save())
  assert.equal(read(), saved)
  assert.deepEqual(readdirSync(dir), ['instances.json'])
  assert.deepEqual((await Store.openEncrypted(dir, storage)).data, active.data)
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
