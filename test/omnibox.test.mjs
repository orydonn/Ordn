import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addressURL, shortcut } from '../src/omnibox.mjs'
import { site, agentURL } from '../src/state.mjs'

test('normalizes web addresses, paths, ports and international domains', () => {
  for (const [input, expected] of [
    ['  HTTP://EXAMPLE.ORG:80  ', 'http://example.org/'],
    ['https://Example.org:443/a/../b c?q=1#x', 'https://example.org/b%20c?q=1#x'],
    ['example.org', 'https://example.org/'],
    ['example.org:8443/path?q=a@b#c', 'https://example.org:8443/path?q=a@b#c'],
    ['пример.рф:8080/путь', 'https://xn--e1afmkfd.xn--p1ai:8080/%D0%BF%D1%83%D1%82%D1%8C'],
    ['пример.рф?x=1', 'https://xn--e1afmkfd.xn--p1ai/?x=1'],
    ['192.0.2.1:9443', 'https://192.0.2.1:9443/'],
  ]) assert.equal(addressURL(input), expected)
})

test('defaults only loopback development addresses to HTTP and respects explicit HTTPS', () => {
  for (const [input, expected] of [
    ['LOCALHOST:5173/app', 'http://localhost:5173/app'],
    ['localhost:443', 'http://localhost:443/'],
    ['localhost', 'http://localhost/'],
    ['127.0.0.1:8080?dev', 'http://127.0.0.1:8080/?dev'],
    ['127.1:9000/', 'http://127.0.0.1:9000/'],
    ['127.42.0.3:80/x', 'http://127.42.0.3/x'],
    ['[::1]:3000', 'http://[::1]:3000/'],
    ['https://localhost:8080', 'https://localhost:8080/'],
    ['127.example.org:8080', 'https://127.example.org:8080/'],
    ['localhost.example.org', 'https://localhost.example.org/'],
  ]) assert.equal(addressURL(input), expected)
})

test('ordinary text becomes a single Google query, preserving special characters', () => {
  for (const text of ['кофе', 'погода в Москве', 'node.js tutorial', 'C++ & C#? q=20% + 1/2', '2+2']) {
    const url = new URL(addressURL('  ' + text + '  '))
    assert.equal(url.origin + url.pathname, 'https://www.google.com/search')
    assert.deepEqual([...url.searchParams], [['q', text]])
    assert.equal(url.hash, '')
  }
})

test('rejects invalid input and unsafe or malformed addresses without a search fallback', () => {
  for (const input of [
    null, undefined, {}, ['example.org'], 123, '', '  ', 'x'.repeat(4097), '\ud800',
    'file:///tmp/file', 'javascript:alert(1)', 'JaVaScRiPt:document.cookie',
    'data:text/plain,hello world', 'chrome://settings', 'about:blank', 'mailto:a@example.org',
    'ftp://example.org', 'custom+scheme:123', 'java\nscript:alert(1)', 'https://a\tb.example',
    'user@example.org', 'user:pass@example.org:8080', 'http://user@example.org',
    'https://:pass@example.org', 'https://user:pass@example.org', 'https://@example.org',
    '//example.org', 'http:', 'http:/example.org', 'https//example.org', 'https:///example.org', 'https://',
    'https://bad host/', 'https://a\\b.org/', 'https://[::1', 'x..org', '-x.org',
    'example.org:', 'example.org:bad', 'localhost:65536', '127.0.0.999:80', 'пример.рф:bad',
    '127.0.0.1: 8080', 'пример.рф: 8443', 'localhost :3000', 'example.org%2e.invalid',
  ]) assert.throws(() => addressURL(input))
})

test('a human can type a web address that agents can never be granted', () => {
  // String parsing only. No browser, DNS or network access.
  for (const input of ['https://sub.work-zilla.invalid/', 'workzilla.invalid:8080/path']) {
    const url = addressURL(input)
    assert.equal(url, input.startsWith('https:') ? input : 'https://' + input)
    assert.throws(() => agentURL(url))
    assert.throws(() => site(new URL(url).hostname))
  }
})

test('rejects pasted instance and API keys in text, URLs and encoded inputs without echoing them', () => {
  for (const token of [
    'ab1_' + 'X-_0'.repeat(10) + 'abc',
    'sk-' + 'test'.repeat(4),
    'sk-proj-' + 'a'.repeat(48),
    'ghp_' + 'b'.repeat(36),
  ]) {
    for (const input of [
      token,
      'check ' + token,
      'example.org/?q=' + token,
      'https://example.org/#' + token,
      '%' + token.charCodeAt(0).toString(16) + token.slice(1),
    ]) {
      assert.throws(
        () => addressURL(input),
        (error) => /ключ/.test(error.message) && !error.message.includes(token),
      )
    }
  }
})

const cmd = { type: 'keyDown', meta: true }
test('maps Command shortcuts by code and by English or Russian key', () => {
  for (const [code, key, ru, shift, action] of [
    ['KeyL', 'l', 'д', false, 'location'],
    ['KeyT', 't', 'е', false, 'new'],
    ['KeyW', 'w', 'ц', false, 'close'],
    ['KeyR', 'r', 'к', false, 'reload'],
    ['KeyF', 'f', 'а', false, 'find'],
    ['KeyA', 'A', 'Ф', true, 'chat'],
    ['KeyS', 'S', 'Ы', true, 'sidebar'],
    ['BracketLeft', '[', 'х', false, 'back'],
    ['BracketRight', ']', 'ъ', false, 'forward'],
    ['BracketLeft', '{', 'Х', true, 'previous'],
    ['BracketRight', '}', 'Ъ', true, 'next'],
  ]) {
    assert.equal(shortcut({ ...cmd, code, key: 'Unidentified', shift }), action)
    assert.equal(shortcut({ ...cmd, key, shift }), action)
    assert.equal(shortcut({ ...cmd, key: ru, shift }), action)
    assert.equal(shortcut({ ...cmd, code: 'Unidentified', key: ru, shift }), action)
  }
  for (let i = 1; i <= 9; i++) {
    assert.equal(shortcut({ ...cmd, code: 'Digit' + i }), 'tab:' + i)
    assert.equal(shortcut({ ...cmd, key: String(i) }), 'tab:' + i)
  }
})

test('Control+Tab cycles tabs in either direction', () => {
  const ctrl = { type: 'keyDown', control: true }
  assert.equal(shortcut({ ...ctrl, key: 'Tab' }), 'next')
  assert.equal(shortcut({ ...ctrl, code: 'Tab', shift: true }), 'previous')
})

test('leaves Cmd+S, unrelated keys, extra modifiers and non-keydown events alone', () => {
  for (const input of [
    undefined, null, {}, { key: 'l', meta: true }, { type: 'keyDown', key: 'w' },
    { ...cmd, key: 's' }, { ...cmd, code: 'KeyS', key: 'ы' }, { ...cmd, key: 'a' },
    { ...cmd, key: '0' }, { ...cmd, code: 'Digit2', shift: true }, { ...cmd, key: 'Tab' },
    { ...cmd, code: 'KeyW', shift: true }, { ...cmd, code: 'KeyT', alt: true },
    { ...cmd, code: 'KeyL', control: true }, { ...cmd, code: 'Tab', control: true },
    { ...cmd, key: 'w', type: 'keyUp' }, { ...cmd, key: 'l', isComposing: true },
    { ...cmd, key: 'constructor' }, { ...cmd, code: '__proto__' }, { ...cmd, key: {} },
  ]) assert.equal(shortcut(input), null)
})
