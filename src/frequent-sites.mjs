import { domainToUnicode } from 'node:url'
import { isIP } from 'node:net'
import { containsAccessKey } from './omnibox.mjs'
import { ensure } from './state.mjs'
import { readSafariHistory } from './safari-import.mjs'

const limit = 1500
const hostPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/
const local = /(?:^|\.)(?:localhost|local|lan|internal|home|localdomain|arpa|onion)$/i

// A Safari visit contributes only a hostname. No paths, ports, credentials,
// search terms, timestamps, titles, icons or network lookups.
export function frequentHost(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\/[^/\\]/i.test(raw) || /[\x00-\x1f\\]/.test(raw)) return
  const url = URL.parse(raw)
  if (!url || url.username || url.password || url.port) return
  const host = url.hostname.replace(/\.$/, '')
  if (!hostPattern.test(host) || isIP(host) || local.test(host) || containsAccessKey(host)) return
  if (/work-?zilla/i.test(domainToUnicode(host))) return
  return host
}

export async function collectSites(file, read = readSafariHistory) {
  const counts = new Map()
  await read(file, (url) => {
    const host = frequentHost(url)
    if (host) counts.set(host, (counts.get(host) || 0) + 1)
  })
  ensure(counts.size, 'В истории нет подходящих сайтов. Список подсказок не изменён.')
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length).slice(0, limit)
}

// Only called from the trusted shell. Do not expose this list through Controller.view or actions.
export function replaceSites(store, instance, rows) {
  ensure(instance.kind === 'protected' && store.instance(instance.id) === instance)
  const before = instance.frequentSites
  if (rows.length) instance.frequentSites = rows
  else delete instance.frequentSites
  try {
    store.save()
  } catch (error) {
    if (before) instance.frequentSites = before
    else delete instance.frequentSites
    throw error
  }
  return rows.length
}

export function matchSites(instance, text) {
  if (instance?.kind !== 'protected' || !Array.isArray(instance.frequentSites) || typeof text !== 'string')
    return []
  if (text.length > 253 || !/^[\p{L}\p{M}\p{N}.-]+$/u.test(text) || containsAccessKey(text)) return []
  const prefix = text.toLowerCase()
  const result = []
  for (const [host, count] of instance.frequentSites) {
    const name = host.replace(/^www\./, '')
    const match = name.startsWith(prefix) ? name : host.startsWith(prefix) ? host : ''
    if (!match && !(host.includes('xn--') && domainToUnicode(name).startsWith(prefix))) continue
    if (frequentHost('https://' + host) !== host) continue
    // Display the canonical host. Never silently extend a complete address,
    // an internationalized label, or a site seen only once.
    const complete =
      count > 1 && prefix.length > 1 && !prefix.includes('.') && !host.includes('xn--') && match
    result.push({ host, completion: complete ? text + match.slice(prefix.length) : '' })
    if (result.length === 4) break
  }
  return result
}
