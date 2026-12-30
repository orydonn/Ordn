import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { chromium } from 'playwright-core'
import { execute, tools } from '../src/actions.mjs'

const executablePath = [
  process.env.CHROMIUM_PATH,
  chromium.executablePath(),
  join(
    homedir(),
    'Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  ),
].find((path) => path && existsSync(path) && realpathSync(path).endsWith('/Google Chrome for Testing'))

const browserOptions = {
  skip: !executablePath && 'Set CHROMIUM_PATH to Chrome for Testing',
  timeout: 25000,
}

const management = ['navigate', 'go_back', 'go_forward', 'close_tab']
const argsFor = (name, tab) => (name === 'navigate' ? { tab, url: 'https://demo.invalid/next' } : { tab })

test('tool contract rejects unknown operations, unbounded payloads and private schemes', async () => {
  const scope = { allowURL: () => true, newPage: () => assert.fail('unexpected tab') }
  assert.deepEqual(
    tools.map((t) => t.name),
    ['list_tabs', 'open_tab', 'snapshot', 'click', 'fill', 'scroll', ...management, 'wait_for_text'],
  )
  for (const [tool, args] of [
    ['evaluate', {}],
    ['list_tabs', { unexpected: 1 }],
    ['snapshot', { tab: 1 }],
    ['fill', { ref: 'a'.repeat(12) + '-1', tab: 'x', value: 'a'.repeat(4001) }],
    ['click', { tab: 'x', ref: 'body' }],
    ['scroll', { tab: 'x', deltaY: 4001 }],
    ['navigate', { url: 'https://demo.invalid/' }],
    ['navigate', { tab: 'x', url: 'a'.repeat(4097) }],
    ['navigate', { tab: 'x', url: 'https://demo.invalid/', account: 'override' }],
    ['go_back', { tab: 'x', steps: 2 }],
    ['go_forward', { tab: 'x', entryId: 1 }],
    ['close_tab', { tab: 'x', owner: 'other' }],
    ['wait_for_text', { tab: 'x' }],
    ['wait_for_text', { tab: 'x', text: '   ' }],
    ['wait_for_text', { tab: 'x', text: 'a'.repeat(257) }],
    ['wait_for_text', { tab: 'x', text: 'x', timeoutMs: 0 }],
    ['wait_for_text', { tab: 'x', text: 'x', timeoutMs: 10001 }],
    ['wait_for_text', { tab: 'x', text: 'x', timeoutMs: 1.5 }],
  ])
    await assert.rejects(execute(tool, args, scope), /Invalid/)
  for (const url of [
    '////',
    'file:///test',
    'javascript:void 0',
    'data:,text',
    'https://x:y@demo.invalid/',
  ]) {
    await assert.rejects(execute('open_tab', { url }, scope), /URL not allowed/)
  }
  await assert.rejects(execute('list_tabs', {}, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('list_tabs enumerates twice for a batch and reads only permitted titles', async () => {
  const origin = 'https://demo.invalid'
  const accounts = [{ origin, name: 'Test' }]
  let enumerations = 0
  let reads = 0
  const entries = Array.from({ length: 64 }, (_, i) => ({
    id: String(i),
    account: 'Test',
    page: {
      isClosed: () => false,
      url: () => origin + '/' + i + '?private#fragment',
      title: async () => {
        reads++
        return 'x'.repeat(300)
      },
    },
  }))
  const excluded = ['https://denied.invalid/', 'file:///local', 'https://user@demo.invalid/', origin].map(
    (url) => ({
      id: url,
      page: { url: () => url, isClosed: () => url === origin, title: () => assert.fail('unexpected title') },
    }),
  )
  const { tabs, accounts: listed } = await execute(
    'list_tabs',
    {},
    {
      accounts,
      pages: () => {
        enumerations++
        return [...entries, ...excluded].map((entry) => ({ ...entry }))
      },
      allowURL: (url) => new URL(url).origin === origin,
      ownsPage: (page) => page === entries[0].page,
    },
  )
  assert.equal(enumerations, 2)
  assert.equal(reads, entries.length)
  assert.deepEqual(listed, accounts)
  assert.deepEqual(
    tabs,
    entries.map(({ id }) => ({
      id,
      account: 'Test',
      title: 'x'.repeat(256),
      url: origin + '/' + id,
      owned: id === '0',
    })),
  )
})

test('list_tabs rechecks fast tabs after the last title resolves', async () => {
  for (const change of ['url', 'access', 'close', 'replace', 'id', 'abort', 'owner']) {
    const controller = new AbortController()
    const slow = Promise.withResolvers()
    let url = 'https://demo.invalid/?initial'
    let allowed = true
    let closed = false
    let owned = true
    const page = { url: () => url, isClosed: () => closed, title: async () => 'private title' }
    const first = { id: 'one', page }
    const second = {
      id: 'two',
      page: { isClosed: () => false, url: () => 'https://demo.invalid/slow', title: () => slow.promise },
    }
    const pending = execute(
      'list_tabs',
      {},
      {
        pages: () => [first, second],
        allowURL: (raw) => allowed || raw.endsWith('/slow'),
        ownsPage: () => owned,
        signal: controller.signal,
      },
    )
    await new Promise((resolve) => setImmediate(resolve))
    if (change === 'url') url += '#changed'
    if (change === 'access') allowed = false
    if (change === 'close') closed = true
    if (change === 'replace') first.page = { ...page }
    if (change === 'id') first.id = 'different'
    if (change === 'abort') controller.abort()
    if (change === 'owner') owned = false
    slow.resolve('slow')
    if (change === 'owner') assert.equal((await pending).tabs[0].owned, false)
    else if (change === 'abort') await assert.rejects(pending, { name: 'AbortError' })
    else await assert.rejects(pending, change === 'url' ? /Tab changed/ : /Tab unavailable/)
  }
})

test('list_tabs rejects a changed URL even if restored before the other titles arrive', async () => {
  const slow = Promise.withResolvers()
  const initial = 'https://demo.invalid/'
  let url = initial
  const fast = { isClosed: () => false, url: () => url, title: async () => 'private title' }
  const other = { ...fast, url: () => initial, title: () => slow.promise }
  const pending = execute(
    'list_tabs',
    {},
    {
      pages: () => [
        { id: 'one', page: fast },
        { id: 'two', page: other },
      ],
      allowURL: () => true,
    },
  )
  const rejected = assert.rejects(pending, /Tab changed/)
  url += '?changed'
  await new Promise((resolve) => setImmediate(resolve))
  url = initial
  slow.resolve('slow')
  await rejected
})

test('tab management fails closed without current access and explicit ownership', async () => {
  const page = { isClosed: () => false, url: () => 'https://demo.invalid/' }
  const scope = { pages: () => [{ id: 'tab', page }], allowURL: () => true }
  for (const name of management) {
    const run = (extra) => execute(name, argsFor(name, 'tab'), { ...scope, ...extra })
    for (const ownsPage of [undefined, () => false, () => 1, async () => true])
      await assert.rejects(run({ ownsPage }), /not owned/)
    await assert.rejects(run({ ownsPage: () => true, allowURL: () => false }), /Tab unavailable/)
    await assert.rejects(run({ ownsPage: () => true, signal: AbortSignal.abort() }), { name: 'AbortError' })
  }
  for (const url of [
    'invalid',
    'javascript:void 0',
    'data:,text',
    'file:///test',
    'https://x:y@demo.invalid/',
    'http://demo.invalid/',
    'https://demo.invalid:1234/',
    'https://other.invalid/',
  ]) {
    await assert.rejects(
      execute('navigate', { tab: 'tab', url }, { ...scope, ownsPage: () => true }),
      /URL not allowed/,
    )
  }
})

test('cancellation and changed permissions during history inspection prevent traversal', async () => {
  for (const change of ['abort', 'owner', 'access', 'replace']) {
    const controller = new AbortController()
    const pending = Promise.withResolvers()
    const started = Promise.withResolvers()
    const url = 'https://demo.invalid/'
    const sent = []
    let owned = true
    let allowed = true
    let detached = 0
    const session = {
      send: async (method) => {
        sent.push(method)
        started.resolve()
        return pending.promise
      },
      detach: async () => {
        detached++
      },
    }
    const page = {
      isClosed: () => false,
      url: () => url,
      context: () => ({ newCDPSession: async () => session }),
      waitForEvent: async () => {},
    }
    let current = page
    const scope = {
      signal: controller.signal,
      pages: () => [{ id: 'tab', page: current }],
      ownsPage: () => owned,
      allowURL: () => allowed,
    }
    const result = execute('go_back', { tab: 'tab' }, scope)
    await started.promise
    if (change === 'abort') {
      controller.abort()
      await assert.rejects(result, { name: 'AbortError' })
    }
    if (change === 'owner') owned = false
    if (change === 'access') allowed = false
    if (change === 'replace') current = { ...page }
    pending.resolve({
      currentIndex: 1,
      entries: [
        { id: 1, url: url + 'old' },
        { id: 2, url },
      ],
    })
    if (change !== 'abort') await assert.rejects(result, /unavailable|not owned/)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(sent, ['Page.getNavigationHistory'])
    assert.equal(detached, 1)
  }
})

test('history checks the exact destination, then verifies the committed entry', async () => {
  const url = 'https://demo.invalid/'
  const current = { id: 8, url }
  const target = { id: 7, url: url + 'previous' }
  let destination = target
  let selected
  const session = {
    send: async (method, args) => {
      if (method === 'Page.getNavigationHistory') {
        if (selected) return { currentIndex: 0, entries: [{ ...target, id: 42 }] }
        return { currentIndex: 1, entries: [destination, current] }
      }
      if (method === 'Page.navigateToHistoryEntry') selected = args.entryId
    },
    detach: async () => {},
  }
  const page = {
    isClosed: () => false,
    url: () => (selected ? target.url : url),
    context: () => ({ newCDPSession: async () => session }),
    waitForEvent: async () => {},
    waitForLoadState: async () => {},
  }
  const scope = {
    pages: () => [{ id: 'tab', page }],
    ownsPage: () => true,
    allowURL: (raw) => !raw.includes('denied'),
  }
  const back = () => execute('go_back', { tab: 'tab' }, scope)
  for (const change of [
    { url: 'javascript:void 0' },
    { url: url + 'denied' },
    { userTypedURL: 'https://other.invalid/' },
    { transitionType: 'form_submit' },
    { transitionType: 'manual_subframe' },
  ]) {
    destination = { ...target, ...change }
    await assert.rejects(back(), /History entry unavailable/)
    assert.equal(selected, undefined)
  }
  destination = target
  await assert.rejects(back(), /Tab changed/)
  assert.equal(selected, target.id)
})

test('tab management suppresses results after revocation, redirection or browser errors', async () => {
  const controller = new AbortController()
  let owned = true
  let url = 'https://demo.invalid/'
  const page = {
    isClosed: () => false,
    url: () => url,
    goto: async () => {},
    title: async () => {
      owned = false
      return 'private title'
    },
  }
  const scope = {
    pages: () => [{ id: 'tab', page }],
    allowURL: () => true,
    ownsPage: () => owned,
    signal: controller.signal,
  }
  const run = () => execute('navigate', argsFor('navigate', 'tab'), scope)
  await assert.rejects(run(), /not owned/)
  owned = true
  page.goto = async () => {
    url = 'https://other.invalid/?private'
  }
  await assert.rejects(run(), /Tab unavailable/)
  url = 'https://demo.invalid/'
  page.goto = async () => {
    throw new Error('test secret')
  }
  await assert.rejects(run(), /^Error: Browser action failed\. Check the tab and take a new snapshot\.$/)
  let navigationSignal
  page.goto = async (_url, { signal }) => {
    navigationSignal = signal
    controller.abort()
  }
  await assert.rejects(run(), { name: 'AbortError' })
  assert.ok(navigationSignal.aborted)
})

test('revocation interrupts opening, cleans up and does not leak browser errors', async () => {
  const controller = new AbortController()
  let closed = 0
  const entry = {
    id: 'tab',
    page: {
      isClosed: () => false,
      url: () => 'https://private.invalid',
      goto: async () => {},
      close: async () => {
        closed++
      },
    },
  }
  const scope = {
    pages: () => [entry],
    newPage: async () => entry,
    allowURL: (url) => new URL(url).hostname === 'demo.invalid',
    signal: controller.signal,
  }
  const open = () => execute('open_tab', { url: 'https://demo.invalid/' }, scope)
  scope.ownsPage = () => false
  await assert.rejects(open(), /not owned/)
  assert.equal(closed, 0)
  delete scope.ownsPage
  await assert.rejects(open(), /Tab unavailable/)
  entry.page.goto = async () => {
    throw new Error('test secret')
  }
  await assert.rejects(open(), /^Error: Browser action failed\. Check the tab and take a new snapshot\.$/)
  scope.newPage = async () => {
    controller.abort()
    return entry
  }
  await assert.rejects(open(), { name: 'AbortError' })
  assert.equal(closed, 3)
})

test('snapshot skips offscreen visibility work and preserves text, label and control limits', async () => {
  const url = 'https://demo.invalid/'
  const box = { width: 10, height: 1, left: 0, right: 10, top: 0, bottom: 1 }
  const outside = { ...box, top: 200, bottom: 201 }
  const offscreen = {
    isConnected: true,
    getBoundingClientRect: () => outside,
    closest: () => assert.fail('offscreen ancestor lookup'),
    checkVisibility: () => assert.fail('offscreen visibility check'),
    matches: () => true,
  }
  const parent = { ...offscreen, closest: () => null, checkVisibility: () => true }
  const hidden = ['textarea', 'select', '[contenteditable]', '[aria-hidden="true"]'].map((selector) => ({
    box,
    parentElement: { ...parent, closest: (query) => query.includes(selector) },
    get data() {
      assert.fail('read private text')
    },
  }))
  const buttons = Array.from({ length: 101 }, (_, i) => ({
    ...parent,
    getBoundingClientRect: () => ({ ...box, top: i, bottom: i + 1 }),
    matches: (selector) => selector.includes('button'),
    contains: (other) => other === buttons[i],
    querySelector: () => null,
    getAttribute: () => null,
    nodes: [{ box, parentElement: parent, data: 'b'.repeat(160) }],
  }))
  const body = {
    nodes: [
      ...Array(2000).fill({ box: outside, parentElement: offscreen, data: 'outside' }),
      ...hidden,
      { box, parentElement: { ...parent, checkVisibility: () => false }, data: 'invisible' },
      // The parent is outside, but the overflowing text itself is visible.
      { box, parentElement: parent, data: 'Visible' },
      { box, parentElement: parent, data: 'x'.repeat(6001) },
    ],
  }
  let ranges = 0
  const document = {
    body,
    querySelectorAll: () => [...Array(2000).fill(offscreen), ...buttons],
    elementFromPoint: (_, y) => buttons[Math.floor(y)],
    createTreeWalker: ({ nodes }) => {
      let i = 0
      return { nextNode: () => nodes[i++] }
    },
    createRange: () => {
      ranges++
      let selected
      return {
        selectNodeContents: (node) => (selected = node),
        getBoundingClientRect: () => selected.box,
      }
    },
  }
  const session = {
    send: async (method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
      assert.equal(method, 'Runtime.callFunctionOn')
      const action = runInNewContext('(' + params.functionDeclaration + ')', {
        location: { href: url },
        document,
        NodeFilter: { SHOW_TEXT: 4 },
        innerWidth: 200,
        innerHeight: 200,
        scrollY: 0,
      })
      const value = action(...params.arguments.map((arg) => arg.value))
      return { result: { value: structuredClone(value) } }
    },
    detach: async () => {},
  }
  const page = {
    isClosed: () => false,
    url: () => url,
    title: async () => 'Demo',
    context: () => ({ newCDPSession: async () => session }),
    on: () => {},
  }
  const scope = { pages: () => [{ id: 'tab', page }], allowURL: (raw) => raw === url }
  const snap = await execute('snapshot', { tab: 'tab' }, scope)
  assert.equal(snap.text, 'Visible ' + 'x'.repeat(5992))
  assert.equal(snap.controls.length, 100)
  assert.equal(snap.controls[0].name, 'b'.repeat(150))
  assert.equal(ranges, 1)
  assert.equal((await execute('wait_for_text', { tab: 'tab', text: 'Visible' }, scope)).found, true)
  page.title = async () => {
    page.url = () => url + '#changed'
    return 'private title'
  }
  await assert.rejects(execute('snapshot', { tab: 'tab' }, { ...scope, allowURL: () => true }), /Tab changed/)
})

const pageHTML = `<!doctype html><title>Test</title><h1>Booking</h1>
<input type="password" value="sensitive-A" aria-label="pass">
<input type="hidden" value="sensitive-B">
<input type="file" aria-label="upload">
<input aria-label="secret area" value="sensitive-C" autocomplete="one-time-code">
<input type="text" style="opacity:0" aria-label="invisible" value="sensitive-D">
<p hidden>sensitive-E</p><p contenteditable>sensitive-F</p>
<textarea>sensitive-G</textarea>
<iframe srcdoc="<p>sensitive-H</p><button>other frame</button>"></iframe>
<p><label>City <input id="city" value="sensitive-I"></label>
<button id="search" onclick="this.textContent='Done'">Search</button>
<a href="https://blocked.invalid/">Blocked</a>
<a href="https://demo.invalid/other?q=sensitive-J">Next</a></p>
<div style="height:600px"></div><p>Bottom</p><script>
document.querySelector('#city').addEventListener('input', () => document.title = 'Updated')
</script>`

async function testContext(t) {
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    chromiumSandbox: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'],
  })
  t.after(() => browser.close())
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false })
  await context.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: pageHTML }))
  return context
}

