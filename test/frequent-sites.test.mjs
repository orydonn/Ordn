import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectSites, frequentHost, matchSites, replaceSites } from '../src/frequent-sites.mjs'

const collect = (...urls) => collectSites('fixture', async (_file, visit) => urls.forEach(visit))

test('import keeps host counts, never paths, titles, ports, credentials or local addresses', async () => {
  const rows = await collect(
    'https://news.invalid/page?private=1',
    'http://NEWS.invalid/other#private',
    'https://example.invalid:443/',
    'http://user:pass@news.invalid/',
    'file:///local',
    'http://localhost:3000/',
    'https://inside.local/',
    'https://127.0.0.1/',
    'https://news.invalid:993/',
    'https://[::1]/',
    'https://bad_label.invalid/',
    'https://ab1_' + 's'.repeat(43) + '.invalid/',
  )
  assert.deepEqual(rows, [
    ['news.invalid', 2],
    ['example.invalid', 1],
  ])
  assert.equal(frequentHost('http://work-zilla.invalid'), undefined)
  await assert.rejects(collect('about:blank'), /нет подходящих/)
})

test('completion ranks frequent sites, preserves www and leaves exact addresses and searches alone', async () => {
  const i = {
    kind: 'protected',
    frequentSites: await collect(
      'https://www.news.invalid',
      'https://www.news.invalid/other',
      'https://new.invalid',
      'https://пример.рф',
      'https://пример.рф/path',
    ),
  }
  assert.deepEqual(matchSites(i, 'Ne'), [
    { host: 'www.news.invalid', completion: 'News.invalid' },
    { host: 'new.invalid', completion: '' },
  ])
  assert.equal(matchSites(i, 'n')[0].completion, '')
  assert.equal(matchSites(i, 'news.in')[0].completion, '')
  assert.equal(matchSites(i, 'пр')[0].completion, '')
  for (const term of ['https://news', 'news today', 'new/', 'new@', 'new#', ''])
    assert.deepEqual(matchSites(i, term), [])
  for (const kind of ['agent', 'personal']) assert.deepEqual(matchSites({ ...i, kind }, 'ne'), [])
})

test('the per-profile list is bounded, replaced atomically and can be forgotten', async () => {
  const rows = await collect(...Array.from({ length: 1600 }, (_, n) => 'https://demo' + n + '.invalid/'))
  assert.equal(rows.length, 1500)
  const i = { kind: 'protected', id: 'private' }
  const store = { instance: () => i, save() {} }
  assert.throws(() => replaceSites(store, { ...i }, rows))
  assert.throws(() => replaceSites(store, { kind: 'agent' }, rows))
  assert.equal(replaceSites(store, i, rows), 1500)
  assert.equal(matchSites(i, 'demo').length, 4)
  assert.throws(() =>
    replaceSites(
      {
        ...store,
        save() {
          throw new Error('test')
        },
      },
      i,
      [],
    ),
  )
  assert.deepEqual(i.frequentSites, rows)
  assert.equal(replaceSites(store, i, []), 0)
  assert.equal(i.frequentSites, undefined)
})
