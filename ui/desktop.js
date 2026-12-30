'use strict'
const icons = {
  panel: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2z M9 4v16',
  plus: 'M5 12h14 M12 5v14',
  x: 'M6 6l12 12M6 18 18 6',
  pin: 'M14 3l7 7-3 1-4 4v4l-9-9h4l4-4z M9 15l-6 6',
  back: 'M20 12H4 M11 5l-7 7 7 7',
  forward: 'M4 12h16 M13 5l7 7-7 7',
  down: 'M6 9l6 6 6-6',
  up: 'M6 15l6-6 6 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  reload: 'M20 10a8.3 8.3 0 1 0-.8 6 M20 4v6h-6',
  handoff: 'M3 9V7a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v2M5 9H3v8q0 2 2 2h7 M9 12h12m-4-4 4 4-4 4',
  hand: 'M6.5 13V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-12 5L2 14a1.7 1.7 0 0 1 2.5-2z',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0z M16 16l5 5',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0z M3 12h18 M12 3c5 4 5 14 0 18-5-4-5-14 0-18z',
  lock: 'M6 10h12q1.5 0 1.5 1.5v8Q19.5 21 18 21H6q-1.5 0-1.5-1.5v-8Q4.5 10 6 10z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3',
  model: 'M12 3l9 5-9 5-9-5z M3 12l9 5 9-5 M3 16l9 5 9-5',
  compare: 'M4 4h6v16H4q-1 0-1-1V5q0-1 1-1 M14 4h6q1 0 1 1v14q0 1-1 1h-6z',
  list: 'm3 6 1.5 1.5L7 5m3 1h11M3 12l1.5 1.5L7 11m3 1h11M3 18l1.5 1.5L7 17m3 1h11',
  bubble: 'M7 18l-4 3V7q0-3 3-3h12q3 0 3 3v8q0 3-3 3z M8 9h8 M8 13h5',
  profiles:
    'M15 5h4q2 0 2 2v11q0 2-2 2H5q-2 0-2-2V7q0-2 2-2h4 M9 3h6v4H9z M14.3 12a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 1 1 4.6 0z M8 17.5q4-6 8 0',
  plug: 'M8 3v5 M16 3v5 M5 8h14 M6 8v3a6 6 0 0 0 12 0V8 M12 17v4',
  key: 'M21 8.5a5.5 5.5 0 0 1-7.5 5.1L11 16H8v3H5v2H3v-4l7.5-7A5.5 5.5 0 1 1 21 8.5z M16.5 7.5h.01',
  person: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0z M5 20v-1q0-5 7-5t7 5v1',
  robot: 'M6 7h12q2 0 2 2v9q0 2-2 2H6q-2 0-2-2V9q0-2 2-2z M12 3v4 M9 12v3 M15 12v3 M2 12v3 M22 12v3',
  stop: 'M6 6h12v12H6z',
  moon: 'M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1 1 M18 18l1 1 M5 19l1-1 M18 6l1-1',
  loading: 'M21 12a9 9 0 1 1-9-9',
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('class', 'icon ' + name)
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', icons[name])
  svg.append(path)
  return svg
}
function symbol(target, name) {
  const item = typeof target === 'string' ? $(target) : target
  if (item.firstElementChild?.classList.contains(name)) return
  item.replaceChildren(icon(name))
  if (item.title) item.setAttribute('aria-label', item.title)
}
for (const node of document.querySelectorAll('[data-icon]')) symbol(node, node.dataset.icon)
function theme(dark) {
  document.body.classList.toggle('dark', dark)
  symbol('#theme', dark ? 'sun' : 'moon')
}
theme(matchMedia('(prefers-color-scheme:dark)').matches)
$('#theme').onclick = () => theme(!document.body.classList.contains('dark'))

let state,
  current,
  thread,
  rendering,
  queued = false,
  toastTimer
const drafts = new Map(),
  selections = new Map()
const address = $('#address'),
  inputBox = $('textarea'),
  provider = $('#provider')
const tab = () => state?.tabs.find((t) => t.id === state.selected)
const browsing = () => $('#browse').getAttribute('aria-pressed') === 'true'

