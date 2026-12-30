import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const invalid = 'Не удалось прочитать данные Ordn. Проверьте файл настроек и версию приложения.'
const locked =
  'Не удалось открыть хранилище Ordn. Проверьте доступ к связке ключей macOS и целостность данных.'

const changed = 'Профиль изменён. Перезапустите Ordn.'
const failed = 'Не удалось сохранить данные Ordn.'
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW
const statOptions = { bigint: true, throwIfNoEntry: false }

function revision(file) {
  if (!file) return
  const identity = [file.dev, file.ino, file.uid, file.mode]
  // Creating a staged file changes the directory timestamps.
  if (!file.isDirectory()) identity.push(file.nlink, file.size, file.mtimeNs, file.ctimeNs)
  return identity.join(':')
}
const revisionAt = (path) => revision(lstatSync(path, statOptions))

// Inspect and restrict the same descriptor we read. Never chmod a link target,
// another user's file, or an inode shared with a different profile.
function secure(fd, directory = false) {
  let file = fstatSync(fd, { bigint: true })
  if (process.getuid && file.uid !== BigInt(process.getuid())) throw new Error(invalid)
  if (directory ? !file.isDirectory() : !file.isFile() || file.nlink !== 1n) throw new Error(invalid)
  const mode = directory ? 0o700 : 0o600
  if ((Number(file.mode) & 0o7777) !== mode) {
    fchmodSync(fd, mode)
    file = fstatSync(fd, { bigint: true })
    if ((Number(file.mode) & 0o7777) !== mode) throw new Error(invalid)
  }
  return revision(file)
}

function inspect(path, { directory = false, read = false } = {}) {
  const file = lstatSync(path, statOptions)
  if (!file) {
    if (directory) throw new Error(invalid)
    return {}
  }
  if (directory ? !file.isDirectory() : !file.isFile()) throw new Error(invalid)
  const fd = openSync(path, noFollow | (directory ? constants.O_DIRECTORY : constants.O_NONBLOCK))
  try {
    const id = secure(fd, directory)
    return { id, text: read ? readFileSync(fd, 'utf8') : undefined }
  } finally {
    closeSync(fd)
  }
}

// Run before Chromium opens the profile. Cookie encryption is set in the
// executable, so a development binary must not reuse a packaged session.
export function prepareChromiumProfile(root, packaged) {
  const dir = resolve(root)
  const mode = packaged ? 'desktop-v2' : 'desktop-dev'
  const conflict = 'Этот профиль предназначен для другой сборки Ordn. Запустите её с отдельным профилем.'
  if (['desktop', 'desktop-dev', 'desktop-v2'].includes(basename(dir)) && basename(dir) !== mode)
    throw new Error(conflict)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // An accidental override must not change permissions on an unrelated directory.
  if (!lstatSync(dir).isDirectory()) throw new Error(invalid)
  const entries = readdirSync(dir).filter((entry) => entry !== '.DS_Store')
  if (
    entries.length &&
    !['.ordn-profile', 'instances.json', 'instances.json.new', 'chromium'].some((file) =>
      entries.includes(file),
    )
  )
    throw new Error(conflict)
  inspect(dir, { directory: true })
  const marker = join(dir, '.ordn-profile')
  const saved = inspect(marker, { read: true })
  if (saved.id && saved.text !== mode) throw new Error(conflict)
  const chromium = join(dir, 'chromium')
  for (const path of [chromium, join(chromium, 'Partitions')]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    inspect(path, { directory: true })
  }
  if (!saved.id) writeFileSync(marker, mode, { flag: 'wx', mode: 0o600 })
  return chromium
}