test('instance-bound actions in a disposable browser with synthetic documents', browserOptions, async (t) => {
  const context = await testContext(t)
  const entries = []
  let chosen,
    seq = 0
  const scope = {
    pages: () => entries.filter((t) => !t.page.isClosed()),
    newPage: async (url) => {
      chosen = url
      const entry = { id: String(++seq), page: await context.newPage() }
      entries.push(entry)
      return entry
    },
    allowURL: (url) => new URL(url).origin === 'https://demo.invalid',
    signal: new AbortController().signal,
  }
  const run = (tool, args) => execute(tool, args, scope)
  const { tab, url } = await run('open_tab', { url: 'https://DEMO.INVALID/?sensitive-K#token' })
  assert.equal(chosen, 'https://demo.invalid/?sensitive-K#token')
  assert.equal(url, 'https://demo.invalid/')
  await assert.rejects(run('open_tab', { url: 'https://blocked.invalid' }), /URL not allowed/)
  assert.equal(entries.length, 1)
  const page = entries[0].page
  const other = await scope.newPage()
  await other.page.goto('https://blocked.invalid')
  assert.deepEqual((await run('list_tabs', {})).tabs, [{ id: tab, title: 'Test', url }])
  await assert.rejects(run('snapshot', { tab: other.id }), /Tab unavailable/)
  await assert.rejects(run('snapshot', { tab: 'not-mine' }), /Tab unavailable/)
  const read = () => run('snapshot', { tab })
  const ref = (snap, name) => snap.controls.find((c) => c.name === name).ref
  const initial = await read()
  assert.match(initial.text, /Booking/)
  assert.doesNotMatch(JSON.stringify(initial), /sensitive-|other frame|invisible|upload|secret area|"pass"/)
  assert.equal(
    initial.controls.some((c) => c.name === 'Blocked'),
    false,
  )
  const stale = ref(initial, 'Search')
  await read()
  await assert.rejects(run('click', { tab, ref: stale }), /stale/)
  const current = await read()
  await run('fill', { tab, ref: ref(current, 'City'), value: 'Berlin' })
  assert.equal(await page.inputValue('#city'), 'Berlin')
  assert.equal(await page.title(), 'Updated')
  await assert.rejects(run('click', { tab, ref: ref(current, 'Search') }), /stale/)

  const before = await read()
  await page.locator('#city').evaluate((input) => {
    input.type = 'password'
  })
  await assert.rejects(run('fill', { tab, ref: ref(before, 'City'), value: 'reject' }), /stale/)
  assert.equal(await page.inputValue('#city'), 'Berlin')
  const old = await read()
  await page.locator('#search').evaluate((button) => {
    button.outerHTML = button.outerHTML
  })
  await assert.rejects(run('click', { tab, ref: ref(old, 'Search') }), /stale/)
  const withLink = await read()
  await page.getByText('Next').evaluate((link) => {
    link.href = 'https://blocked.invalid'
  })
  await assert.rejects(run('click', { tab, ref: ref(withLink, 'Next') }), /stale/)
  assert.equal(new URL(page.url()).origin, 'https://demo.invalid')
  await run('click', { tab, ref: ref(await read(), 'Search') })
  assert.equal(await page.innerText('#search'), 'Done')
  const last = await read()
  await page.reload()
  await assert.rejects(run('click', { tab, ref: ref(last, 'Done') }), /stale/)
  const moved = await run('scroll', { tab, deltaY: 500 })
  assert.ok(moved.scrollY > 0)
  assert.match((await read()).text, /Bottom/)
  await page.goto('https://blocked.invalid/')
  await assert.rejects(read(), /Tab unavailable/)
})

