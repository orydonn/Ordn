'use strict'
const $ = (s) => document.querySelector(s)
const el = (tag, text = '', cls = '') => {
  const e = document.createElement(tag)
  e.className = cls
  e.textContent = text
  return e
}
function box(cls, ...children) {
  const e = el('div', '', cls)
  e.append(...children)
  return e
}
function btn(text, fn, cls = '') {
  const b = el('button', text, cls)
  b.type = 'button'
  b.onclick = wrap(fn)
  return b
}
const modal = $('#modal'),
  body = $('#body'),
  chat = $('#chat')
function wrap(fn) {
  return async (event) => {
    event?.preventDefault()
    const control = event?.currentTarget
    if (control?.dataset.busy) return
    if (control) control.dataset.busy = '1'
    try {
      await fn(event)
      await refresh()
    } catch (e) {
      error(e)
    } finally {
      if (control) delete control.dataset.busy
    }
  }
}
function dialog(title, ...nodes) {
  $('#failure').textContent = ''
  $('h2').textContent = title
  body.replaceChildren(...nodes)
  if (!modal.open) {
    window.desktop?.overlay(true)
    modal.showModal()
  }
}
modal.onclose = () => {
  if (modal.open) return
  body.replaceChildren()
  window.desktop?.overlay(false)
}
$('#close').onclick = () => modal.close()
function input(name, placeholder = '') {
  const e = el('input')
  e.name = name
  e.placeholder = placeholder
  e.required = true
  e.autocomplete = 'off'
  e.maxLength = 70
  return e
}
function field(name, node) {
  const l = el('label', name, 'field')
  l.append(node)
  return l
}
function form(label, fn, ...nodes) {
  const f = el('form')
  f.append(...nodes, el('button', label, 'strong'))
  f.onsubmit = wrap(fn)
  return f
}
function askStop(i) {
  dialog(
    'Остановить «' + i.name + '»?',
    el(
      'p',
      'Вкладки этого инстанса и подключённых профилей закроются. Несохранённые данные вкладок могут быть потеряны.',
    ),
    btn(
      'Остановить',
      async () => {
        await call('stop', { id: i.id })
        modal.close()
      },
      'danger',
    ),
  )
}
function keyDialog(key, id) {
  const value = input('token')
  value.readOnly = true
  value.value = key
  const copy = btn('Скопировать', async () => {
    if (window.desktop) await call('copyKey', { token: value.value })
    else await navigator.clipboard.writeText(value.value)
    copy.textContent = 'Скопировано'
  })
  dialog(
    'Ключ инстанса',
    el(
      'p',
      'Ключ показывается один раз и действует 24 часа. Передавайте его только доверенному MCP-клиенту через переменную AGENT_BROWSER_KEY. Не вставляйте в диалог с моделью.',
    ),
    value,
    box(
      'actions',
      copy,
      btn(
        id ? 'Открыть инстанс' : 'Готово',
        async () => {
          if (id) await call('start', { id })
          modal.close()
        },
        'strong',
      ),
    ),
  )
}
function create() {
  const name = input('name', 'Например, Исследование')
  const kind = el('select')
  for (const [value, text] of [
    ['agent', 'Агент или группа агентов'],
    ['personal', 'Ручной с передачей агенту'],
  ]) {
    const o = el('option', text)
    o.value = value
    kind.append(o)
  }
  const sites = input('sites', 'example.org, news.example.org')
  sites.required = false
  sites.maxLength = 1200
  const items = state.accounts.map((a) => {
    const check = el('input')
    check.type = 'checkbox'
    check.value = a.id
    check.disabled = a.busy
    const l = el('label')
    l.append(check, el('span', a.name + ' · ' + a.origin + (a.busy ? ' · занят' : '')))
    return l
  })
  const note = el(
    'p',
    window.desktop
      ? 'Агенты с ключом увидят текст разрешённых страниц. По умолчанию Ordn спросит разрешение на каждый клик и заполнение поля. Входы из «Только я» не передаются.'
      : 'Агенты с ключом смогут видеть текст и менять страницы на отмеченных сайтах, в том числе от вашего имени. Ручной инстанс запускается без управления агентами.',
  )
  dialog(
    'Новый инстанс',
    form(
      'Создать и получить ключ',
      async () => {
        const accountIds = items.flatMap((l) => (l.firstChild.checked ? [l.firstChild.value] : []))
        const res = await call('create', {
          name: name.value,
          kind: kind.value,
          accountIds,
          sites: sites.value.split(/[\s,]+/).filter(Boolean),
        })
        keyDialog(res.token, res.id)
      },
      field('Название', name),
      field('Кто работает', kind),
      field('Сайты для агентов без передачи профиля', sites),
      el('b', 'Профили со входом'),
      ...(items.length
        ? items
        : [
            el(
              'p',
              'Сначала добавьте профиль через «Профили сайтов». Можно создать инстанс без авторизации.',
            ),
          ]),
      note,
    ),
  )
  name.focus()
}
$('#create').onclick = create
function accounts() {
  const name = input('name', 'Рабочая почта')
  const origin = input('origin', 'example.org')
  const rows = state.accounts.map((a) => {
    const button = btn(a.busy ? 'Занят' : 'Войти', async () => {
      await call('login', { id: a.id })
      modal.close()
    })
    button.disabled = a.busy
    return box('row', box('vbox', el('b', a.name), el('small', a.origin)), button)
  })
  dialog(
    'Профили сайтов',
    el(
      'p',
      'Для каждого профиля откроется отдельная страница входа. Войдите вручную и закройте её перед выбором профиля.',
    ),
    ...rows,
    form(
      'Добавить профиль',
      async () => {
        await call('account', { name: name.value, origin: origin.value })
        await refresh()
        accounts()
      },
      field('Как называть аккаунт', name),
      field('Домен сайта', origin),
    ),
  )
}
$('#accounts').onclick = accounts
$('#connect').onclick = connections
function access() {
  const name = input('name', 'Внешний агент')
  const rows = state.keys.map((k) =>
    box(
      'row',
      box(
        'vbox',
        el('b', k.name),
        el('small', k.until < Date.now() ? 'Истёк' : 'До ' + new Date(k.until).toLocaleString('ru-RU')),
      ),
      btn(
        'Отозвать',
        async () => {
          await call('revoke', { id: k.id })
          await refresh()
          access()
        },
        'danger',
      ),
    ),
  )
  const domain = input('domain', 'example.org')
  domain.maxLength = 450
  const changeSite = async (value, remove) => {
    await call('site', { value, remove })
    await refresh()
    access()
  }
  const sites = state.sites.map((s) =>
    current.enabled
      ? el('small', s)
      : box(
          'row',
          el('small', s),
          btn('Убрать', () => changeSite(s, true)),
        ),
  )
  for (const a of state.accounts.filter((a) => state.accountIds.includes(a.id))) {
    sites.push(
      box(
        'row',
        el('span', a.name + ' · ' + a.origin),
        btn('Открыть', async () => {
          await call('accountTab', { id: a.id })
          modal.close()
        }),
      ),
    )
  }
  dialog(
    'Доступ и ключи',
    el('b', 'Разрешённые сайты'),
    ...(sites.length ? sites : [el('p', 'Сайты пока не добавлены.')]),
    current.enabled
      ? el('p', 'Чтобы изменить разрешения, заберите управление.')
      : form(
          'Разрешить сайт',
          () => changeSite(domain.value, false),
          domain,
          el(
            'p',
            'Когда вы передадите управление, агенты получат доступ ко всем открытым вкладкам этого сайта в инстансе.',
          ),
        ),
    el('b', 'Ключи для MCP'),
    ...rows,
    form(
      'Выпустить ключ',
      async () => keyDialog(await call('key', { name: name.value })),
      field('Имя подключения', name),
    ),
    el('b', 'Действия за сеанс'),
    ...(state.events.length
      ? state.events.map((e) =>
          el(
            'small',
            new Date(e.time).toLocaleTimeString('ru-RU') + ' · ' + e.who + ' · ' + e.tool + ' · ' + e.state,
          ),
        )
      : [el('p', 'Команд пока не было.')]),
  )
}
$('#access').onclick = access
$('#control').onclick = wrap(async () => {
  if (current.enabled) return call('control', { enabled: false })
  dialog(
    'Передать управление?',
    el(
      'p',
      'Активные ключи дадут агентам доступ к вкладкам разрешённых сайтов этого инстанса. Они смогут нажимать кнопки и заполнять формы.',
    ),
    btn(
      'Передать управление',
      async () => {
        await call('control', { enabled: true })
        modal.close()
      },
      'strong',
    ),
  )
})
$('#clear').onclick = () =>
  dialog(
    'Очистить этот чат?',
    btn(
      'Удалить переписку',
      async () => {
        await call('clear')
        modal.close()
      },
      'danger',
    ),
  )
