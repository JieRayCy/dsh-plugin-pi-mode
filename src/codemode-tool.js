import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PI_CORE_TOOL_NAMES,
  createPiCoreToolSet,
  extractBashExitCode,
  extractPiResultText,
  isReadOnlyMode,
  resolveExecCwd,
  sanitizeJsonSchema,
} from './pi-tools.js'
import {
  buildEditDiffs,
  buildSubCallUiPayload,
  buildWriteDiffs,
  captureTextFile,
  formatBashTextWithExit,
  formatSubCallActivity,
  parseGrepSearchMeta,
  resolveToolPath,
  safeAppendSessionEvent,
  truncateSubCallText,
} from './ui-meta.js'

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
    description: {
      type: 'string',
      description: 'Concise 3-8 word summary of what this script does (shown in the UI header).',
    },
    code: {
      type: 'string',
      description: 'Raw JavaScript source to execute inside QuickJS codemode sandbox.',
    },
  },
  required: ['code'],
}

const CODEMODE_OUTPUT_SPEC = {
  schema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      text: { type: 'string' },
    },
    required: ['text'],
  },
  render: (_args, value) => [
    { type: 'text', text: String(value && value.text !== undefined ? value.text : '') },
  ],
  presentationMeta: (_args, value) => {
    const meta = {}
    if (Array.isArray(value?.diffs) && value.diffs.length > 0) meta.diffs = value.diffs
    if (value?.stats) meta.stats = value.stats
    return meta
  },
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

function createEmptyStats() {
  return { read: 0, write: 0, edit: 0, editHunks: 0, bash: 0, grep: 0, find: 0, ls: 0 }
}

function buildSandboxTools(ctx, runtime, cwd, exec, tracker) {
  const toolSet = createPiCoreToolSet(runtime.piAgent, cwd)
  const sandboxTools = []
  let subCallSeq = 0

  for (const name of PI_CORE_TOOL_NAMES) {
    const tool = toolSet[name]
    sandboxTools.push({
      name: tool.name,
      description: tool.description,
      inputSchema: sanitizeJsonSchema(tool.parameters),
      async execute(args) {
        const inputArgs = args && typeof args === 'object' ? args : {}
        const subCallId = exec?.callId ? `${String(exec.callId)}:pi:${++subCallSeq}` : randomUUID()
        const rootCallId = exec?.rootCallId ?? exec?.callId
        const ui = buildSubCallUiPayload(name, inputArgs)

        safeAppendSessionEvent(exec, 'tool/ptc-dispatch-start', {
          rootCallId,
          parentCallId: exec?.callId,
          subCallId,
          name: ui.name,
          arguments: ui.arguments,
        })

        let absPath = ''
        let before = null
        if (name === 'edit' || name === 'write' || name === 'read') {
          absPath = resolveToolPath(cwd, inputArgs.path)
          if (name === 'edit' || name === 'write') before = captureTextFile(absPath)
        }

        try {
          if (MUTATING_TOOLS.has(name) && isReadOnlyMode(ctx, exec)) {
            throw new Error(`${name} is blocked while sandbox mode is read-only.`)
          }

          const piArgs = name === 'bash'
            ? (({ description: _desc, ...rest }) => rest)(inputArgs)
            : inputArgs
          const res = await tool.execute(subCallId, piArgs, exec?.signal)
          const scriptValue = adaptPiToolResultForScript(name, res)

          if (Object.hasOwn(tracker.stats, name)) tracker.stats[name] += 1

          let meta
          let uiText = ''
          if (name === 'bash') {
            const exitCode = extractBashExitCode(res)
            uiText = formatBashTextWithExit(scriptValue.output, exitCode)
            meta = { cwd }
          } else if (name === 'edit' || name === 'write') {
            const after = captureTextFile(absPath)
            const diffs = name === 'write'
              ? buildWriteDiffs(absPath, before, after ?? String(inputArgs.content ?? ''))
              : buildEditDiffs(absPath, inputArgs, before, after)
            if (name === 'edit') tracker.stats.editHunks += Math.max(1, diffs.length)
            for (const d of diffs) tracker.diffs.push(d)
            meta = {
              operation: name === 'write' ? (before === null ? 'create' : 'overwrite') : 'edit',
              path: absPath,
              diffs,
            }
            uiText = typeof scriptValue === 'string' ? scriptValue : ''
          } else if (name === 'read') {
            meta = absPath ? { path: absPath } : undefined
            uiText = typeof scriptValue === 'string' ? scriptValue : '[image]'
          } else if (name === 'grep') {
            uiText = typeof scriptValue === 'string' ? scriptValue : ''
            meta = parseGrepSearchMeta(uiText, cwd) ?? undefined
          } else {
            uiText = typeof scriptValue === 'string' ? scriptValue : ''
          }

          safeAppendSessionEvent(exec, 'tool/ptc-dispatch', {
            rootCallId,
            parentCallId: exec?.callId,
            subCallId,
            name: ui.name,
            arguments: ui.arguments,
            isError: false,
            content: [{ type: 'text', text: truncateSubCallText(uiText) }],
            ...(meta !== undefined ? { meta } : {}),
          })

          return scriptValue
        } catch (err) {
          const msg = err?.message ?? String(err)
          safeAppendSessionEvent(exec, 'tool/ptc-dispatch', {
            rootCallId,
            parentCallId: exec?.callId,
            subCallId,
            name: ui.name,
            arguments: ui.arguments,
            isError: true,
            content: [{ type: 'text', text: truncateSubCallText(msg) }],
          })
          throw err
        }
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
    output: CODEMODE_OUTPUT_SPEC,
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

      const tracker = { stats: createEmptyStats(), diffs: [] }
      const sandboxTools = buildSandboxTools(ctx, runtime, cwd, exec, tracker)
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
      const activity = formatSubCallActivity(tracker.stats)
      const headerSuffix = activity ? ` (${activity})` : ''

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
          text: `Script completed${headerSuffix}\nWall time ${wallSec} seconds\nOutput:\n${boundedOutput}`,
          diffs: tracker.diffs,
          stats: tracker.stats,
        }
      }

      const errMsg = result?.error
        ? `${result.error.name ?? result.error.kind ?? 'Error'}: ${result.error.message ?? String(result.error)}`
        : 'Unknown codemode error'
      return {
        text: `Script failed${headerSuffix}\nWall time ${wallSec} seconds\nOutput:\n${boundedOutput}\n\nScript error:\n${errMsg}`,
        diffs: tracker.diffs,
        stats: tracker.stats,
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
