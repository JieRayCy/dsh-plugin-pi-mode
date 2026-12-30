import { randomUUID } from 'node:crypto'
import {
  buildEditDiffs,
  buildWriteDiffs,
  captureTextFile,
  formatBashTextWithExit,
  parseGrepSearchMeta,
  resolveToolPath,
} from './ui-meta.js'

export const PI_CORE_TOOL_NAMES = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']
const MUTATING_TOOLS = new Set(['write', 'edit', 'bash'])

export function sanitizeJsonSchema(schema) {
  return JSON.parse(JSON.stringify(schema))
}

export function extractPiResultText(result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  const blocks = Array.isArray(result.content) ? result.content : []
  const parts = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text)
    } else if (b.type === 'image') {
      parts.push(`[image: ${b.mimeType ?? 'image/*'}, ${b.data ? b.data.length : 0} base64 chars]`)
    }
  }
  return parts.join('\n')
}

export function extractBashExitCode(result) {
  const sc = result?.structuredContent
  if (sc && typeof sc === 'object' && typeof sc.exit_code === 'number') {
    return sc.exit_code
  }
  return result?.isError ? 1 : 0
}

const PI_TOOL_FACTORIES = {
  read: (piAgent, cwd) => piAgent.createReadTool(cwd),
  write: (piAgent, cwd) => piAgent.createWriteTool(cwd),
  edit: (piAgent, cwd) => piAgent.createEditTool(cwd),
  bash: (piAgent, cwd) => piAgent.createBashTool(cwd),
  grep: (piAgent, cwd) => piAgent.createGrepTool(cwd),
  find: (piAgent, cwd) => piAgent.createFindTool(cwd),
  ls: (piAgent, cwd) => piAgent.createLsTool(cwd),
}

export function createPiTool(piAgent, toolName, cwd) {
  const factory = PI_TOOL_FACTORIES[toolName]
  if (!factory) throw new Error(`Unknown Pi core tool: ${toolName}`)
  return factory(piAgent, cwd)
}

export function createPiCoreToolSet(piAgent, cwd) {
  const out = {}
  for (const name of PI_CORE_TOOL_NAMES) out[name] = createPiTool(piAgent, name, cwd)
  return out
}

export async function resolveExecCwd(ctx, exec) {
  if (exec?.agent !== undefined && ctx.workingDirectory?.ensure) {
    const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    if (cwd) return cwd
  }
  return process.cwd()
}

export function isReadOnlyMode(ctx, exec) {
  try {
    const sp = ctx.get?.('sandboxPolicy')
    if (!sp) return false
    if (typeof sp.resolve === 'function') {
      const session = exec?.agent?.session
      const policy = sp.resolve(session !== undefined ? { session } : {})
      return policy?.mode === 'read-only'
    }
    return sp.defaultMode === 'read-only' || sp.mode === 'read-only'
  } catch {
    return false
  }
}

export const TEXT_OUTPUT_SPEC = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
    },
    required: ['text'],
  },
  render: (_args, value) => [
    { type: 'text', text: String(value && value.text !== undefined ? value.text : '') },
  ],
}

const DIFF_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string' },
    oldText: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    newText: { type: 'string' },
  },
  required: ['path', 'oldText', 'newText'],
}

function buildOutputSpec(toolName) {
  if (toolName === 'bash') {
    return {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          cwd: { type: 'string' },
          exitCode: { type: 'number' },
        },
        required: ['text', 'cwd', 'exitCode'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      presentationMeta: (_args, value) => (value?.cwd ? { cwd: value.cwd } : {}),
    }
  }
  if (toolName === 'edit' || toolName === 'write') {
    return {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          operation: { type: 'string' },
          path: { type: 'string' },
          editCount: { type: 'number' },
          diffs: { type: 'array', items: DIFF_ITEM_SCHEMA },
        },
        required: ['text', 'operation', 'path', 'diffs'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      presentationMeta: (_args, value) => ({
        operation: value?.operation,
        path: value?.path,
        diffs: Array.isArray(value?.diffs) ? value.diffs : [],
      }),
    }
  }
  if (toolName === 'read') {
    return {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['text', 'path'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      presentationMeta: (_args, value) => (value?.path ? { path: value.path } : {}),
    }
  }
  if (toolName === 'grep') {
    return {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      presentationMeta: (_args, value) => value?.searchMeta ?? {},
    }
  }
  return TEXT_OUTPUT_SPEC
}

function enrichToolParameters(toolName, rawSchema) {
  const schema = sanitizeJsonSchema(rawSchema)
  if (toolName === 'bash' && schema && typeof schema.properties === 'object') {
    schema.properties = {
      description: {
        type: 'string',
        description: 'Concise 3-8 word summary of what this command does (shown in the UI header).',
      },
      ...schema.properties,
    }
  }
  return schema
}

export function registerPiCoreTools(ctx, runtime) {
  const sampleTools = createPiCoreToolSet(runtime.piAgent, process.cwd())
  const disposers = []

  for (const toolName of PI_CORE_TOOL_NAMES) {
    const sample = sampleTools[toolName]
    const schema = enrichToolParameters(toolName, sample.parameters)
    const output = buildOutputSpec(toolName)

    const dispose = ctx.tools.register({
      name: sample.name,
      description: sample.description,
      parameters: schema,
      output,
      async execute(args, exec) {
        if (MUTATING_TOOLS.has(toolName) && isReadOnlyMode(ctx, exec)) {
          throw new Error(`${toolName} is blocked while sandbox mode is read-only.`)
        }
        const cwd = await resolveExecCwd(ctx, exec)
        const tool = createPiTool(runtime.piAgent, toolName, cwd)
        const callId = exec?.callId ?? randomUUID()
        const inputArgs = args ?? {}

        if (toolName === 'bash') {
          const { description: _desc, ...piBashArgs } = inputArgs
          const result = await tool.execute(callId, piBashArgs, exec?.signal)
          const rawText = extractPiResultText(result)
          const exitCode = extractBashExitCode(result)
          return {
            text: formatBashTextWithExit(rawText, exitCode),
            cwd,
            exitCode,
          }
        }

        if (toolName === 'edit' || toolName === 'write') {
          const absPath = resolveToolPath(cwd, inputArgs.path)
          const before = captureTextFile(absPath)
          const result = await tool.execute(callId, inputArgs, exec?.signal)
          const text = extractPiResultText(result)
          if (result?.isError) {
            throw new Error(text || `${toolName} failed`)
          }
          const after = captureTextFile(absPath)
          const diffs = toolName === 'write'
            ? buildWriteDiffs(absPath, before, after ?? String(inputArgs.content ?? ''))
            : buildEditDiffs(absPath, inputArgs, before, after)
          const operation = toolName === 'write'
            ? (before === null ? 'create' : 'overwrite')
            : 'edit'
          return {
            text,
            operation,
            path: absPath,
            editCount: Math.max(1, diffs.length),
            diffs,
          }
        }

        const result = await tool.execute(callId, inputArgs, exec?.signal)
        const text = extractPiResultText(result)
        if (result?.isError) {
          throw new Error(text || `${toolName} failed`)
        }

        if (toolName === 'read') {
          return { text, path: resolveToolPath(cwd, inputArgs.path) }
        }
        if (toolName === 'grep') {
          const searchMeta = parseGrepSearchMeta(text, cwd)
          return searchMeta ? { text, searchMeta } : { text }
        }
        return { text }
      },
    })
    disposers.push(dispose)
  }

  return () => {
    for (const d of disposers) {
      try { d() } catch {}
    }
  }
}