function load(root) {
  if (!root) throw new Error(invalid)
  const path = join(root, 'instances.json')
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const profile = inspect(dir, { directory: true })
  const current = inspect(path, { read: true })
  // The committed file always wins. Only recover a legacy .new if it is the sole copy.
  const backup = path + '.new'
  const pending = inspect(backup, { read: !current.id })
  const raw = current.text ?? pending.text
  const record = raw === undefined ? { version: 1, accounts: [], instances: [] } : JSON.parse(raw)
  let previous = current.id
  let legacy = pending.id
  // A Keychain prompt may outlive another process saving or moving this profile.
  const check = () => {
    if (revisionAt(dir) !== profile.id || revisionAt(path) !== previous || revisionAt(backup) !== legacy)
      throw new Error(changed)
  }
  const commit = (text, verify) => {
    try {
      check()
      previous = replace(path, text, verify, check)
    } catch (error) {
      throw new Error(error.message === changed ? changed : failed)
    }
  }
  const finish = () => {
    check()
    if (legacy) {
      unlinkSync(backup)
      legacy = undefined
    }
  }
  return { path, record, recovery: pending.text !== undefined, commit, finish }
}

function validate(data) {
  if (data?.version !== 1 || !Array.isArray(data.accounts) || !Array.isArray(data.instances))
    throw new Error(invalid)
  return data
}

function replace(path, text, verify, check) {
  const tmp = path + '.new-' + randomUUID()
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    secure(fd)
    writeFileSync(fd, text)
    fsyncSync(fd)
    const staged = revision(fstatSync(fd, { bigint: true }))
    if (verify) verify(JSON.parse(inspect(tmp, { read: true }).text))
    check()
    if (revisionAt(tmp) !== staged) throw new Error(changed)
    renameSync(tmp, path)
    // Keep tracking our inode even if another writer replaces the path immediately.
    return revision(fstatSync(fd, { bigint: true }))
  } catch (error) {
    if (revisionAt(tmp) === revision(fstatSync(fd, { bigint: true }))) unlinkSync(tmp)
    throw error
  } finally {
    closeSync(fd)
  }
}

// Classic Chromium and disposable test profiles. Refuse an encrypted file here.
export function plainFile(dir) {
  try {
    const { path, record, commit } = load(dir)
    return { path, data: validate(record), write: (data) => commit(JSON.stringify(validate(data))) }
  } catch {
    throw new Error(invalid)
  }
}

function bytes(value, length) {
  if (typeof value !== 'string') throw new Error(invalid)
  const buffer = Buffer.from(value, 'base64')
  if (!buffer.length || buffer.toString('base64') !== value || (length && buffer.length !== length))
    throw new Error(invalid)
  return buffer
}

async function unwrap(safeStorage, wrapped) {
  const decoded = await safeStorage.decryptStringAsync(bytes(wrapped))
  if (typeof decoded?.shouldReEncrypt !== 'boolean') throw new Error(locked)
  return { key: bytes(decoded.result, 32), rotate: decoded.shouldReEncrypt }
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
export async function encryptedFile(dir, safeStorage, validateIdentities) {
  try {
    if ((await safeStorage.isAsyncEncryptionAvailable()) !== true) throw new Error(locked)
    const { path, record, recovery, commit, finish } = load(dir)
    let data, key, wrapped, rotate
    if (record.version === 2) {
      wrapped = record.wrapped
      const decoded = await unwrap(safeStorage, wrapped)
      key = decoded.key
      data = validate(JSON.parse(unseal(record, key)))
      rotate = decoded.rotate
    } else {
      data = validate(record)
      key = randomBytes(32)
    }
    validateIdentities?.(data)
    if (!wrapped || rotate) {
      const keyText = key.toString('base64')
      const protectedKey = await safeStorage.encryptStringAsync(keyText)
      if (!Buffer.isBuffer(protectedKey) || protectedKey.equals(key) || protectedKey.toString() === keyText)
        throw new Error(locked)
      wrapped = protectedKey.toString('base64')
      const check = await unwrap(safeStorage, wrapped)
      if (!check.key.equals(key)) throw new Error(locked)
    }
    const write = (value, verify) => commit(seal(JSON.stringify(validate(value)), key, wrapped), verify)
    if (record.version === 1 || rotate || recovery) {
      // Re-read and authenticate the staged file before replacing the sole good copy.
      write(data, (saved) => {
        if (unseal(saved, key) !== JSON.stringify(data)) throw new Error(invalid)
      })
    }
    finish()
    return { path, data, write }
  } catch {
    throw new Error(locked)
  }
}
