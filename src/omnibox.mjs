import { ensure, webURL } from './state.mjs'

const unavailable = 'Этот адрес недоступен'
const secret = /(?:ab1_|(?<![a-z0-9])(?:sk[-_]|gh[pousr]_|github_pat_|AIza|xox[baprs]-))[\w-]{16,}/i

export function containsAccessKey(text) {
  const decoded = text.replace(/%([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  return secret.test(decoded)
}

export function addressURL(input) {
  ensure(typeof input === 'string' && input.length <= 4096 && input.isWellFormed(), unavailable)
  const text = input.trim()
  ensure(text && !/[\x00-\x1f\x7f\\]/.test(text), unavailable)

  // Check pasted keys even inside a query or a percent-encoded URL.
  ensure(!containsAccessKey(text), 'Не вводите ключ доступа в адресную строку')

  const scheme = /^https?:\/\//i.exec(text)
  const authority = text.slice(scheme?.[0].length ?? 0).split(/[/?#]/, 1)[0]
  ensure(!authority.includes('@'), unavailable)
  // Classify the host separately so a malformed port cannot turn it into a query.
  const name = authority.split(':', 1)[0].trimEnd()
  const bare = !/\s/.test(name) && /[.。．｡]|%2e|^localhost$|^\[/i.test(name)
  if (!scheme && !bare) {
    ensure(!/^(?:[a-z][a-z\d+.-]*\s*:|https?\/|[/:])/i.test(text), unavailable)
    const search = webURL('https://www.google.com/search')
    search.searchParams.set('q', text)
    return search.href
  }

  // Never retry a rejected navigation as a search. URL accepts empty ports and
  // extra slashes, so reject those before normalization loses the distinction.
  ensure(authority && !/\s|:$/.test(authority), unavailable)
  const raw = scheme ? text : 'https://' + text
  ensure(URL.canParse(raw), unavailable)
  const url = webURL(raw)
  const host = url.hostname.replace(/\.$/, '')
  if (!host.startsWith('[')) {
    ensure(
      host.length <= 253 && host.split('.').every((s) => /^(?!-)[a-z\d-]{1,63}(?<!-)$/.test(s)),
      unavailable,
    )
  }
  // Reparse the original port, including an explicit :443 on a local server.
  if (!scheme && /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(host)) {
    return webURL('http://' + text).href
  }
  return url.href
}

// Physical codes are layout-independent. Fall back to the printed key on
// English and Russian keyboards when Electron supplies no usable code.
const bindings = new Map()
for (const [code, keys, normal, shifted] of [
  ['KeyL', 'lд', 'location'],
  ['KeyT', 'tе', 'new'],
  ['KeyW', 'wц', 'close'],
  ['KeyR', 'rк', 'reload'],
  ['KeyF', 'fа', 'find'],
  ['KeyA', 'aф', null, 'chat'],
  ['KeyS', 'sы', null, 'sidebar'],
  ['BracketLeft', '[{х', 'back', 'previous'],
  ['BracketRight', ']}ъ', 'forward', 'next'],
]) {
  for (const id of [code, ...keys]) bindings.set(id, [normal, shifted])
}

export function shortcut(input) {
  if (input?.type !== 'keyDown' || input.isComposing) return null
  const { code, key, meta = false, control = false, shift = false, alt = false } = input
  if (alt !== false || typeof shift !== 'boolean') return null
  const id = code && code !== 'Unidentified' ? code : typeof key === 'string' && key.toLowerCase()
  if (control === true && meta === false && (id === 'Tab' || id === 'tab')) {
    return shift ? 'previous' : 'next'
  }
  if (meta !== true || control !== false || typeof id !== 'string') return null
  const digit = /^(?:Digit)?([1-9])$/.exec(id)
  if (digit && !shift) return 'tab:' + digit[1]
  return bindings.get(id)?.[shift ? 1 : 0] ?? null
}
