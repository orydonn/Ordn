import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

const invalid = 'Не удалось прочитать данные Ordn. Проверьте файл настроек и версию приложения.'
const locked =
  'Не удалось открыть хранилище Ordn. Проверьте доступ к связке ключей macOS и целостность данных.'

function read(path) {
  try {
    return readFileSync(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
}

function revision(path) {
  const file = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  return file && [file.dev, file.ino, file.size, file.mtimeNs].join(':')
}

function load(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const path = join(dir, 'instances.json')
  let previous = revision(path)
  const current = read(path)
  // The committed file always wins. Only recover a legacy .new if it is the sole copy.
  const pending = current === undefined ? read(path + '.new') : undefined
  const raw = current ?? pending
  const record = raw === undefined ? { version: 1, accounts: [], instances: [] } : JSON.parse(raw)
  // A Keychain prompt may outlive another process saving the same profile.
  // Reject stale writers, including a classic store left open during migration.
  const commit = (text, verify) => {
    if (revision(path) !== previous) throw new Error('Профиль изменён. Перезапустите Ordn.')
    replace(path, text, verify)
    previous = revision(path)
  }
  return { path, record, recovery: pending !== undefined, commit }
}

function validate(data) {
  if (data?.version !== 1 || !Array.isArray(data.accounts) || !Array.isArray(data.instances))
    throw new Error(invalid)
  return data
}

function replace(path, text, verify) {
  const tmp = path + '.new-' + randomUUID()
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600, flush: true })
    if (verify) verify(JSON.parse(read(tmp)))
    renameSync(tmp, path)
  } catch {
    rmSync(tmp, { force: true })
    throw new Error('Не удалось сохранить данные Ordn.')
  }
}

// Classic Chromium and disposable test profiles. Refuse an encrypted file here.
export function plainFile(dir) {
  try {
    const { path, record, commit } = load(dir)
    return { path, data: validate(record), write: (data) => commit(JSON.stringify(data)) }
  } catch {
    throw new Error(invalid)
  }
}

function bytes(value, length) {
  const buffer = Buffer.from(value, 'base64')
  if (!buffer.length || buffer.toString('base64') !== value || (length && buffer.length !== length))
    throw new Error(invalid)
  return buffer
}

// safeStorage protects a per-store data key. Saves stay synchronous and require
// no Keychain round trip. Bind the wrapped key and file format to every record.
function seal(text, key, wrapped) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from('ordn:v2:' + wrapped))
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return JSON.stringify({
    version: 2,
    wrapped,
    iv: iv.toString('base64'),
    body: body.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  })
}

function unseal(record, key) {
  if (record.version !== 2) throw new Error(invalid)
  const cipher = createDecipheriv('aes-256-gcm', key, bytes(record.iv, 12))
  cipher.setAAD(Buffer.from('ordn:v2:' + record.wrapped))
  cipher.setAuthTag(bytes(record.tag, 16))
  return Buffer.concat([cipher.update(bytes(record.body)), cipher.final()]).toString('utf8')
}

// Use only after app.whenReady(). Avoid surfacing JSON fragments or native
// provider errors to the startup dialog, console or renderer.
export async function encryptedFile(dir, safeStorage) {
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error(locked)
    const { path, record, recovery, commit } = load(dir)
    let data, key, wrapped, rotate
    if (record.version === 2) {
      wrapped = record.wrapped
      const decoded = await safeStorage.decryptStringAsync(bytes(wrapped))
      key = bytes(decoded.result, 32)
      data = validate(JSON.parse(unseal(record, key)))
      rotate = decoded.shouldReEncrypt
    } else {
      data = validate(record)
      key = randomBytes(32)
    }
    if (!wrapped || rotate) {
      const keyText = key.toString('base64')
      const protectedKey = await safeStorage.encryptStringAsync(keyText)
      if (!Buffer.isBuffer(protectedKey) || protectedKey.equals(key) || protectedKey.toString() === keyText)
        throw new Error(locked)
      wrapped = protectedKey.toString('base64')
      const check = await safeStorage.decryptStringAsync(bytes(wrapped))
      if (!bytes(check.result, 32).equals(key)) throw new Error(locked)
    }
    const write = (value, verify) => commit(seal(JSON.stringify(value), key, wrapped), verify)
    if (record.version === 1 || rotate || recovery) {
      // Re-read and authenticate the staged file before replacing the sole good copy.
      write(data, (saved) => {
        if (unseal(saved, key) !== JSON.stringify(data)) throw new Error(invalid)
      })
    }
    rmSync(path + '.new', { force: true })
    return { path, data, write }
  } catch {
    throw new Error(locked)
  }
}
