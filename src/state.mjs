import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isIP } from 'node:net'
import { domainToUnicode } from 'node:url'
import { encryptedFile, plainFile } from './storage.mjs'

export const home = process.env.AGENT_BROWSER_HOME || join(homedir(), '.agent-browser')
// Keep both the legacy (desktop) and development cookie stores out of packaged Ordn.
export const desktopDirectory = (packaged) =>
  process.env.AGENT_BROWSER_HOME || join(home, packaged ? 'desktop-v2' : 'desktop-dev')
export const socketPath = (dir) => join(dir, 'control.sock')
export const ensure = (condition, message = 'Недопустимый запрос') => {
  if (!condition) throw new Error(message)
}
export const canAutomate = (i) => i?.kind === 'personal' || i?.kind === 'agent'
const activeKey = (key) => Number.isSafeInteger(key.until) && key.until > Date.now()
export function agentFor(i, owner) {
  if (!canAutomate(i) || typeof owner !== 'string') return
  return i.keys.find((k) => k.id === owner && activeKey(k)) || i.threads.find((t) => t.id === owner)
}
export function label(value) {
  ensure(
    typeof value === 'string' && value.trim().length && value.length <= 70,
    'Введите название до 70 символов',
  )
  return value.trim()
}
export function webURL(value) {
  const u = new URL(value)
  ensure(['http:', 'https:'].includes(u.protocol) && !u.username && !u.password, 'Этот адрес недоступен')
  return u
}
// Restrictions on automated access also apply to grants, including saved ones.
export function agentURL(value) {
  const u = webURL(value)
  const host = u.hostname.toLowerCase().replace(/\.+$/, '')
  ensure(!/work-?zilla/i.test(domainToUnicode(host)), 'Этот сайт недоступен агентам')
  return u
}
export function site(value) {
  ensure(typeof value === 'string' && value.trim().length > 0 && value.length < 500, 'Укажите сайт')
  const u = agentURL(value.includes('://') ? value.trim() : 'https://' + value.trim())
  const host = u.hostname
  ensure(
    u.protocol === 'https:' &&
      !u.port &&
      host.includes('.') &&
      !isIP(host) &&
      !/(?:^|\.)(?:localhost|local|lan|internal|home|localdomain|arpa)\.?$/i.test(host) &&
      !host.endsWith('.') &&
      u.pathname === '/' &&
      !u.search &&
      !u.hash,
    'Укажите HTTPS-домен без пути, например example.org',
  )
  return u.origin
}
export const digest = (s) => createHash('sha256').update(s).digest('hex')
const thread = (title) => ({ id: randomUUID(), name: title, messages: [] })

// Partition names, chat drafts and command owners all depend on unique IDs.
// Check restored records before a window can borrow another profile's identity.
function checkIdentities(data) {
  const ids = new Set()
  const invalid = 'Некорректные данные профилей Ordn'
  const check = (item) => {
    const id = item?.id
    ensure(
      typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) && !ids.has(id),
      invalid,
    )
    ids.add(id)
  }
  for (const account of data.accounts) check(account)
  for (const i of data.instances) {
    check(i)
    ensure([i.keys, i.threads, i.sites, i.accountIds].every(Array.isArray) && i.threads.length, invalid)
    ensure(
      canAutomate(i) || (i.kind === 'protected' && !i.keys.length && !i.sites.length && !i.accountIds.length),
      invalid,
    )
    for (const key of i.keys) check(key)
    for (const t of i.threads) check(t)
  }
}

export class Store {
  #write
  static async openEncrypted(dir = home, safeStorage) {
    return new Store(dir, await encryptedFile(dir, safeStorage, checkIdentities))
  }
  constructor(dir = home, file = plainFile(dir)) {
    checkIdentities(file.data)
    this.dir = dir
    this.path = file.path
    this.data = file.data
    this.#write = file.write
  }
  save() {
    this.#write(this.data)
  }
  account(name, origin) {
    const value = { id: randomUUID(), name: label(name), origin: site(origin) }
    ensure(
      !this.data.accounts.some((a) => a.name === value.name && a.origin === value.origin),
      'Такой профиль уже есть',
    )
    this.data.accounts.push(value)
    this.save()
    return value
  }
  instance(id) {
    const i = this.data.instances.find((x) => x.id === id)
    ensure(i, 'Инстанс не найден')
    return i
  }
  create({ name, kind, accountIds = [], sites = [] }, issue = true) {
    ensure(['personal', 'agent', 'protected'].includes(kind), 'Укажите тип инстанса')
    ensure(Array.isArray(accountIds) && accountIds.length <= 12 && Array.isArray(sites) && sites.length <= 30)
    if (kind === 'protected') {
      ensure(!accountIds.length && !sites.length, 'В этом профиле нельзя подключать сайты для агентов')
      issue = false
    }
    const accounts = accountIds.map((id) => this.data.accounts.find((a) => a.id === id))
    ensure(accounts.every(Boolean), 'Неизвестный профиль')
    const value = {
      id: randomUUID(),
      name: label(name),
      kind,
      accountIds: [...accountIds],
      sites: [...new Set(sites.map(site))],
      keys: [],
      threads: [thread('Агент 1')],
    }
    this.data.instances.push(value)
    const token = issue ? this.issue(value, 'Внешний агент') : null
    if (!issue) this.save()
    return { instance: value, token }
  }
  addThread(i) {
    const value = thread('Агент ' + (i.threads.length + 1))
    i.threads.push(value)
    this.save()
    return value.id
  }
  issue(i, name) {
    ensure(canAutomate(i) && this.instance(i.id) === i, 'Для этого профиля нельзя выпускать ключи')
    const plain = 'ab1_' + randomBytes(32).toString('base64url')
    i.keys = i.keys.filter(activeKey)
    ensure(i.keys.length < 30, 'Слишком много ключей')
    i.keys.push({
      id: randomUUID(),
      name: label(name),
      hash: digest(plain),
      until: Date.now() + 24 * 3600000,
    })
    this.save()
    return plain
  }
  lookup(plain) {
    ensure(typeof plain === 'string' && /^ab1_[a-zA-Z0-9_-]{43}$/.test(plain), 'Ключ недействителен')
    const hash = digest(plain)
    for (const i of this.data.instances) {
      if (!canAutomate(i)) continue
      const key = i.keys.find((k) => k.hash === hash && activeKey(k))
      if (key) return { i, key }
    }
    throw new Error('Ключ недействителен')
  }
  revoke(i, id) {
    i.keys = i.keys.filter((k) => k.id !== id)
    this.save()
  }
}
