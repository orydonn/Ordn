import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { extname } from 'node:path'
import { domainToUnicode } from 'node:url'
import { promisify } from 'node:util'
import { crc32, inflateRaw } from 'node:zlib'

const inflate = promisify(inflateRaw)
const limit = 128 * 1024 * 1024
const invalid = 'Не удалось прочитать историю Safari. Выберите ZIP с историей или файл History.json.'
const tooLarge = 'История слишком большая. Экспортируйте один профиль Safari.'
const blocked = /work-?zilla/i

function check(ok) {
  if (!ok) throw new Error(invalid)
}

async function read(file, offset, length) {
  const bytes = Buffer.alloc(length)
  let done = 0
  while (done < length) {
    const { bytesRead } = await file.read(bytes, done, length - done, offset + done)
    check(bytesRead > 0)
    done += bytesRead
  }
  return bytes
}

// Safari ZIPs can also contain passwords and payment cards. Use the ZIP32
// directory to read only named history members, without extracting anything.
async function* histories(file, size) {
  // Standard exports have no ZIP comment. Only scan farther back if necessary.
  check(size >= 22)
  let tail = await read(file, size - 22, 22)
  if (tail.readUInt32LE(0) !== 0x06054b50) {
    const scan = Math.min(size, 22 + 0xffff)
    tail = await read(file, size - scan, scan)
  }
  const end = tail.lastIndexOf(Buffer.from('PK\x05\x06'))
  check(end >= 0 && end + 22 + tail.readUInt16LE(end + 20) === tail.length)
  const count = tail.readUInt16LE(end + 10)
  const length = tail.readUInt32LE(end + 12)
  const start = tail.readUInt32LE(end + 16)
  check(tail.readUInt32LE(end + 4) === 0 && count === tail.readUInt16LE(end + 8))
  check(length <= 2 * 1024 * 1024 && start + length === size - tail.length + end)
  const index = await read(file, start, length)
  let offset = 0
  let remaining = limit
  const names = new Set()
  for (let n = 0; n < count; n++) {
    const header = index.subarray(offset)
    check(header.readUInt32LE(0) === 0x02014b50)
    const nameSize = header.readUInt16LE(28)
    const name = header.subarray(46, 46 + nameSize)
    offset += 46 + nameSize + header.readUInt16LE(30) + header.readUInt16LE(32)
    check(offset <= length)
    const path = name.toString('utf8').normalize('NFC')
    const parts = path.split('/')
    const base = parts.pop()
    if (!/^(?:History|История|Журнал)(?:[\s_.(\[-].*)?\.json$/iu.test(base)) continue
    if (parts.includes('__MACOSX')) continue
    check(!parts.some((part) => !part || part === '..'))
    check(!/[\\\x00-\x1f]/.test(path) && !names.has(path) && names.size < 64)
    names.add(path)
    const method = header.readUInt16LE(10)
    const compressed = header.readUInt32LE(20)
    const expanded = header.readUInt32LE(24)
    const local = header.readUInt32LE(42)
    check((header.readUInt16LE(8) & 1) === 0 && (method === 0 || method === 8))
    check(expanded > 0 && compressed > 0 && local + 30 + name.length <= start)
    if (expanded > remaining || compressed > remaining) throw new Error(tooLarge)
    remaining -= Math.max(compressed, expanded)
    const entry = await read(file, local, 30 + name.length)
    check(entry.readUInt32LE(0) === 0x04034b50 && entry.readUInt16LE(8) === method)
    check(entry.readUInt16LE(6) === header.readUInt16LE(8))
    check(entry.readUInt16LE(26) === name.length && entry.subarray(30).equals(name))
    const data = local + entry.length + entry.readUInt16LE(28)
    check(data + compressed <= start)
    const payload = await read(file, data, compressed)
    const bytes = method === 0 ? payload : await inflate(payload, { maxOutputLength: expanded })
    check(bytes.length === expanded && crc32(bytes) === header.readUInt32LE(16))
    yield bytes
  }
  check(offset === length && names.size > 0)
}

function visits(bytes, onVisit) {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  check(Array.isArray(data?.history) && (data.metadata?.data_type ?? 'history') === 'history')
  let count = 0
  for (const row of data.history) {
    const raw = row?.url
    if (typeof raw !== 'string' || row.destination_url != null || raw.length > 16384) continue
    if (!/^https?:\/\/[^/]/i.test(raw) || /[\\\x00-\x1f]/.test(raw) || blocked.test(raw)) continue
    const url = URL.parse(raw)
    if (!url || url.username || url.password || blocked.test(domainToUnicode(url.hostname))) continue
    onVisit(raw)
    count++
  }
  return count
}

// Keep the caller's counts provisional until every profile has passed validation.
export async function readSafariHistory(path, onVisit) {
  try {
    const ext = extname(path).toLowerCase()
    check((ext === '.zip' || ext === '.json') && typeof onVisit === 'function')
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      check(stat.isFile() && stat.size > 0)
      if (stat.size > limit) throw new Error(tooLarge)
      if (ext === '.json') return visits(await read(file, 0, stat.size), onVisit)
      let count = 0
      for await (const bytes of histories(file, stat.size)) count += visits(bytes, onVisit)
      return count
    } finally {
      await file.close()
    }
  } catch (error) {
    throw new Error(error?.message === tooLarge ? tooLarge : invalid)
  }
}