async function tabsForAgents(t) {
  const context = await testContext(t)
  const entries = []
  const owners = new WeakMap()
  function agent(owner) {
    return {
      pages: () => entries.filter(({ page }) => !page.isClosed()),
      allowURL: (url) => ['https://demo.invalid', 'https://other.invalid'].includes(new URL(url).origin),
      ownsPage: (page) => owners.get(page) === owner,
      newPage: async () => {
        const page = await context.newPage()
        const entry = { id: String(entries.length + 1), page }
        entries.push(entry)
        if (owner) owners.set(page, owner)
        return entry
      },
    }
  }
  const first = agent('first')
  const second = agent('second')
  const user = await agent(null).newPage()
  await user.page.goto('https://demo.invalid/user')
  return { first, second, user, entries }
}

test('one approval covers one control without exposing values or paths', browserOptions, async (t) => {
  const { first: scope, user } = await tabsForAgents(t)
  const { page, id: tab } = user
  const origin = 'https://demo.invalid'
  await page.goto(origin + '/personal?private#hidden')
  const ref = async (name) =>
    (await execute('snapshot', { tab }, scope)).controls.find((c) => c.name === name).ref
  const requests = []
  let answer
  scope.approveAction = async (info, signal) => {
    assert.ok(!signal.aborted)
    requests.push(info)
    return answer
  }
  const fill = { tab, ref: await ref('City'), value: 'Berlin' }
  await assert.rejects(execute('fill', fill, scope), /not approved/)
  assert.equal(await page.inputValue('#city'), 'sensitive-I')
  answer = true
  await assert.rejects(execute('fill', fill, scope), /stale/)
  await execute('fill', { ...fill, ref: await ref('City') }, scope)
  assert.equal(await page.inputValue('#city'), 'Berlin')
  assert.deepEqual(requests, Array(2).fill({ name: 'fill', origin, label: 'City' }))
  const label = 'Next\u202e\n\t' + 'x'.repeat(90)
  await page.locator('#search').evaluate((el, name) => el.setAttribute('aria-label', name), label)
  const click = { tab, ref: await ref(label) }
  await execute('click', click, scope)
  await assert.rejects(execute('click', click, scope), /stale/)
  assert.equal(await page.innerText('#search'), 'Done')
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[2], { name: 'click', origin, label: 'Next ' + 'x'.repeat(59) })
  const linkLabel = origin + '/private?hidden'
  await page.locator('#search').evaluate((el, name) => el.setAttribute('aria-label', name), linkLabel)
  answer = 1
  await assert.rejects(execute('click', { tab, ref: await ref(linkLabel) }, scope), /not approved/)
  assert.deepEqual(requests[3], { name: 'click', origin, label: '' })
})