async function call(op, props = {}) {
  const res = await window.desktop.call({ op, instance: state?.id, thread, ...props })
  if (res.error) throw new Error(res.error)
  return res.value
}
function notice(text) {
  clearTimeout(toastTimer)
  $('#notice').hidden = false
  $('#notice').textContent = text
  $('#notice').title = text
  toastTimer = setTimeout(() => {
    $('#notice').hidden = true
  }, 4600)
}
function error(e) {
  if (modal.open) $('#failure').textContent = e.message
  else notice(e.message)
}
function saveDraft() {
  if (thread) drafts.set(thread, { text: inputBox.value, provider: provider.value, web: browsing() })
}
function resizeInput() {
  inputBox.rows = 2
  if (inputBox.scrollHeight > inputBox.clientHeight + 2)
    inputBox.rows = Math.min(7, Math.ceil(inputBox.scrollHeight / 23))
}
inputBox.oninput = resizeInput
function browse(enabled) {
  $('#browse').setAttribute('aria-pressed', String(enabled))
  $('#hint').textContent = enabled ? 'Текст доступных страниц может быть передан провайдеру.' : ''
}
async function choose(id) {
  selections.set(current.id, id)
  await call('focusTab', { id: 'chat' })
  await refresh()
  inputBox.focus()
}
async function newAgent() {
  await choose(await call('thread'))
}
$('#addThread').onclick = wrap(newAgent)

function setIfChanged(node, key, value) {
  if (node[key] !== value) node[key] = value
}

// Keep controls (and their focus and pending click handlers) attached across updates.
function keyedList(parent, create) {
  const rows = new Map()
  const order = []
  return (items) => {
    let changed = order.length !== items.length
    order.length = items.length
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      // External clients have no public id. Names can repeat.
      const id = item.id ?? i
      let row = rows.get(id)
      if (!row) {
        row = create(item)
        rows.set(id, row)
      }
      row.update(item)
      if (order[i] !== row) {
        order[i] = row
        changed = true
      }
    }
    if (changed) {
      if (rows.size > order.length) {
        const keep = new Set(order)
        for (const [id, row] of rows) {
          if (keep.has(row)) continue
          row.node.remove()
          rows.delete(id)
        }
      }
      let next = parent.firstElementChild
      for (const { node } of order) {
        if (node === next) next = next.nextElementSibling
        else parent.insertBefore(node, next)
      }
    }
    return { rows, changed }
  }
}

const updateInstances = keyedList($('#instances'), ({ id }) => {
  const button = btn('', () => call('start', { id }), 'selectInstance')
  const avatar = box('avatar')
  const name = el('b')
  const status = el('span')
  button.append(avatar, box('identity', name, box('status', el('i', '', 'dot'), status)))
  const node = box('instance', button)
  let stop
  return {
    node,
    update(i) {
      const active = id === current.id
      node.classList.toggle('active', active)
      node.classList.toggle('online', i.open)
      node.classList.toggle('working', i.busy)
      symbol(avatar, i.kind === 'protected' ? 'lock' : i.kind === 'personal' ? 'person' : 'robot')
      setIfChanged(button, 'title', i.name)
      setIfChanged(name, 'textContent', i.name)
      setIfChanged(status, 'textContent', i.status === 'У вас' ? 'Управляете вы' : i.status)
      if (i.open && !active) {
        if (stop) return
        stop = btn('', () => askStop(state.instances.find((item) => item.id === id)), 'halt')
        stop.title = 'Остановить инстанс'
        symbol(stop, 'stop')
        node.append(stop)
      } else if (stop) {
        stop.remove()
        stop = null
      }
    },
  }
})

const updateThreads = keyedList($('#threads'), ({ id }) => {
  const name = el('span')
  if (id == null) {
    const node = btn('', access, 'thread external')
    const status = el('small')
    node.append(icon('plug'), name, status)
    let time
    return {
      node,
      update(c) {
        setIfChanged(name, 'textContent', c.name)
        setIfChanged(status, 'textContent', c.busy ? 'Работает' : 'MCP')
        if (time === c.last && node.title) return
        time = c.last
        node.title = time ? 'Команда в ' + new Date(time).toLocaleTimeString('ru-RU') : 'Нет команд'
      },
    }
  }
  const node = btn('', () => choose(id), 'thread')
  node.append(icon('bubble'), name)
  return {
    node,
    update(t) {
      setIfChanged(name, 'textContent', t.name)
      node.classList.toggle('selected', thread === id && state.selected === 'chat')
      if (t.busy && !name.nextElementSibling) node.append(icon('loading'))
      if (!t.busy) name.nextElementSibling?.remove()
    },
  }
})

function renderSidebar() {
  const pinned = state.instances.find((i) => i.kind === 'protected')
  updateInstances(
    pinned && state.instances[0] !== pinned
      ? [pinned, ...state.instances.filter((i) => i !== pinned)]
      : state.instances,
  )
  updateThreads([...current.threads, ...current.external])
}

