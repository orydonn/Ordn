import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { readSafariHistory } from '../src/safari-import.mjs'

const page = 'https://site.invalid/'
function history(...items) {
  return JSON.stringify({
    metadata: { browser_name: 'Safari', data_type: 'history' },
    history: items.map((item) => (typeof item === 'string' ? { url: item } : item)),
  })
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ordn-safari-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const file = (name, value) => {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, value)
    return path
  }
  function zip(entries, method = '-9') {
    for (const [name, value] of Object.entries(entries)) file(name, value)
    const path = join(root, 'export.zip')
    execFileSync('/usr/bin/zip', ['-q', method, path, ...Object.keys(entries)], {
      cwd: root,
      env: { LANG: 'en_US.UTF-8' },
    })
    return path
  }
  return { root, file, zip }
}

test('Safari history keeps duplicate web visits and skips redirects, credentials and unsupported entries', async (t) => {
  const { file } = fixture(t)
  const path = file(
    'History.json',
    '\ufeff' +
      history(
        { url: page, title: 'Private title' },
        { url: 'https://from.invalid/', destination_url: page },
        { url: page, source_url: 'https://from.invalid/' },
        'http://example.invalid/',
        'https://пример.рф/',
        'file:///local',
        'ftp://private.invalid/',
        'https://person:pass@example.invalid/',
        'https://[broken',
        'https:///bad.invalid',
        'https://bad.invalid\n',
        'https://private.work-zilla.invalid/',
        'https://%77orkzilla.invalid/',
        'https://other.invalid/path?query=WorkZilla',
        { url: 3 },
        null,
      ),
  )
  const seen = []
  assert.equal(await readSafariHistory(path, (value) => seen.push(value)), 4)
  assert.deepEqual(seen, [page, page, 'http://example.invalid/', 'https://пример.рф/'])
})

for (const method of ['-0', '-9']) {
  test('Safari ZIP reads only localized history profiles and folders with ' + method, async (t) => {
    const { zip } = fixture(t)
    const path = zip(
      {
        'History.json': history(...Array(100).fill(page)),
        'Личное/История — Работа 🐎.json': history('https://second.invalid/'),
        'Профили/History [Фото].json': history('https://third.invalid/'),
        '__MACOSX/._History.json': 'unreadable',
        'Extensions.json': 'unreadable',
        'Passwords.csv': 'unreadable',
        'PaymentCards.json': history('https://ignore.invalid/'),
        'History.json.bak': 'unreadable',
      },
      method,
    )
    const seen = []
    assert.equal(await readSafariHistory(path, (value) => seen.push(value)), 102)
    assert.equal(seen.filter((value) => value === page).length, 100)
    assert.deepEqual(seen.slice(-2), ['https://second.invalid/', 'https://third.invalid/'])
  })
}

test('Safari rejects malformed ZIP members, mismatched names and excess declared sizes', async (t) => {
  const { zip } = fixture(t)
  const path = zip({ 'History.json': history(page) })
  const original = readFileSync(path)
  const directory = original.indexOf(Buffer.from('PK\x01\x02'))
  assert.ok(directory > 0)
  for (const alter of [
    (buf) => buf.writeUInt32LE(0, directory + 16),
    (buf) => buf.writeUInt32LE(1, directory + 24),
    (buf) => buf.writeUInt32LE(0xffffffff, directory + 24),
    (buf) => buf.writeUInt32LE(0xffffffff, directory + 42),
    (buf) => buf.writeUInt16LE(1, directory + 8),
    (buf) => buf.write('X', 30),
  ]) {
    const bytes = Buffer.from(original)
    alter(bytes)
    writeFileSync(path, bytes)
    const values = []
    await assert.rejects(
      readSafariHistory(path, (url) => values.push(url)),
      /[иИ]стори/,
    )
    assert.equal(values.length, 0)
  }
})

test('Safari rejects invalid data, missing history, symlinks and oversized input without disclosing paths or values', async (t) => {
  const { root, file, zip } = fixture(t)
  const alias = join(root, 'alias.json')
  symlinkSync(file('real.json', history(page)), alias)
  const big = file('large.json', '')
  truncateSync(big, 129 * 1024 * 1024)
  for (const path of [
    alias,
    big,
    join(root, 'absent.json'),
    file('wrong.txt', history(page)),
    file('bad.json', '{"private-information":'),
    file('other.json', '{"metadata":{"data_type":"payment_cards"},"history":[]}'),
    file('not-archive.zip', 'private-information'),
    zip({ 'Passwords.csv': 'private-information', 'Extensions.json': history(page) }),
  ]) {
    await assert.rejects(
      readSafariHistory(path, () => assert.fail()),
      (error) => {
        assert.match(error.message, /[иИ]стори/)
        assert.ok(!error.message.includes(root))
        assert.doesNotMatch(error.message, /private-information|payment_cards|Passwords/)
        return true
      },
    )
  }
})