test('approval never outlives the grant, snapshot, control or document', browserOptions, async (t) => {
  const { first, user } = await tabsForAgents(t)
  const { page, id: tab } = user
  for (const change of ['deny', 'abort', 'revoke', 'replay', 'snapshot', 'history', 'replacement']) {
    const approval = Promise.withResolvers()
    const opened = Promise.withResolvers()
    const controller = new AbortController()
    const scope = {
      ...first,
      signal: controller.signal,
      approveAction: (_info, signal) => {
        opened.resolve(signal)
        return approval.promise
      },
    }
    const snap = await execute('snapshot', { tab }, scope)
    const args = { tab, ref: snap.controls.find((c) => c.name === 'Search').ref }
    const pending = execute('click', args, scope)
    const signal = await opened.promise
    if (change === 'abort') {
      controller.abort()
      await assert.rejects(pending, { name: 'AbortError' })
      assert.ok(signal.aborted)
    }
    if (change === 'revoke') scope.allowURL = () => false
    if (change === 'replay') await assert.rejects(execute('click', args, scope), /stale/)
    if (change === 'snapshot') await execute('snapshot', { tab }, scope)
    if (change === 'history') {
      await page.goto(page.url() + '#changed')
      await page.goBack()
    }
    if (change === 'replacement') {
      await page.locator('#search').evaluate((button) => {
        button.outerHTML = button.outerHTML
      })
    }
    approval.resolve(change !== 'deny' && change !== 'replay')
    if (change !== 'abort') await assert.rejects(pending, /stale|not approved|unavailable/)
    assert.equal(await page.innerText('#search'), 'Search')
  }
})

