import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import electron from 'electron'

// T3 and other Electron IDEs can run Node children with ELECTRON_RUN_AS_NODE.
// Start the desktop executable in application mode with an explicit environment.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(HOME|USER|TMPDIR|LANG|PATH|SHELL|LOGNAME|__CF_USER_TEXT_ENCODING|LC_[A-Z_]+|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|AGENT_BROWSER_HOME|CODEX_HOME|OPENAI_MODEL|OPENAI_API_KEY|AB_CAPTURE)$/.test(
      name,
    ),
  ),
)
const args = process.argv.slice(2)
if (process.platform === 'darwin' && args.includes('--smoke')) args.push('--use-mock-keychain')
const child = spawn(electron, [fileURLToPath(new URL('./desktop.mjs', import.meta.url)), ...args], {
  stdio: 'inherit',
  env,
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal))
child.on('exit', (code) => {
  process.exitCode = code ?? 1
})
