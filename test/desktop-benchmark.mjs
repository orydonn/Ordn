import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { webContents } from 'electron'
import { once } from 'node:events'

async function elapsed(fn) {
  const start = performance.now()
  await fn()
  return performance.now() - start
}

// Runs in an invisible Electron window, so these are IPC + DOM timings, not frame times.
async function switchTabs(ids) {
  const samples = []
  for (let n = 0; n < 36; n++) {
    const id = ids[n % ids.length]
    const start = performance.now()
    await selectTab(id)
    await refresh()
    const active = document.querySelector('#tabs .selected')
    if (!active || state.selected !== id || !active.textContent.includes('Fixture'))
      throw new Error('Tab did not update')
    if (n >= ids.length) samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  const middle = samples.length / 2
  return {
    median: (samples[middle - 1] + samples[middle]) / 2,
    p95: samples[Math.ceil(samples.length * 0.95) - 1],
  }
}

export async function checkDesktop({ win, controller }) {
  const js = (s) => win.webContents.executeJavaScript(s, true)
  const windows = controller.windows
  if (windows.active.instance.kind === 'protected') await controller.start('personal')
  const s = windows.active
  const i = s.instance
  for (let n = 0; n < 100 && !(await js("!!document.querySelector('.instance.active')")); n++) await delay(4)
  assert.ok(await js("!!document.querySelector('.instance.active')"))
  console.log('BENCH_READY')
  const result = { initialGuests: webContents.getAllWebContents().length - 1 }
  const view = controller.view.bind(controller)
  let views = 0
  controller.view = (...args) => {
    views++
    return view(...args)
  }
  await delay(120)
  views = 0
  await delay(2200)
  result.idleViews = views
  const ids = [[...s.tabs.keys()][0]]
  await windows.focusTab(i, ids[0])
  await js('refresh()')
  const body =
    '<h1>Local page</h1><input aria-label="Name">' +
    '<p>Table of contents with links to additional sections</p>'.repeat(1500)
  result.firstPageMs = await elapsed(async () => {
    const ctx = windows.context(s)
    ctx.partition.protocol.handle(
      'https',
      ({ url }) =>
        new Response(
          '<!doctype html><meta charset="utf-8"><title>Fixture ' + new URL(url).pathname + '</title>' + body,
          {
            headers: { 'content-type': 'text/html' },
          },
        ),
    )
    windows.command({ op: 'navigate', value: 'https://demo.invalid/0' })
    await once(windows.selected.page, 'domcontentloaded', { signal: AbortSignal.timeout(8000) })
  })
  assert.equal(windows.selected.page.url(), 'https://demo.invalid/0')
  i.sites = ['https://demo.invalid']
  const token = controller.store.issue(i, 'bench')
  await controller.call(i, { op: 'control', enabled: true })
  const external = (name, args = {}) =>
    controller.external({ token, name, args }, new AbortController().signal)
  let tab
  for (let n = 1; n < 6; n++) {
    ;({ tab } = await external('open_tab', { url: 'https://demo.invalid/' + n }))
    ids.push([...s.tabs.keys()].at(-1))
  }
  await js('refresh()')
  const switches = () => js('(' + switchTabs.toString() + ')(' + JSON.stringify(ids) + ')')
  const normal = await switches()
  result.switchMs = normal.median
  result.switchP95Ms = normal.p95
  assert.equal((await external('list_tabs')).tabs.length, 6)
  result.listMs =
    (await elapsed(async () => {
      for (let n = 0; n < 100; n++) assert.equal((await external('list_tabs')).tabs.length, 6)
    })) / 100
  assert.match((await external('snapshot', { tab })).text, /Local page/)
  result.snapshotMs =
    (await elapsed(async () => {
      for (let n = 0; n < 12; n++) assert.match((await external('snapshot', { tab })).text, /Local page/)
    })) / 12
  const id = await controller.call(i, { op: 'thread' })
  i.threads.at(-1).messages = Array.from({ length: 500 }, (_, n) => ({
    role: n % 2 ? 'assistant' : 'user',
    content: n + ' ' + 'sample text '.repeat(165),
  }))
  await js('choose(' + JSON.stringify(id) + ')')
  assert.equal(await js("document.querySelectorAll('#chat .message').length"), 500)
  const long = await switches()
  result.longChatSwitchMs = long.median
  result.longChatSwitchP95Ms = long.p95
  const before = webContents.getAllWebContents().length
  result.tenBlanksMs = await elapsed(() => js('(async()=>{ for(let n=0;n<10;n++) await newTab() })()'))
  assert.equal(await js("document.querySelectorAll('#tabs .tab').length"), 16)
  result.extraGuests = webContents.getAllWebContents().length - before
  console.log('BENCH_RESULT ' + JSON.stringify(result))
}