test('only the creator can navigate, traverse history or close a tab', browserOptions, async (t) => {
  const { first, second, user, entries } = await tabsForAgents(t)
  const { tab } = await execute('open_tab', { url: 'https://demo.invalid/start?q=hidden#part' }, first)
  const page = entries.find((entry) => entry.id === tab).page
  const run = (name, args = {}) => execute(name, { tab, ...args }, first)
  const readRef = async () => (await run('snapshot')).controls.find((c) => c.name === 'Search').ref

  const ref = await readRef()
  for (const entry of [user, { id: tab, page }]) {
    const before = entry.page.url()
    for (const name of management) {
      await assert.rejects(execute(name, argsFor(name, entry.id), second), /not owned/)
      assert.equal(entry.page.isClosed(), false)
      assert.equal(entry.page.url(), before)
    }
  }
  await run('click', { ref })
  assert.equal(await page.innerText('#search'), 'Done')
  await assert.rejects(run('go_back'), /History entry unavailable/)
  await assert.rejects(run('go_forward'), /History entry unavailable/)
  assert.equal(page.url(), 'https://demo.invalid/start?q=hidden#part')

  assert.deepEqual(await run('navigate', { url: 'https://DEMO.INVALID/next?hidden=1' }), {
    tab,
    title: 'Test',
    url: 'https://demo.invalid/next',
  })
  assert.equal((await run('go_back')).url, 'https://demo.invalid/start')
  assert.equal(page.url(), 'https://demo.invalid/start?q=hidden#part')
  assert.equal((await run('go_forward')).url, 'https://demo.invalid/next')

  // Same-document traversal keeps the original DOM and isolated world alive.
  const stale = await readRef()
  await run('navigate', { url: 'https://demo.invalid/next?hidden=1#anchor' })
  await run('go_back')
  assert.equal(page.url(), 'https://demo.invalid/next?hidden=1')
  await assert.rejects(run('click', { ref: stale }), /stale/)
  const afterBack = await readRef()
  await run('go_forward')
  assert.equal(page.url(), 'https://demo.invalid/next?hidden=1#anchor')
  await run('go_back')
  await assert.rejects(run('click', { ref: afterBack }), /stale/)
  const external = await readRef()
  await page.goto(page.url() + '#outside')
  await page.goBack()
  assert.equal(page.url(), 'https://demo.invalid/next?hidden=1')
  await assert.rejects(run('click', { ref: external }), /stale/)

  // Even an independently allowed origin is not a valid traversal target.
  await page.goto('https://other.invalid/elsewhere')
  await assert.rejects(run('go_back'), /History entry unavailable/)
  assert.equal(page.url(), 'https://other.invalid/elsewhere')
  await page.goBack()
  await assert.rejects(run('go_forward'), /History entry unavailable/)
  assert.equal(page.url(), 'https://demo.invalid/next?hidden=1')
  assert.deepEqual(await run('close_tab'), { tab, ok: true })
  assert.ok(page.isClosed())
  assert.equal(user.page.isClosed(), false)
  await assert.rejects(run('snapshot'), /Tab unavailable/)
})

