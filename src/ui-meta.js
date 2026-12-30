import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

const MAX_DIFF_CAPTURE_BYTES = 2 * 1024 * 1024
const MAX_SUBCALL_TEXT_CHARS = 32_768

export function resolveToolPath(cwd, filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return ''
  return isAbsolute(filePath) ? filePath : resolve(cwd, filePath)
}

export function captureTextFile(absPath) {
  if (!absPath) return null
  try {
    const st = statSync(absPath)
    if (!st.isFile() || st.size > MAX_DIFF_CAPTURE_BYTES) return null
    return readFileSync(absPath, 'utf8')
  } catch {
    return null
  }
}

export function buildWriteDiffs(absPath, before, after) {
  if (!absPath || typeof after !== 'string') return []
  return [{ path: absPath, oldText: typeof before === 'string' ? before : null, newText: after }]
}

export function buildEditDiffs(absPath, args, before, after) {
  if (!absPath) return []
  if (Array.isArray(args?.edits) && args.edits.length > 0) {
    const hunks = []
    for (const item of args.edits) {
      if (!item || typeof item !== 'object') continue
      const oldText = typeof item.oldText === 'string'
        ? (item.oldText || null)
        : (typeof item.old_string === 'string' ? (item.old_string || null) : null)
      const newText = typeof item.newText === 'string'
        ? item.newText
        : (typeof item.new_string === 'string' ? item.new_string : null)
      if (newText !== null) hunks.push({ path: absPath, oldText, newText })
    }
    if (hunks.length > 0) return hunks
  }
  if (typeof args?.oldText === 'string' && typeof args?.newText === 'string') {
    return [{ path: absPath, oldText: args.oldText || null, newText: args.newText }]
  }
  if (typeof before === 'string' && typeof after === 'string' && before !== after) {
    return [{ path: absPath, oldText: before, newText: after }]
  }
  return []
}

/**
 * Append DSH's `[exit code: N]` marker for non-zero exits so `terminalCardModel`
 * renders a native TerminalBlock with an exit-code badge instead of raw text.
 */
export function formatBashTextWithExit(output, exitCode) {
  const text = String(output ?? '')
  if (typeof exitCode !== 'number' || exitCode === 0) return text
  if (/\n\[exit code: -?\d+\]$/.test(text)) return text
  if (text.length === 0) return `\n[exit code: ${exitCode}]`
  return text.endsWith('\n') ? `${text}[exit code: ${exitCode}]` : `${text}\n[exit code: ${exitCode}]`
}

export function conciseCommandLabel(command) {
  const first = String(command ?? '').split('\n').map((s) => s.trim()).find(Boolean) ?? ''
  return first.length > 80 ? `${first.slice(0, 77)}...` : first
}

/** Parse Pi's `grep` text output into DSH `searchCardModel` metadata. */
export function parseGrepSearchMeta(text, cwd) {
  if (!text || text.trim() === 'No matches found') {
    return { shape: 'matches', files: [], total: 0, truncated: false }
  }
  const byFile = new Map()
  let total = 0
  let truncated = false
  for (const rawLine of text.split('\n')) {
    if (!rawLine) continue
    if (/^\[(?:truncated|showing|output truncated|\d+ matches limit)/i.test(rawLine)) {
      truncated = true
      continue
    }
    const m = /^(.+?):(\d+):(.*)$/.exec(rawLine)
    if (!m) continue
    const [, rawPath, lineNumStr, lineText] = m
    const lineNumber = Number(lineNumStr)
    if (!Number.isInteger(lineNumber) || lineNumber < 1) continue
    const displayPath = isAbsolute(rawPath) && cwd ? (relative(cwd, rawPath) || rawPath) : rawPath
    let matches = byFile.get(displayPath)
    if (!matches) {
      matches = []
      byFile.set(displayPath, matches)
    }
    matches.push({ lineNumber, line: lineText })
    total += 1
  }
  if (total === 0) return null
  const files = []
  for (const [path, matches] of byFile) files.push({ path, matches })
  return { shape: 'matches', files, total, truncated }
}

/** Map Pi tool calls inside `codemode` to DSH-native UI wire names & argument shapes. */
export function buildSubCallUiPayload(toolName, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
  switch (toolName) {
    case 'edit': {
      const edits = Array.isArray(args.edits) ? args.edits : []
      const single = edits.length === 1 ? edits[0] : null
      return {
        name: 'edit',
        arguments: {
          ...(typeof args.path === 'string' ? { file_path: args.path, path: args.path } : {}),
          ...(single && typeof single.oldText === 'string' ? { old_string: single.oldText } : {}),
          ...(single && typeof single.newText === 'string' ? { new_string: single.newText } : {}),
          ...(edits.length > 0 ? { edits_count: edits.length } : {}),
        },
      }
    }
    case 'write':
      return {
        name: 'write',
        arguments: {
          ...(typeof args.path === 'string' ? { file_path: args.path, path: args.path } : {}),
          ...(typeof args.content === 'string' ? { content: args.content } : {}),
        },
      }
    case 'bash':
      return {
        name: 'bash',
        arguments: {
          command: String(args.command ?? ''),
          description: typeof args.description === 'string' && args.description.trim()
            ? args.description.trim()
            : conciseCommandLabel(args.command),
        },
      }
    case 'read':
      return {
        name: 'read',
        arguments: {
          ...(typeof args.path === 'string' ? { file_path: args.path, path: args.path } : {}),
          ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        },
      }
    case 'grep':
      return {
        name: 'grep',
        arguments: {
          pattern: String(args.pattern ?? ''),
          ...(typeof args.path === 'string' ? { path: args.path } : {}),
          ...(typeof args.glob === 'string' && args.glob.trim() ? { include: args.glob.trim() } : {}),
        },
      }
    case 'find':
      return {
        name: 'glob',
        arguments: {
          pattern: String(args.pattern ?? ''),
          ...(typeof args.path === 'string' ? { path: args.path } : {}),
        },
      }
    case 'ls':
    default:
      return {
        name: toolName,
        arguments: JSON.parse(JSON.stringify(args)),
      }
  }
}

export function formatSubCallActivity(stats) {
  if (!stats || typeof stats !== 'object') return ''
  const parts = []
  const push = (n, singular, plural) => {
    if (n > 0) parts.push(`${n} ${n === 1 ? singular : plural}`)
  }
  push(stats.editHunks || stats.edit, 'edit', 'edits')
  push(stats.write, 'write', 'writes')
  push(stats.bash, 'bash', 'bash')
  push(stats.read, 'read', 'reads')
  push(stats.grep, 'grep', 'greps')
  push(stats.find, 'find', 'finds')
  push(stats.ls, 'ls', 'ls')
  return parts.join(', ')
}

export function truncateSubCallText(text) {
  const s = String(text ?? '')
  return s.length <= MAX_SUBCALL_TEXT_CHARS
    ? s
    : `${s.slice(0, MAX_SUBCALL_TEXT_CHARS)}\n[truncated ${s.length - MAX_SUBCALL_TEXT_CHARS} chars]`
}

export function safeAppendSessionEvent(exec, type, data) {
  try {
    const append = exec?.agent?.session?.append
    if (typeof append === 'function' && exec?.callId) {
      append.call(exec.agent.session, type, data)
    }
  } catch {
    // UI telemetry must never interrupt tool execution.
  }
}