function connections() {
  const cli = state.providers.find((p) => p.id === 'codex')
  const api = state.providers.find((p) => p.id === 'openai')
  const key = input('apiKey', 'sk-…')
  key.type = 'password'
  key.autocomplete = 'new-password'
  key.maxLength = 515
  const login = btn('Войти через Codex CLI', async () => {
    login.textContent = 'Завершите вход в браузере…'
    try {
      await call('codexLogin')
      login.textContent = 'Вход завершён'
    } catch (error) {
      login.textContent = 'Повторить вход'
      throw error
    }
  })
  login.disabled = !cli.available
  dialog(
    'Провайдеры чата',
    el('b', 'Codex · ChatGPT'),
    el(
      'p',
      cli.reason ||
        'Используется текущий вход в Codex CLI. Вход через кнопку откроет страницу ChatGPT и изменит авторизацию Codex на этом Mac.',
    ),
    login,
    el('b', 'OpenAI API'),
    el(
      'p',
      api.temporary
        ? 'Активен временный ключ для всех чатов до выхода.'
        : api.available
          ? 'Задан OPENAI_API_KEY. Временный ключ заменит его до выхода.'
          : 'API оплачивается отдельно. Ключ доступен всем чатам этого приложения до выхода.',
    ),
    form(
      'Использовать до выхода',
      async () => {
        await call('apiKey', { key: key.value.trim() })
        key.value = ''
        modal.close()
      },
      key,
    ),
    ...(api.temporary
      ? [
          btn(
            'Забыть временный ключ',
            async () => {
              await call('apiKey', { key: '' })
              modal.close()
            },
            'danger',
          ),
        ]
      : []),
    el(
      'p',
      'При смене провайдера ему передаются последние сообщения активного диалога. Для другой задачи можно добавить нового агента.',
    ),
  )
}
