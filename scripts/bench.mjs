import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import electron from 'electron'

const root = resolve(import.meta.dirname, '..')
const runs = Number(process.env.BENCH_RUNS ?? 3)
if (!Number.isInteger(runs) || runs < 1 || runs > 100) throw new Error('Invalid BENCH_RUNS')
const versions = process.argv[2] ? { before: resolve(process.argv[2]), after: root } : { current: root }
const cache = join(root, '.cache')
mkdirSync(cache, { recursive: true, mode: 0o700 })
const work = mkdtempSync(join(cache, 'bench-'))

// Install the exact same workload in each disposable copy's hidden smoke harness.
// The released application has no performance switches or fixtures.
function prepare(name, from) {
  const dest = join(work, name)
  for (const path of ['src', 'ui', 'package.json'])
    cpSync(join(from, path), join(dest, path), { recursive: true })
  cpSync(join(root, 'test/desktop-benchmark.mjs'), join(dest, 'test/desktop-smoke.mjs'))
  return join(dest, 'src/desktop.mjs')
}

async function measure(entry) {
  const home = mkdtempSync(join(work, 'home-'))
  const start = performance.now()
  const child = spawn(electron, [entry, '--smoke'], {
    env: { HOME: home, TMPDIR: '/tmp', PATH: process.env.PATH, LANG: process.env.LANG || 'en_US.UTF-8' },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 50000,
  })
  let ready, result
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (s) => {
    if (s === 'BENCH_READY') ready = performance.now() - start
    else if (s.startsWith('BENCH_RESULT ')) result = JSON.parse(s.slice(13))
    else console.error(s)
  })
  const code = await new Promise((ok, fail) => {
    child.once('error', fail)
    child.once('close', ok)
  })
  if (code !== 0 || !ready || !result) throw new Error('Benchmark failed, exit ' + code)
  return { startupMs: ready, ...result }
}
function median(rows) {
  return Object.fromEntries(
    Object.keys(rows[0]).map((key) => {
      const values = rows.map((r) => r[key]).sort((a, b) => a - b)
      const n = Math.floor(values.length / 2)
      return [key, +((values[n] + values[values.length - 1 - n]) / 2).toFixed(3)]
    }),
  )
}
try {
  const entries = Object.entries(versions).map(([name, from]) => [name, prepare(name, from)])
  const samples = Object.fromEntries(entries.map(([name]) => [name, []]))
  for (let round = 1; round <= runs; round++) {
    for (const [name, entry] of entries) {
      const row = await measure(entry)
      samples[name].push(row)
      console.error(round, name, median([row]))
    }
    entries.reverse()
  }
  const medians = Object.fromEntries(Object.entries(samples).map(([name, rows]) => [name, median(rows)]))
  console.log(JSON.stringify({ runs, medians, samples }, null, 2))
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 })
}
