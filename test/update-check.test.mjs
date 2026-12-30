import test from 'node:test'
import assert from 'node:assert/strict'
import { checkUpdates } from '../src/update-check.mjs'

const versions = { ordn: '0.1.9', electron: '45.8.2' }
test('release metadata compares numeric versions with no cookies or redirects', async () => {
  const requests = []
  const result = await checkUpdates(versions, async (url, opts) => {
    requests.push([url, opts])
    return Response.json(
      url.includes('npmjs') ? { name: 'electron', version: '44.42.1' } : { name: 'ordn', version: '0.1.10' },
    )
  })
  assert.deepEqual(
    result.map((item) => item.newer),
    [true, false],
  )
  assert.equal(requests.length, 2)
  for (const [url, opts] of requests) {
    assert.equal(new URL(url).protocol, 'https:')
    assert.equal(opts.credentials, 'omit')
    assert.equal(opts.redirect, 'error')
    assert.ok(opts.signal)
  }
})

test('malformed, oversized or unavailable version metadata never counts as up-to-date', async () => {
  for (const request of [
    () => {
      throw new Error('offline')
    },
    () => Response.json({ name: 'other', version: '1.0.0' }),
    () => Response.json({ name: 'ordn', version: '1.0.0-beta' }),
    () => Response.json({ name: 'ordn', version: '0.1.9', extra: 'A'.repeat(65536) }),
  ]) {
    const result = await checkUpdates(versions, request)
    assert.ok(result.every((item) => item.unavailable && item.newer === undefined))
  }
})