const updateTabs = keyedList($('#tabs'), ({ id }) => {
  const button = btn('', () => call('focusTab', { id }), 'pick')
  const label = el('span')
  button.append(label)
  const closeTab = () => call('closeTab', { id })
  const close = btn('', closeTab, 'remove')
  close.title = 'Закрыть вкладку'
  symbol(close, 'x')
  const node = box('tab', button, close)
  node.onauxclick = wrap((e) => e.button === 1 && closeTab())
  let glyph, title, account, agent
  return {
    node,
    update(t) {
      const next = t.loading ? 'loading' : t.login ? 'profiles' : 'globe'
      if (glyph !== next) {
        if (glyph) button.firstElementChild.replaceWith(icon(next))
        else button.prepend(icon(next))
        glyph = next
      }
      if (title === t.title && account === t.account && agent === t.agent) return
      title = t.title
      account = t.account
      agent = t.agent
      const text = account ? account + ' · ' + title : title
      setIfChanged(label, 'textContent', text)
      button.title = text + (agent ? '\n' + agent : '')
    },
  }
})

let selectedTabNode, tabScrollFrame
function renderTabs() {
  const { rows, changed } = updateTabs(state.tabs)
  const selected = rows.get(state.selected)?.node
  $('#pinned').classList.toggle('selected', !selected)
  if (selected === selectedTabNode && !changed) return
  if (selected !== selectedTabNode) {
    selectedTabNode?.classList.remove('selected')
    selected?.classList.add('selected')
    selectedTabNode = selected
  }
  if (selected && !tabScrollFrame) {
    tabScrollFrame = requestAnimationFrame(() => {
      tabScrollFrame = null
      selectedTabNode?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
  }
}
$('#tabs').onwheel = (event) => {
  if (event.deltaY) {
    event.preventDefault()
    $('#tabs').scrollLeft += event.deltaY
  }
}
const bar = {
  back: $('#back'),
  forward: $('#forward'),
  reload: $('#reload'),
  scheme: $('#scheme'),
  transport: $('#transport'),
  shortcut: $('#url kbd'),
  control: $('#control'),
  hand: $('#control i'),
  label: $('#control span'),
  find: $('#find'),
  conversation: $('#conversation'),
  start: $('#start'),
  failed: $('#failed'),
  error: $('#failed p'),
}
function showConnection(t) {
  const editing = document.activeElement === address
  const secure = !editing && t?.secure && address.value === t.url
  const http = t?.url?.startsWith('http:')
  const warning = http ? 'Не защищено' : t?.temporary ? 'Временная' : !state?.packaged ? 'Для тестов' : ''
  setIfChanged(bar.transport, 'textContent', warning)
  setIfChanged(bar.transport, 'hidden', !warning)
  setIfChanged(
    bar.transport,
    'title',
    http
      ? 'HTTP без шифрования. Не вводите здесь пароли.'
      : t?.temporary
        ? 'Вкладка без личных cookies и автозаполнения.'
        : 'Запуск из исходников. Используйте тестовые аккаунты.',
  )
  setIfChanged(bar.scheme, 'title', secure ? 'HTTPS · ' + t.host : '')
  symbol(bar.scheme, editing || !t?.url ? 'search' : secure ? 'lock' : 'globe')
}
function toolbar(t, switched) {
  const personal = current.kind === 'protected'
  document.body.classList.toggle('narrow', state.narrow)
  setIfChanged(bar.back, 'disabled', !t?.back)
  setIfChanged(bar.forward, 'disabled', !t?.forward)
  setIfChanged(bar.reload, 'disabled', !t || !!t.blank)
  setIfChanged(bar.reload, 'title', t?.loading ? 'Остановить загрузку' : 'Обновить (⌘R)')
  symbol(bar.reload, t?.loading ? 'x' : 'reload')
  if (switched || document.activeElement !== address) setIfChanged(address, 'value', t?.url || '')
  setIfChanged(address, 'placeholder', t ? 'Поиск или адрес сайта' : 'Поиск или адрес сайта в новой вкладке')
  showConnection(t)
  setIfChanged(bar.shortcut, 'hidden', !!t?.url)
  setIfChanged(bar.control, 'disabled', false)
  bar.control.classList.toggle('granted', current.enabled)
  symbol(bar.hand, personal ? 'lock' : current.enabled ? 'hand' : 'handoff')
  setIfChanged(
    bar.label,
    'textContent',
    personal ? 'Только я' : current.enabled ? 'Забрать управление' : 'Передать агенту',
  )
  setIfChanged($('#accounts'), 'hidden', personal)
  setIfChanged($('#access'), 'hidden', personal)
  setIfChanged($('#protection'), 'hidden', !personal)
  setIfChanged($('#siteImport'), 'hidden', !personal)
  setIfChanged(
    $('#siteImport'),
    'textContent',
    state.siteCount ? 'Сайты из Safari · ' + state.siteCount : 'Импорт из Safari',
  )
  setIfChanged(bar.find, 'hidden', !state.finding)
  setIfChanged(bar.conversation, 'hidden', !!t)
  setIfChanged(bar.start, 'hidden', !t?.blank)
  setIfChanged(bar.failed, 'hidden', !t?.error)
  if (t?.error) setIfChanged(bar.error, 'textContent', t.error)
  if (switched) {
    $('#search').value = ''
    $('#find input').value = ''
    $('#matches').textContent = ''
  }
}
function renderProviders(t, switchedThread) {
  const choices = state.providers
  let changed = provider.options.length !== choices.length
  while (provider.options.length > choices.length) provider.lastElementChild.remove()
  for (let i = 0; i < choices.length; i++) {
    const p = choices[i]
    const label = p.label + (p.available ? '' : ' · недоступен')
    let option = provider.options[i]
    if (!option) {
      option = el('option')
      provider.append(option)
    }
    if (option.value === p.id && option.disabled === !p.available && option.textContent === label) continue
    option.value = p.id
    option.disabled = !p.available
    option.textContent = label
    changed = true
  }
  const first = choices.find((p) => p.available)
  if (switchedThread || changed) {
    const id = drafts.get(thread)?.provider || t.provider
    const preferred = choices.find((p) => p.id === id && p.available)
    provider.value = preferred?.id || first?.id || ''
  }
  return !!first
}

const chatView = { rows: [] }
const progress = box('progress', icon('loading'), el('span'))
const problem = el('div', '', 'problem')
function updateMessages(t, from) {
  const rows = chatView.rows
  while (rows.length > t.messages.length) rows.pop()?.node.remove()
  // Keep the original indices even for an empty answer awaiting its first chunk.
  let pending
  for (let i = from; i < t.messages.length; i++) {
    const { role, content } = t.messages[i]
    const row = rows[i]
    if (!content || row?.role !== role) {
      row?.node.remove()
      rows[i] = null
      if (!content) continue
      const body = el('div', content)
      const node = box('message ' + role, body)
      if (role === 'assistant') node.prepend(el('b', t.name))
      pending ??= document.createDocumentFragment()
      pending.append(node)
      rows[i] = { node, role, content, text: body.firstChild }
      continue
    }
    if (pending) {
      chat.insertBefore(pending, row.node)
      pending = null
    }
    if (role === 'assistant' && t.name !== chatView.name) row.node.firstElementChild.textContent = t.name
    if (row.content !== content) {
      if (content.startsWith(row.content)) row.text.appendData(content.slice(row.content.length))
      else row.text.data = content
      row.content = content
    }
  }
  if (pending)
    chat.insertBefore(pending, progress.parentNode ? progress : problem.parentNode ? problem : null)
}

function renderChat(switchedThread) {
  const t = state.thread
  const busy = !!current.threads.find((i) => i.id === thread)?.busy
  const available = renderProviders(t, switchedThread)
  const canBrowse = current.enabled && !!(state.sites.length || state.accountIds.length)
  const personal = current.kind === 'protected'
  setIfChanged($('#browse'), 'hidden', personal)
  setIfChanged($('.suggestions'), 'hidden', personal)
  if (switchedThread) {
    const draft = drafts.get(thread)
    inputBox.value = draft?.text || ''
    resizeInput()
    browse(canBrowse && !!draft?.web)
  } else if (!canBrowse && browsing()) browse(false)
  const submit = $('#submit')
  setIfChanged($('#browse'), 'disabled', busy)
  setIfChanged(provider, 'disabled', busy || !available)
  setIfChanged(submit, 'disabled', !busy && !available)
  setIfChanged(submit, 'title', busy ? 'Остановить ответ' : 'Отправить')
  symbol(submit, busy ? 'stop' : 'send')
  submit.classList.toggle('stop', busy)
  setIfChanged($('#clear'), 'hidden', !t.messages.length || busy)
  setIfChanged($('#intro h1'), 'textContent', current.enabled ? 'Какую задачу поручить?' : 'Чем займёмся?')
  if (personal)
    setIfChanged($('#hint'), 'textContent', 'Чат не видит ваши вкладки. Сообщения получает провайдер.')

  const latest = busy && state.events.find((e) => e.owner === thread)
  const activity = busy ? (latest?.state === 'в работе' ? latest.tool : 'Готовлю ответ…') : null
  const version = state.threadVersion ?? t
  const reset = switchedThread || chatView.name !== t.name
  const changed = reset || version !== chatView.version
  if (switchedThread) chatView.scrollOnShow = true
  const visible = !bar.conversation.hidden
  const reveal = visible && chatView.scrollOnShow
  if (!changed && !reveal && chatView.activity === activity && chatView.error === t.error) return

  const stick = reveal || (visible && chat.scrollHeight - chat.scrollTop - chat.clientHeight < 70)
  bar.conversation.classList.toggle('empty', !t.messages.length && !t.error && !busy)
  if (switchedThread || (!t.messages.length && chatView.rows.length)) {
    chat.replaceChildren()
    chatView.rows.length = 0
  }
  if (changed) updateMessages(t, reset ? 0 : state.threadFrom || 0)
  if (busy) {
    setIfChanged(progress.lastElementChild, 'textContent', activity)
    if (!progress.parentNode) chat.insertBefore(progress, problem.parentNode ? problem : null)
  } else progress.remove()
  if (t.error) {
    setIfChanged(problem, 'textContent', t.error)
    if (!problem.parentNode) chat.append(problem)
  } else problem.remove()
  chatView.name = t.name
  chatView.version = version
  chatView.activity = activity
  chatView.error = t.error
  if (stick) {
    chat.scrollTop = chat.scrollHeight
    chatView.scrollOnShow = false
  }
}
let expiryTimer, nextExpiry
function scheduleExpiry(keys) {
  const now = Date.now()
  let until = Infinity
  for (const key of keys) if (key.until < until) until = key.until
  if (until === nextExpiry) return
  clearTimeout(expiryTimer)
  nextExpiry = until
  if (until !== Infinity)
    expiryTimer = setTimeout(
      () => {
        nextExpiry = undefined
        refresh().catch(error)
      },
      Math.min(until - now + 1, 2147483647),
    )
}

async function render() {
  const known = state && { id: state.thread.id, version: state.threadVersion }
  let next = await call('view', { known, thread: selections.get(state?.id) || thread })
  const choice = selections.get(next.id)
  if (
    choice &&
    next.threadId !== choice &&
    next.instances.find((i) => i.id === next.id)?.threads.some((t) => t.id === choice)
  ) {
    const corrected = await call('view', { known, thread: choice })
    if (corrected.id !== next.id || corrected.threadId !== choice) {
      queued = true
      return
    }
    next = corrected
  }
  // refresh() serializes reads, so a delta always applies to the version
  // sent with this request, including if several stream updates coalesced.
  if (!next.thread) next.thread = state.thread
  else if (next.threadFrom) {
    next.thread.messages = state.thread.messages.slice(0, next.threadFrom).concat(next.thread.messages)
  }
  const switched = state?.id !== next.id || state?.selected !== next.selected
  const switchedThread = thread !== next.thread.id
  if (switchedThread) saveDraft()
  const previousControl = current?.enabled
  if (switched || state?.siteCount !== next.siteCount) closeSiteList()
  state = next
  current = state.instances.find((i) => i.id === state.id)
  if (switched || previousControl !== current.enabled) $('#notice').hidden = true
  thread = state.thread.id
  scheduleExpiry(current.external)
  renderSidebar()
  renderTabs()
  const t = tab()
  // Keep private page titles, including URL fallbacks, out of the system window list.
  const title =
    current.kind === 'protected'
      ? 'Только я — Agent Browser'
      : (t?.title || state.thread.name) + ' · ' + current.name + ' — Agent Browser'
  if (document.title !== title) document.title = title
  toolbar(t, switched)
  renderChat(switchedThread)
}
async function refresh() {
  if (rendering) {
    queued = true
    return rendering
  }
  rendering = (async () => {
    do {
      queued = false
      await render()
    } while (queued)
  })().finally(() => {
    rendering = null
  })
  return rendering
}

async function go(value) {
  if (!value.trim()) return
  await call('navigate', { value })
  address.blur()
  await call('focusContent')
}
// Keep the raw query so Escape, Backspace and the search option never send a
// suggested address to Google. Late replies belong only to their original tab.
let suggestions,
  lookup = 0
function closeSiteList(restore = false) {
  lookup++
  if (!suggestions) return
  const { field, list, text, inline } = suggestions
  suggestions = null
  if (restore && inline) field.value = text
  field.setAttribute('aria-expanded', 'false')
  field.removeAttribute('aria-activedescendant')
  list.replaceChildren()
  list.hidden = true
  if (field === address) window.desktop.suggestionRows(state.id, state.selected, 0)
}
function highlightSite(index) {
  const { field, list } = suggestions
  suggestions.index = index
  for (const [i, row] of [...list.children].entries()) {
    row.setAttribute('aria-selected', String(i === index))
    row.lastElementChild.textContent = i === index ? '↵' : ''
  }
  if (index >= 0) {
    const row = list.children[index]
    field.setAttribute('aria-activedescendant', row.id)
    if (list.scrollHeight > list.clientHeight) row.scrollIntoView({ block: 'nearest' })
  }
}
async function suggestSites(field, event) {
  const text = field.value
  const request = ++lookup
  if (
    !state?.siteCount ||
    tab()?.temporary ||
    event.isComposing ||
    !text ||
    text.length > 253 ||
    field.selectionStart !== text.length ||
    field.selectionEnd !== text.length ||
    !/^[\p{L}\p{M}\p{N}.-]+$/u.test(text)
  )
    return closeSiteList()
  // Disable the old selection immediately, including when Enter follows a keystroke.
  if (suggestions) {
    suggestions.index = -1
    suggestions.inline = false
  }
  const matches = await call('matchSites', { text, tab: state.selected }).catch(() => [])
  if (lookup !== request || field.value !== text || document.activeElement !== field || modal.open) return
  if (!matches.length) return closeSiteList()
  const list = $('#' + field.getAttribute('aria-controls'))
  const items = [...matches, { host: null }]
  const inline =
    event.inputType === 'insertText' && matches[0].completion && field.selectionStart === text.length
  suggestions = { field, list, text, items, inline, index: -1 }
  list.replaceChildren(
    ...items.map(({ host }, i) => {
      const label = host || (text.includes('.') ? 'Перейти к введённому адресу' : 'Искать в Google')
      const row = box('siteOption', icon(host ? 'globe' : 'search'), el('span', label), el('small'))
      row.id = list.id + i
      row.setAttribute('role', 'option')
      row.onmousedown = (e) => e.preventDefault()
      row.onclick = wrap(async () => {
        if (request !== lookup) return
        closeSiteList()
        await go(host || text)
      })
      return row
    }),
  )
  field.setAttribute('aria-expanded', 'true')
  list.hidden = false
  if (field === address) window.desktop.suggestionRows(state.id, state.selected, items.length)
  if (inline) {
    field.value = matches[0].completion
    field.setSelectionRange(text.length, field.value.length)
  }
  highlightSite(inline ? 0 : -1)
}
for (const field of [address, $('#search')]) {
  field.addEventListener('input', (e) => suggestSites(field, e))
  field.addEventListener('blur', () => closeSiteList(true))
  field.addEventListener('keydown', (event) => {
    if (event.isComposing || suggestions?.field !== field) return
    const { items, index, text, inline } = suggestions
    if (event.key === 'Escape') {
      event.preventDefault()
      closeSiteList(true)
    } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault()
      if (inline) field.value = text
      suggestions.inline = false
      const delta = event.key === 'ArrowDown' ? 1 : -1
      highlightSite(index < 0 && delta < 0 ? items.length - 1 : (index + delta + items.length) % items.length)
    } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      closeSiteList()
    }
  })
  field.form.onsubmit = wrap(() => {
    const chosen = suggestions?.field === field && suggestions.index >= 0 ? suggestions : null
    const value = chosen ? chosen.items[chosen.index].host || chosen.text : field.value
    closeSiteList()
    return go(value)
  })
}
window.addEventListener('blur', () => closeSiteList(true))
address.onfocus = () => {
  address.select()
  showConnection(tab())
}
address.onblur = () => {
  address.value = tab()?.url || ''
  address.scrollLeft = 0
  showConnection(tab())
}
address.oninput = () => {
  showConnection(tab())
  $('#notice').hidden = true
}
address.onkeydown = (e) => {
  if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
    address.value = tab()?.url || ''
    address.blur()
    call('focusContent').catch(error)
  }
}
async function newTab() {
  await call('newTab')
  await refresh()
  address.focus()
  address.select()
}
async function selectTab(id) {
  await call('focusTab', { id })
}
async function find(close = false, next = false, backward = false) {
  if (!tab() || tab().blank || tab().error) return
  const field = $('#find input')
  if (!field.value || close) $('#matches').textContent = ''
  await call('find', { close, text: field.value, next, backward })
  await refresh()
  if (close) await call('focusContent')
  else field.focus()
}
$('#find').onsubmit = wrap(() => find(false, true))
$('#find input').oninput = () => find().catch(error)
$('#find input').onkeydown = (e) => {
  if (e.key === 'Escape') find(true).catch(error)
  if (e.key === 'Enter' && e.shiftKey) {
    e.preventDefault()
    find(false, true, true).catch(error)
  }
}
$('#prev').onclick = wrap(() => find(false, true, true))
$('#endFind').onclick = wrap(() => find(true))
async function action(name) {
  if (modal.open || !state) return
  const ids = ['chat', ...state.tabs.map((t) => t.id)]
  const index = ids.indexOf(state.selected)
  if (name === 'chat') return selectTab('chat')
  if (name === 'new') return newTab()
  if (name === 'close') return index > 0 && call('closeTab', { id: state.selected })
  if (name === 'location') {
    address.focus()
    address.select()
    return
  }
  if (name === 'find') {
    await find()
    $('#find input').select()
    return
  }
  if (name === 'next' || name === 'previous')
    return selectTab(ids[(index + (name === 'next' ? 1 : -1) + ids.length) % ids.length])
  if (name.startsWith('tab:')) {
    const n = Number(name.slice(4))
    const id = n === 9 ? ids.at(-1) : ids[n - 1]
    if (id) return selectTab(id)
    return
  }
  return call(name)
}
for (const [id, name] of Object.entries({
  pinned: 'chat',
  new: 'new',
  back: 'back',
  forward: 'forward',
  retry: 'reload',
  collapse: 'sidebar',
  expand: 'sidebar',
  toChat: 'chat',
}))
  $('#' + id).onclick = wrap(() => action(name))
