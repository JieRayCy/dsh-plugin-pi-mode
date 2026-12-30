import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPiRuntime } from './src/pi-loader.js'
import { registerPiCoreTools } from './src/pi-tools.js'
import { registerPiCodemodeTool } from './src/codemode-tool.js'

export const name = 'pi-tools'
export const inject = ['tools', 'workingDirectory', 'systemPrompt']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_AGENTS_PATH = join(PLUGIN_DIR, 'AGENTS.pi-mode.md')
const DEFAULT_GUIDANCE = readFileSync(DEFAULT_AGENTS_PATH, 'utf8').trim()

let cachedUserPath = null
let cachedUserMtimeMs = -1
let cachedUserContent = ''

/** Load $DSH_HOME/AGENTS.pi-mode.md (live-reloaded by mtime), falling back to the bundled copy. */
export function loadPiModeInstructions() {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const userPath = join(dshHome, 'AGENTS.pi-mode.md')
  try {
    if (existsSync(userPath)) {
      const mtimeMs = statSync(userPath).mtimeMs
      if (userPath !== cachedUserPath || mtimeMs !== cachedUserMtimeMs) {
        cachedUserContent = readFileSync(userPath, 'utf8').trim()
        cachedUserPath = userPath
        cachedUserMtimeMs = mtimeMs
      }
      if (cachedUserContent) return cachedUserContent
    }
  } catch {
    // Fall back to bundled instructions on transient read error.
  }
  return DEFAULT_GUIDANCE
}

const runtime = await loadPiRuntime()

export function apply(ctx) {
  const disposeCore = registerPiCoreTools(ctx, runtime)
  const disposeCodemode = registerPiCodemodeTool(ctx, runtime)
  const disposePrompt = ctx.systemPrompt.section({
    name: 'tools:pi-mode',
    order: 850,
    interpolate: false,
    text: () => loadPiModeInstructions(),
  })

  ctx.effect(() => () => {
    try { disposePrompt() } catch {}
    try { disposeCodemode() } catch {}
    try { disposeCore() } catch {}
  }, 'dsh-plugin-pi-mode')
}

export default { name, inject, apply }
