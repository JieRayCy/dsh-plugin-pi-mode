import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PI_CORE_TOOL_NAMES,
  TEXT_OUTPUT_SPEC,
  createPiCoreToolSet,
  extractPiResultText,
  isReadOnlyMode,
  resolveExecCwd,
  sanitizeJsonSchema,
} from './pi-tools.js'

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 300_000
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000
const MAX_OUTPUT_TOKENS_CAP = 50_000
const MAX_STORED_SESSIONS = 64
const CODEMODE_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024
const CHARS_PER_TOKEN = 4
const MUTATING_TOOLS = new Set(['write', 'edit', 'bash'])

const CODEMODE_DESCRIPTION = [
  'Run JavaScript in a sandboxed QuickJS VM that calls core tools (`tools.read`, `tools.write`, `tools.edit`, `tools.bash`, `tools.grep`, `tools.find`, `tools.ls`).',
  'Top-level `await` and `return` work. Use `Promise.allSettled([...])` for independent read-only lookups and sequential `await` for edits.',
  'Pass final selected output via `text(str)` (or `return value`); raw intermediate tool output stays inside the script.',
  'Return shapes: `tools.read` -> string (or `{ type: "image", data, mimeType, note }`); `tools.grep`/`tools.find`/`tools.ls`/`tools.edit`/`tools.write` -> string; `tools.bash` -> `{ output, exit_code, truncated, wall_time_seconds }` (resolves even on non-zero exit).',
  'Optional line 1 directive: `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`.',
  'Session KV helpers: `store(key, value)` / `load(key)`. No timers, `fs`, `process`, or network.',
].join('\n')

const CODEMODE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: {
      type: 'string',
      description: 'Raw JavaScript source to execute inside QuickJS codemode sandbox.',
    },
  },
  required: ['code'],
}

function adaptPiToolResultForScript(toolName, result) {
  if (toolName === 'bash') {
    const sc = result?.structuredContent
    if (sc && typeof sc === 'object') {
      return {
        output: String(sc.output ?? extractPiResultText(result)),
        exit_code: typeof sc.exit_code === 'number' ? sc.exit_code : (result?.isError ? 1 : 0),
        truncated: Boolean(sc.truncated),
        wall_time_seconds: typeof sc.wall_time_seconds === 'number' ? sc.wall_time_seconds : 0,
      }
    }
    return {
      output: extractPiResultText(result),
      exit_code: result?.isError ? 1 : 0,
      truncated: false,
      wall_time_seconds: 0,
    }
  }

  if (result?.isError) {
    throw new Error(extractPiResultText(result) || `${toolName} failed`)
  }

  if (toolName === 'read') {
    const blocks = Array.isArray(result?.content) ? result.content : []
    const img = blocks.find((b) => b && b.type === 'image')
    if (img) {
      const note = blocks
        .filter((b) => b && b.type === 'text' && b.text)
        .map((b) => b.text)
        .join('\n')
      return {
        type: 'image',
        data: img.data ?? '',
        mimeType: img.mimeType ?? 'image/png',
        note,
      }
    }
  }

  return extractPiResultText(result)
}

function buildSandboxTools(ctx, runtime, cwd, exec) {
  const toolSet = createPiCoreToolSet(runtime.piAgent, cwd)
  const sandboxTools = []

  for (const name of PI_CORE_TOOL_NAMES) {
    const tool = toolSet[name]
    sandboxTools.push({
      name: tool.name,
      description: tool.description,
      inputSchema: sanitizeJsonSchema(tool.parameters),
      async execute(args) {
        if (MUTATING_TOOLS.has(name) && isReadOnlyMode(ctx, exec)) {
          throw new Error(`${name} is blocked while sandbox mode is read-only.`)
        }
        const res = await tool.execute(randomUUID(), args ?? {}, exec?.signal)
        return adaptPiToolResultForScript(name, res)
      },
    })
  }
  return sandboxTools
}

function formatOutputItems(items) {
  const parts = []
  for (const item of items ?? []) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text)
    } else if (item.type === 'image') {
      parts.push(`[image: ${item.mimeType ?? 'image/*'}]`)
    }
  }
  return parts.join('\n')
}

function capOutput(text, maxTokens) {
  const maxChars = Math.max(256, maxTokens * CHARS_PER_TOKEN)
  if (text.length <= maxChars) return text
  const spillPath = join(tmpdir(), `pi-codemode-${randomUUID().slice(0, 8)}.txt`)
  try {
    writeFileSync(spillPath, text, 'utf8')
  } catch {
    return `${text.slice(0, maxChars)}\n\n[truncated: ${text.length - maxChars} chars omitted]`
  }
  return `${text.slice(0, maxChars)}\n\n[output truncated at ${maxTokens} tokens (${maxChars} chars); full ${text.length} chars saved to ${spillPath}]`
}