$('#reload').onclick = wrap(() => call(tab()?.loading ? 'stopLoad' : 'reload'))
function safariSettings() {
  const count = state.siteCount
  const status = el(
    'p',
    count ? 'Сохранено доменов — ' + count + '. Новый импорт заменит список.' : 'Список пока пуст.',
  )
  const choose = btn(
    count ? 'Заменить список из файла…' : 'Выбрать файл…',
    async () => {
      choose.disabled = true
      try {
        const total = await call('importSafari')
        if (!total) return
        modal.close()
        await refresh()
        notice('Добавлено сайтов из Safari — ' + total)
      } finally {
        choose.disabled = false
      }
    },
    'strong',
  )
  const clear = btn('Удалить все подсказки', () => {
    dialog(
      'Удалить подсказки из Safari?',
      el('p', 'Сайты исчезнут из обеих строк поиска. Данные в Safari и входы в Ordn сохранятся.'),
      btn(
        'Удалить подсказки',
        async () => {
          await call('forgetSites')
          modal.close()
        },
        'danger',
      ),
    )
  })
  clear.hidden = !count
  dialog(
    'Сайты из Safari',
    status,
    el(
      'p',
      'В Safari выберите «Файл» → «Экспортировать данные браузера в файл…» и отметьте только «История». Выберите полученный ZIP или History.json.',
    ),
    el(
      'p',
      'Ordn сохраняет только домены и число посещений в «Только я». После импорта удалите незашифрованный архив.',
    ),
    choose,
    clear,
  )
}
$('#siteImport').onclick = safariSettings
function protection() {
  dialog(
    'Только я',
    el(
      'p',
      'Ваши вкладки и входы на сайты хранятся отдельно. В этом профиле нельзя передать управление агентам или выпустить ключ.',
    ),
    el(
      'p',
      'В чат можно писать как обычно. Текст переписки получает выбранный провайдер. Не отправляйте пароли и коды входа.',
    ),
    state.packaged
      ? el(
          'p',
          'Личные сайты открываются по HTTPS. Значения cookies зашифрованы на диске. Другие данные сайтов, например локальное хранилище, могут сохраняться открытым текстом.',
        )
      : el(
          'p',
          'Запущена версия для разработки. Используйте тестовые аккаунты. Для личного входа откройте сборку Ordn для Mac.',
          'danger',
        ),
    btn('Сайты из Safari…', safariSettings),
    btn('Создать инстанс для работы с агентом', create, 'strong'),
    btn(
      'Удалить данные личных сайтов…',
      async () => {
        if (await call('clearPersonalData')) {
          modal.close()
          await refresh()
          notice('Данные сайтов в «Только я» удалены.')
        }
      },
      'danger',
    ),
  )
}
$('#protection').onclick = protection
function handoff(useChat) {
  if (current.kind === 'protected') return protection()
  const grantable = [
    ...new Set(state.tabs.map((t) => t.grant).filter((url) => url && !state.sites.includes(url))),
  ]
  const existing = [
    ...state.sites,
    ...state.accounts.filter((a) => state.accountIds.includes(a.id)).map((a) => a.name + ' · ' + a.origin),
  ]
  const choices = grantable.map((url) => {
    const check = el('input')
    check.setAttribute('type', 'checkbox')
    check.value = url
    const row = el('label')
    row.append(check, el('span', url))
    return row
  })
  const domain = input('grantDomain', 'example.org')
  domain.required = false
  domain.maxLength = 450
  const enable = el('input')
  enable.type = 'checkbox'
  enable.checked = useChat
  const mode = el('label')
  mode.append(enable, el('span', 'Дать доступ к сайтам этому чату'))
  const confirm = el('input')
  confirm.type = 'checkbox'
  confirm.checked = true
  const approval = el('label')
  approval.append(confirm, el('span', 'Спрашивать перед каждым кликом и заполнением поля'))
  const from = current.id
  dialog(
    'Передать управление?',
    el(
      'p',
      'Агенты с действующим ключом смогут читать страницы, нажимать кнопки и заполнять формы от вашего имени.',
    ),
    ...(existing.length ? [el('b', 'Уже разрешены'), ...existing.map((value) => el('small', value))] : []),
    form(
      'Передать управление',
      async () => {
        if (current.id !== from) throw new Error('Инстанс уже сменился')
        const domains = choices.filter((l) => l.firstChild.checked).map((l) => l.firstChild.value)
        if (domain.value.trim()) domains.unshift(domain.value.trim())
        if (!domains.length && !existing.length) throw new Error('Выберите открытый сайт или введите домен.')
        await call('control', { enabled: true, sites: domains, confirmActions: confirm.checked })
        await refresh()
        if (enable.checked) browse(true)
        modal.close()
      },
      ...(choices.length ? [el('b', 'Разрешить открытые сайты'), ...choices] : []),
      field('Добавить HTTPS-домен', domain),
      el('p', 'Разрешения сохранятся в разделе «Доступ и ключи».'),
      mode,
      approval,
      el(
        'small',
        'Если снять галочку, агент сможет действовать без подтверждения до возврата управления или перезапуска.',
      ),
      el('p', 'При работе с сайтами чат может передавать провайдеру текст доступных страниц.'),
    ),
  )
}
$('#control').onclick = wrap(async () => {
  if (current.enabled) return call('control', { enabled: false })
  handoff(false)
})
$('#browse').onclick = () => {
  if (browsing()) return browse(false)
  if (!current.enabled) return handoff(true)
  if (!state.sites.length && !state.accountIds.length) {
    dialog(
      'Нет доступных сайтов',
      el('p', 'Чтобы выбрать сайты, сначала заберите управление.'),
      btn(
        'Забрать управление и выбрать сайты',
        async () => {
          await call('control', { enabled: false })
          await refresh()
          handoff(true)
        },
        'strong',
      ),
    )
    return
  }
  browse(true)
}
for (const button of document.querySelectorAll('[data-prompt]'))
  button.onclick = () => {
    inputBox.value = button.dataset.prompt
    inputBox.focus()
    resizeInput()
    if (button.dataset.prompt.includes('вкладки') || button.dataset.prompt.includes('интернете')) {
      if (current.enabled && (state.sites.length || state.accountIds.length)) browse(true)
      else $('#browse').click()
    }
  }
$('#send').noValidate = true
$('#send').onsubmit = wrap(async () => {
  if (current.threads.find((t) => t.id === thread)?.busy) return call('cancel')
  const text = inputBox.value.trim()
  if (!text) return
  const from = thread
  await call('send', { text, provider: provider.value, useBrowser: browsing() })
  drafts.delete(from)
  if (thread === from) {
    inputBox.value = ''
    resizeInput()
    inputBox.focus()
  }
})
inputBox.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    if (!$('#submit').disabled && !current?.threads.find((t) => t.id === thread)?.busy)
      $('#send').requestSubmit()
  }
}
window.desktop.listen((kind, value) => {
  if (kind === 'update') refresh().catch(error)
  if (kind === 'notice') notice(value)
  if (kind === 'shortcut') action(value).then(refresh).catch(error)
  if (kind === 'found')
    $('#matches').textContent = value.count > 0 ? value.active + ' / ' + value.count : '0 / 0'
})
$('#connect').onclick = async () => {
  try {
    await refresh()
    connections()
  } catch (e) {
    error(e)
  }
}
refresh().catch(error)
