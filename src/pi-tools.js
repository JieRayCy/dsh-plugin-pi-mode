import { randomUUID } from 'node:crypto'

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

export function registerPiCoreTools(ctx, runtime) {
  const sampleTools = createPiCoreToolSet(runtime.piAgent, process.cwd())
  const disposers = []

  for (const toolName of PI_CORE_TOOL_NAMES) {
    const sample = sampleTools[toolName]
    const schema = sanitizeJsonSchema(sample.parameters)

    const dispose = ctx.tools.register({
      name: sample.name,
      description: sample.description,
      parameters: schema,
      output: TEXT_OUTPUT_SPEC,
      async execute(args, exec) {
        if (MUTATING_TOOLS.has(toolName) && isReadOnlyMode(ctx, exec)) {
          throw new Error(`${toolName} is blocked while sandbox mode is read-only.`)
        }
        const cwd = await resolveExecCwd(ctx, exec)
        const tool = createPiTool(runtime.piAgent, toolName, cwd)
        const callId = exec?.callId ?? randomUUID()
        const result = await tool.execute(callId, args ?? {}, exec?.signal)
        const text = extractPiResultText(result)
        if (result?.isError) {
          // Bash reports non-zero exit with isError=true; preserve full output text cleanly.
          if (toolName === 'bash') return { text }
          throw new Error(text || `${toolName} failed`)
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
