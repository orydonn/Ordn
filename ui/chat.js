'use strict'
let state,
  current,
  thread,
  last,
  route = 0,
  timer,
  reading = false
const drafts = new Map()
async function call(op, props = {}) {
  const res = await window.workspaceCommand({ op, thread, ...props })
  if (res.error) throw new Error(res.error)
  return res.value
}
function error(e) {
  $(modal.open ? '#failure' : '#notice').textContent = e.message
}
function choose(next) {
  drafts.set(thread, $('textarea').value)
  $('textarea').value = drafts.get(next) || ''
  thread = next
  last = null
  route++
  $('#browse').checked = false
  $('#notice').textContent = ''
}
function sidebar() {
  const nodes = []
  for (const i of state.instances) {
    const select = btn('', () => call('start', { id: i.id }))
    select.append(
      el('i', '', 'dot'),
      el('b', i.name),
      el('small', (i.kind === 'personal' ? 'Личный' : 'Агент') + ' · ' + i.status),
    )
    const row = box(
      'inst' + (i.id === current.id ? ' active' : '') + (i.open ? ' open' : '') + (i.busy ? ' busy' : ''),
      select,
    )
    if (i.open && i.id !== current.id) {
      const stop = btn('■', () => askStop(i))
      stop.title = 'Остановить инстанс'
      stop.setAttribute('aria-label', stop.title)
      row.append(stop)
    }
    nodes.push(row)
    if (i.id === current.id) {
      for (const t of i.threads) {
        const b = btn(t.name, () => choose(t.id), 'thread' + (thread === t.id ? ' on' : ''))
        if (t.busy) b.append(el('span', 'Работает'))
        nodes.push(b)
      }
      for (const client of i.external) {
        const info = client.busy
          ? 'В работе'
          : client.last
            ? 'Команда в ' + new Date(client.last).toLocaleTimeString('ru-RU')
            : 'Нет команд'
        const item = btn('', access, 'thread external')
        item.append(el('div', client.name), el('small', 'MCP · ' + info))
        nodes.push(item)
      }
      nodes.push(btn('＋ Ещё агент', async () => choose(await call('thread')), 'thread'))
      const tabs = box('tabs')
      tabs.append(btn('＋ Новая вкладка', () => call('newTab'), 'thread'))
      for (const tab of state.tabs) {
        const info = [tab.account, tab.agent].filter(Boolean).join(' · ')
        const item = btn('', () => call('focusTab', { id: tab.id }), 'thread webTab')
        item.title = [tab.host, info].filter(Boolean).join(' · ')
        item.append(el('div', tab.host))
        if (info) item.append(el('small', info))
        tabs.append(item)
      }
      nodes.push(tabs)
    }
  }
  $('#list').replaceChildren(...nodes)
}
async function refresh() {
  if (!window.workspaceCommand || reading) return
  const serial = route
  reading = true
  try {
    const next = await call('view')
    if (serial !== route) return
    state = next
    current = state.instances.find((i) => i.id === state.id)
    thread = state.thread.id
    const t = state.thread
    const busy = current.threads.find((x) => x.id === thread).busy
    const nav = JSON.stringify([state.instances, state.tabs])
    if (last?.nav !== nav) sidebar()
    document.title = current.name + ' · ' + t.name
    $('#workspace').textContent = document.title
    $('#status').textContent = current.status
    $('#panel').hidden = !state.panel
    $('#panel').textContent = state.panel?.open ? 'Скрыть панель' : 'Панель поверх вкладок'
    $('#control').disabled = false
    $('#control').textContent = current.enabled ? 'Забрать управление' : 'Передать агентам'
    const canBrowse = current.enabled && !!(state.sites.length + state.accountIds.length)
    $('#browse').disabled = !canBrowse || busy
    if (!canBrowse) $('#browse').checked = false
    if (!last || last.providers !== JSON.stringify(state.providers)) {
      const options = state.providers.map((p) => {
        const option = el('option', p.label + (p.available ? '' : ' · недоступен'))
        option.disabled = !p.available
        option.value = p.id
        return option
      })
      $('#provider').replaceChildren(...options)
      if (t.provider && state.providers.some((p) => p.id === t.provider && p.available))
        $('#provider').value = t.provider
    }
    $('#provider').disabled = busy
    $('#submit').disabled = !busy && !state.providers.some((p) => p.available)
    $('#submit').textContent = busy ? 'Стоп' : 'Отправить'
    $('#submit').className = busy ? 'danger' : 'strong'
    $('#clear').disabled = busy || !t.messages.length
    updateHint()
    const key = JSON.stringify([t.messages, t.error, busy, state.events[0], current.enabled])
    if (last?.key !== key) {
      const stick = !last || chat.scrollHeight - chat.scrollTop - chat.clientHeight < 70
      chat.replaceChildren()
      if (!t.messages.length)
        chat.append(
          box(
            'empty',
            el('h1', current.enabled ? 'Какую задачу поручить?' : 'Чем помочь?'),
            el(
              'p',
              current.enabled
                ? 'Для работы со вкладками включите «Работать с сайтами». Доступные сайты указаны в разделе «Доступ и ключи».'
                : 'Сейчас вкладками управляете вы. Чат видит только переписку.',
            ),
          ),
        )
      for (const m of t.messages) if (m.content) chat.append(el('div', m.content, 'msg ' + m.role))
      if (busy)
        chat.append(
          el(
            'small',
            state.events[0]?.who === t.name
              ? t.name + ' · ' + state.events[0].tool + ' · ' + state.events[0].state
              : 'Получаю ответ…',
          ),
        )
      if (t.error) chat.append(el('p', t.error))
      if (stick) chat.scrollTop = chat.scrollHeight
    }
    last = { nav, key, providers: JSON.stringify(state.providers) }
  } finally {
    reading = false
  }
}
function updateHint() {
  $('#hint').textContent = $('#browse').checked
    ? 'Текст доступных страниц может быть отправлен выбранному провайдеру.'
    : 'Enter отправляет сообщение. Shift + Enter добавляет строку.'
}
$('#browse').onchange = updateHint
$('#panel').onclick = wrap(async () => {
  $('#notice').textContent = ''
  $('#panel').textContent = state.panel.open ? 'Закрываю…' : 'Открываю…'
  await call('panel', { open: !state.panel.open })
})
// Commands here only change the trusted chat's visible selection. Never
// dismiss an open form, especially a key that can only be viewed once.
window.selectWorkspaceView = async ({ op, id }) => {
  if (!state || modal.open) return false
  if (op === 'create') create()
  else if (op === 'thread' && current.threads.some((t) => t.id === id)) {
    if (thread !== id) choose(id)
    await refresh()
    $('textarea').focus()
  } else return false
  return true
}
$('#send').noValidate = true
$('#send').onsubmit = wrap(async () => {
  if (current.threads.find((t) => t.id === thread).busy) return call('cancel')
  const input = $('textarea')
  if (!input.value.trim()) return
  $('#notice').textContent = ''
  await call('send', { text: input.value, provider: $('#provider').value, useBrowser: $('#browse').checked })
  input.value = ''
  input.focus()
})
$('textarea').onkeydown = (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    if (!current?.threads.find((t) => t.id === thread)?.busy) $('#send').requestSubmit()
  }
}
async function tick() {
  try {
    await refresh()
  } catch (e) {
    error(e)
  }
  timer = setTimeout(tick, !state ? 100 : current?.busy ? 250 : 1000)
}
tick()
