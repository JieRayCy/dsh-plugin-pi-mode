import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let cachedRuntime = null

function resolvePiPackageDir() {
  const candidates = [
    process.env.PI_CODING_AGENT_PATH,
    join(homedir(), '.npm-global', 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent'),
    '/usr/local/lib/node_modules/@earendil-works/pi-coding-agent',
    '/usr/lib/node_modules/@earendil-works/pi-coding-agent',
  ].filter(Boolean)

  for (const dir of candidates) {
    if (existsSync(join(dir, 'dist', 'index.js'))) return dir
  }
  throw new Error(
    `dsh-plugin-pi-mode: cannot locate @earendil-works/pi-coding-agent (tried: ${candidates.join(', ')}). Set PI_CODING_AGENT_PATH if installed elsewhere.`
  )
}

export async function loadPiRuntime() {
  if (cachedRuntime) return cachedRuntime

  const piDir = resolvePiPackageDir()
  const piModuleUrl = pathToFileURL(join(piDir, 'dist', 'index.js')).href
  const codemodeModuleUrl = pathToFileURL(
    join(piDir, 'node_modules', '@earendil-works', 'pi-codemode', 'dist', 'index.js')
  ).href
  const wasmPath = join(piDir, 'node_modules', 'quickjs-wasi', 'quickjs.wasm')
  const workerUrl = pathToFileURL(join(piDir, 'dist', 'extensions', 'codemode', 'worker.js'))

  if (!existsSync(wasmPath)) {
    throw new Error(`dsh-plugin-pi-mode: missing QuickJS wasm at ${wasmPath}`)
  }

  const [piAgent, piCodemode] = await Promise.all([
    import(piModuleUrl),
    import(codemodeModuleUrl),
  ])

  const wasmPromise = piCodemode.loadQuickJSWasm(wasmPath)
  cachedRuntime = {
    piDir,
    piAgent,
    piCodemode,
    wasmPath,
    workerUrl,
    getWasm: () => wasmPromise,
  }
  return cachedRuntime
}
