// Check before app.whenReady() and before selecting a real Chromium profile.
// Chromium may start diagnostic services as early as browser initialization.
const unsafeSwitches = [
  'use-mock-keychain',
  'password-store',
  'ignore-certificate-errors',
  'ignore-certificate-errors-spki-list',
  'allow-insecure-localhost',
  'unsafely-treat-insecure-origin-as-secure',
  'allow-running-insecure-content',
  'no-sandbox',
  'disable-web-security',
  'disable-site-isolation-trials',
  'disable-gpu-sandbox',
  'allow-file-access-from-files',
  'remote-debugging-port',
  'remote-debugging-pipe',
  'auto-open-devtools-for-tabs',
  'load-extension',
  'log-net-log',
  'ssl-key-log-file',
  'user-data-dir',
]

export function unsafeLaunch(commandLine, argv, smoke = false) {
  // Electron adds this switch internally. Ordn uses its own shell scheme, never file:.
  commandLine.removeSwitch('allow-file-access-from-files')
  // Electron also configures features internally. Check overrides from the caller here.
  return (
    unsafeSwitches.some((name) => {
      if (smoke && (name === 'use-mock-keychain' || name === 'user-data-dir')) return false
      return commandLine.hasSwitch(name)
    }) ||
    argv.some((arg) => /^--?(?:disable-features|enable-features|js-flags)(?:=|$)/.test(arg))
  )
}

export function denyPermissions(partition) {
  partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  partition.setPermissionCheckHandler(() => false)
  partition.setDevicePermissionHandler(() => false)
  partition.setDisplayMediaRequestHandler((_request, respond) => respond(null))
}

export function denyCertificates(app) {
  app.on('certificate-error', (_event, _contents, _url, _error, _cert, respond) => respond(false))
  // Electron otherwise chooses a client identity from the system store automatically.
  app.on('select-client-certificate', (event, _contents, _url, _certificates, respond) => {
    event.preventDefault()
    respond()
  })
}

export async function pauseAgents(controller) {
  const pending = []
  for (const session of controller.windows.sessions.values()) {
    if (session.enabled && !session.closing) {
      pending.push(controller.call(session.instance, { op: 'control', enabled: false }))
    }
  }
  if (!pending.length) return
  const results = await Promise.allSettled(pending)
  controller.windows.send('update')
  controller.windows.send(
    'notice',
    results.some((result) => result.status === 'rejected')
      ? 'Проверьте управление агентами. Не все изменения удалось сохранить.'
      : 'Управление агентов приостановлено после блокировки или сна Mac.',
  )
}
