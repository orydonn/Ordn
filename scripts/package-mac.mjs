import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, cpSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const drySource = process.argv.includes('--dry-source')
if (!drySource && process.platform !== 'darwin') throw new Error('Для этой сборки нужна macOS')
const root = resolve(import.meta.dirname, '..')
const out = resolve(process.env.AGENT_BROWSER_OUT || 'dist')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const work = mkdtempSync(join(tmpdir(), 'ab-package-'))
const dir = join(work, 'source')
const name = 'Agent Browser'
const bundle = name + '.app'
const run = (binary, args) => execFileSync(binary, args, { stdio: 'inherit' })

function buildIcon() {
  const iconset = join(work, 'Browser.iconset')
  const icon = join(work, 'Browser.icns')
  const svg = join(work, 'app.svg')
  mkdirSync(iconset)
  const bird = readFileSync(join(root, 'ui/swift.svg'), 'utf8').replace(
    '<svg ',
    '<svg x="118" y="214" width="788" height="590" ',
  )
  writeFileSync(
    svg,
    '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><rect x="76" y="76" width="872" height="872" rx="204" fill="#152c36"/>' +
      bird +
      '</svg>',
  )
  for (const n of [16, 32, 128, 256, 512])
    for (const factor of [1, 2]) {
      const file = 'icon_' + n + 'x' + n + (factor === 2 ? '@2x' : '') + '.png'
      run('rsvg-convert', ['-w', String(n * factor), '-o', join(iconset, file), svg])
    }
  run('iconutil', ['-c', 'icns', iconset, '-o', icon])
  return icon
}

function prepareSource() {
  mkdirSync(dir)
  for (const path of ['src', 'ui', 'test/desktop-smoke.mjs'])
    cpSync(join(root, path), join(dir, path), { recursive: true })
  const { name: packageName, version } = pkg
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: packageName,
      productName: name,
      main: 'src/desktop.mjs',
      version,
      type: 'module',
    }),
  )
}

async function configureFuses(target) {
  const {
    flipFuses,
    getCurrentFuseWire,
    FuseVersion,
    FuseV1Options: fuse,
    FuseState,
  } = await import('@electron/fuses')
  // Review new fuses explicitly when upgrading Electron. Encrypted cookie
  // profiles must never be opened with cookie encryption disabled again.
  const policy = {
    [fuse.RunAsNode]: false,
    [fuse.EnableCookieEncryption]: true,
    [fuse.EnableNodeOptionsEnvironmentVariable]: false,
    [fuse.EnableNodeCliInspectArguments]: false,
    [fuse.EnableEmbeddedAsarIntegrityValidation]: true,
    [fuse.OnlyLoadAppFromAsar]: true,
    [fuse.LoadBrowserProcessSpecificV8Snapshot]: false,
    [fuse.GrantFileProtocolExtraPrivileges]: false,
    [fuse.WasmTrapHandlers]: true,
  }
  await flipFuses(target, { version: FuseVersion.V1, strictlyRequireAllFuses: true, ...policy })
  const actual = await getCurrentFuseWire(target)
  for (const [key, enabled] of Object.entries(policy)) {
    if (actual[key] !== (enabled ? FuseState.ENABLE : FuseState.DISABLE))
      throw new Error('Electron не применил настройку ' + fuse[key])
  }
}

async function buildApp() {
  const { packager } = await import('@electron/packager')
  const [output] = await packager({
    name,
    dir,
    platform: 'darwin',
    arch: process.arch,
    electronVersion: pkg.dependencies.electron,
    appBundleId: 'local.agentbrowser.desktop',
    appCategoryType: 'public.app-category.productivity',
    icon: buildIcon(),
    out,
    asar: true,
    overwrite: true,
    prune: false,
  })
  const target = join(output, bundle)
  await configureFuses(target)
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', target])
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', target])
  const env = {
    PATH: process.env.PATH,
    HOME: mkdtempSync(join(work, 'smoke-')),
    TMPDIR: tmpdir(),
    LANG: process.env.LANG || 'en_US.UTF-8',
  }
  // Only the disposable smoke profile uses Chromium's test keychain.
  const args = [
    '--smoke',
    '--use-mock-keychain',
    '--user-data-dir=' + join(env.HOME, 'chromium'),
    '--disable-background-networking',
    '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND',
  ]
  const report = execFileSync(join(target, 'Contents/MacOS', name), args, {
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    timeout: 45000,
    env,
  })
  process.stdout.write(report)
  if (
    !['Desktop checks passed.', 'Encrypted store reopened.', 'Encrypted cookie verified.'].every((item) =>
      report.includes(item),
    )
  )
    throw new Error('Проверка сборки не завершилась')
  console.log(target)
}

try {
  prepareSource()
  if (drySource) console.log(JSON.stringify({ out, files: readdirSync(dir, { recursive: true }).sort() }))
  else await buildApp()
} finally {
  rmSync(work, { recursive: true, force: true })
}
