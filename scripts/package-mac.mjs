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
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', target])
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', target])
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: tmpdir(),
    LANG: process.env.LANG || 'en_US.UTF-8',
  }
  execFileSync(join(target, 'Contents/MacOS', name), ['--smoke'], { stdio: 'inherit', timeout: 45000, env })
  console.log(target)
}

try {
  prepareSource()
  if (drySource) console.log(JSON.stringify({ out, files: readdirSync(dir, { recursive: true }).sort() }))
  else await buildApp()
} finally {
  rmSync(work, { recursive: true, force: true })
}