export function registerPiCodemodeTool(ctx, runtime) {
  const sessionStores = new Map()
  const activeSandboxes = new Set()

  const disposeTool = ctx.tools.register({
    name: 'codemode',
    description: CODEMODE_DESCRIPTION,
    parameters: CODEMODE_SCHEMA,
    output: TEXT_OUTPUT_SPEC,
    async execute(args, exec) {
      const rawCode = String(args?.code ?? '')
      if (!rawCode.trim()) {
        throw new Error('codemode: `code` must be a non-empty JavaScript string.')
      }

      let source = rawCode
      let timeoutMs = DEFAULT_TIMEOUT_MS
      let maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS
      try {
        const parsed = runtime.piCodemode.parseCodemodeSource(rawCode)
        source = parsed.code
        const optTimeout = parsed.options?.timeoutMs ?? parsed.options?.timeout_ms
        const optMaxTokens = parsed.options?.maxOutputTokens ?? parsed.options?.max_output_tokens
        if (typeof optTimeout === 'number' && optTimeout > 0) {
          timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(500, Math.round(optTimeout)))
        }
        if (typeof optMaxTokens === 'number' && optMaxTokens > 0) {
          maxOutputTokens = Math.min(MAX_OUTPUT_TOKENS_CAP, Math.max(256, Math.round(optMaxTokens)))
        }
      } catch (err) {
        return {
          text: `Script failed\nWall time 0.0 seconds\nOutput:\n\nScript error:\n${err?.message ?? String(err)}`,
        }
      }

      if (exec?.signal?.aborted) {
        return {
          text: 'Script failed\nWall time 0.0 seconds\nOutput:\n\nScript error:\nAborted before start',
        }
      }

      const cwd = await resolveExecCwd(ctx, exec)
      const sessionId = exec?.agent?.session?.id ?? 'default'
      let kv = sessionStores.get(sessionId)
      if (kv) {
        // Refresh LRU order.
        sessionStores.delete(sessionId)
        sessionStores.set(sessionId, kv)
      } else {
        kv = {}
        sessionStores.set(sessionId, kv)
        if (sessionStores.size > MAX_STORED_SESSIONS) {
          const oldestKey = sessionStores.keys().next().value
          sessionStores.delete(oldestKey)
        }
      }

      const sandboxTools = buildSandboxTools(ctx, runtime, cwd, exec)
      const sandbox = new runtime.piCodemode.CodemodeSandbox({
        tools: sandboxTools,
        timeoutMs,
        memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
        wasm: runtime.getWasm(),
        workerUrl: runtime.workerUrl,
      })

      activeSandboxes.add(sandbox)
      const t0 = Date.now()
      let result
      try {
        result = await sandbox.execute(source, {
          signal: exec?.signal,
          timeoutMs,
          store: { ...kv },
        })
      } finally {
        activeSandboxes.delete(sandbox)
        await sandbox.close().catch(() => {})
      }

      const wallSec = ((Date.now() - t0) / 1000).toFixed(1)
      let rawOutput = formatOutputItems(result?.output)
      if (!rawOutput && result?.ok && result.value !== undefined) {
        rawOutput = typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2)
      }
      const boundedOutput = capOutput(rawOutput, maxOutputTokens)

      if (result?.ok) {
        const sw = result.storeWrites
        if (sw && typeof sw === 'object') {
          if (sw.set && typeof sw.set === 'object') {
            for (const [k, v] of Object.entries(sw.set)) kv[k] = v
          }
          if (Array.isArray(sw.delete)) {
            for (const k of sw.delete) delete kv[k]
          }
        }
        return {
          text: `Script completed\nWall time ${wallSec} seconds\nOutput:\n${boundedOutput}`,
        }
      }

      const errMsg = result?.error
        ? `${result.error.name ?? result.error.kind ?? 'Error'}: ${result.error.message ?? String(result.error)}`
        : 'Unknown codemode error'
      return {
        text: `Script failed\nWall time ${wallSec} seconds\nOutput:\n${boundedOutput}\n\nScript error:\n${errMsg}`,
      }
    },
  })

  return () => {
    try { disposeTool() } catch {}
    for (const sb of activeSandboxes) {
      sb.close().catch(() => {})
    }
    activeSandboxes.clear()
    sessionStores.clear()
  }
}