test('wait_for_text stops even when the document does not respond', { timeout: 2000 }, async () => {
  let started = Promise.withResolvers()
  const blocked = Promise.withResolvers()
  const controller = new AbortController()
  let detached = 0
  const session = {
    send: async (method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
      started.resolve(method)
      return blocked.promise
    },
    detach: async () => {
      detached++
    },
  }
  const page = {
    url: () => 'https://demo.invalid/',
    isClosed: () => false,
    context: () => ({ newCDPSession: async () => session }),
  }
  const scope = {
    signal: controller.signal,
    pages: () => [{ id: 'tab', page }],
    allowURL: () => true,
  }
  const wait = (timeoutMs) => execute('wait_for_text', { tab: 'tab', text: 'Ready', timeoutMs }, scope)
  await assert.rejects(wait(50), /Action timed out/)
  assert.equal(await started.promise, 'Runtime.callFunctionOn')
  assert.equal(detached, 1)
  started = Promise.withResolvers()
  const pending = wait(10000)
  assert.equal(await started.promise, 'Runtime.callFunctionOn')
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(detached, 2)
  blocked.resolve({ result: { value: { found: false } } })
})

test('wait_for_text reads visible snapshot text on permitted tabs', browserOptions, async (t) => {
  const { first, user } = await tabsForAgents(t)
  const tab = user.id
  const wait = (text, timeoutMs = 180) => execute('wait_for_text', { tab, text, timeoutMs }, first)
  const ref = (await execute('snapshot', { tab }, first)).controls.find((c) => c.name === 'Search').ref
  const pending = execute('wait_for_text', { tab, text: 'Ready [1]' }, first)
  await user.page.locator('h1').evaluate((h) => {
    setTimeout(() => {
      h.textContent = 'Now Ready [1]'
    }, 150)
  })
  assert.deepEqual(await pending, { tab, url: 'https://demo.invalid/user', found: true })
  await assert.rejects(execute('click', { tab, ref }, first), /stale/)
  for (const text of ['sensitive-', 'other frame', 'Bottom', 'ready', '.*']) {
    await assert.rejects(wait(text), /^Error: Action timed out$/)
  }
  const snap = await execute('snapshot', { tab }, first)
  await execute('click', { tab, ref: snap.controls.find((c) => c.name === 'Search').ref }, first)
  assert.equal(await user.page.innerText('#search'), 'Done')
  const revoked = wait('never', 3000)
  first.allowURL = () => false
  await assert.rejects(revoked, /Tab unavailable/)
  await assert.rejects(wait('Ready'), /Tab unavailable/)
})
