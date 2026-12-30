import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, loadPiModeInstructions } from '../index.js'

function createMockCtx(cwd, { sandboxMode = 'workspace-write' } = {}) {
  const registered = new Map()
  const sections = []
  const disposers = []
  const sessionEvents = []
  let currentMode = sandboxMode
  const sandboxPolicy = {
    defaultMode: sandboxMode,
    resolve() {
      return { mode: currentMode, workspaceRoot: cwd }
    },
  }
  const ctx = {
    tools: {
      register(def) {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    },
    workingDirectory: {
      async ensure() {
        return cwd
      },
    },
    systemPrompt: {
      section(sec) {
        sections.push(sec)
        return () => {}
      },
    },
    get(key) {
      return key === 'sandboxPolicy' ? sandboxPolicy : undefined
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {}
    },
  }
  const session = {
    id: 'test-session',
    append(type, data) {
      sessionEvents.push({ type, data })
    },
  }
  return {
    ctx,
    registered,
    sections,
    session,
    sessionEvents,
    setMode(m) { currentMode = m },
    dispose: () => { for (const d of disposers) d() },
  }
}

test('synchronous apply registers all 7 Pi core tools + codemode with DSH UI presentationMeta and sub-call events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pi-mode-test-'))
  writeFileSync(join(dir, 'sample.txt'), 'alpha\nbeta\ngamma\n', 'utf8')
  const { ctx, registered, sections, session, sessionEvents, dispose } = createMockCtx(dir)

  try {
    // Must be synchronous (non-Promise) so Cordis seals tools before turn 1.
    const ret = apply(ctx)
    assert.equal(ret, undefined)

    const names = [...registered.keys()].sort()
    assert.deepEqual(names, ['bash', 'codemode', 'edit', 'find', 'grep', 'ls', 'read', 'write'])
    assert.equal(sections.length, 1)

    const exec = { callId: 'call-root-1', rootCallId: 'call-root-1', agent: { session } }

    // 1. Direct read + write + edit + grep + bash with presentationMeta
    const r1 = await registered.get('read').execute({ path: 'sample.txt' }, exec)
    assert.match(r1.text, /beta/)
    assert.equal(registered.get('read').output.presentationMeta({}, r1).path, join(dir, 'sample.txt'))

    const w1 = await registered.get('write').execute({ path: 'created.txt', content: 'line1\nline2\n' }, exec)
    const wMeta = registered.get('write').output.presentationMeta({}, w1)
    assert.equal(wMeta.operation, 'create')
    assert.equal(wMeta.path, join(dir, 'created.txt'))
    assert.equal(wMeta.diffs.length, 1)
    assert.equal(wMeta.diffs[0].oldText, null)
    assert.equal(wMeta.diffs[0].newText, 'line1\nline2\n')

    const e1 = await registered.get('edit').execute({
      path: 'sample.txt',
      edits: [{ oldText: 'beta', newText: 'BETA_2' }],
    }, exec)
    assert.equal(readFileSync(join(dir, 'sample.txt'), 'utf8'), 'alpha\nBETA_2\ngamma\n')
    const eMeta = registered.get('edit').output.presentationMeta({}, e1)
    assert.equal(eMeta.operation, 'edit')
    assert.equal(eMeta.path, join(dir, 'sample.txt'))
    assert.equal(eMeta.diffs.length, 1)
    assert.equal(eMeta.diffs[0].oldText, 'beta')
    assert.equal(eMeta.diffs[0].newText, 'BETA_2')

    const g1 = await registered.get('grep').execute({ pattern: 'BETA_2', path: '.' }, exec)
    assert.match(g1.text, /sample\.txt/)
    const gMeta = registered.get('grep').output.presentationMeta({}, g1)
    assert.equal(gMeta.shape, 'matches')
    assert.equal(gMeta.total, 1)

    const b1 = await registered.get('bash').execute({ description: 'Print and exit 3', command: 'echo hello && exit 3' }, exec)
    assert.match(b1.text, /hello/)
    assert.match(b1.text, /\n\[exit code: 3\]$/)
    const bMeta = registered.get('bash').output.presentationMeta({}, b1)
    assert.equal(bMeta.cwd, dir)

    // 2. Codemode: emits live tool/ptc-dispatch-start + tool/ptc-dispatch sub-calls, aggregates diffs & edit counts
    sessionEvents.length = 0
    const cm1 = await registered.get('codemode').execute({
      description: 'Read, run command, and edit sample',
      code: `
        const [rd, sh] = await Promise.allSettled([
          tools.read({ path: "sample.txt" }),
          tools.bash({ command: "echo hi; exit 5" }),
        ]);
        store("lastExit", sh.value.exit_code);
        await tools.edit({
          path: "sample.txt",
          edits: [
            { oldText: "alpha", newText: "ALPHA_1" },
            { oldText: "gamma", newText: "GAMMA_3" },
          ],
        });
        text("read=" + rd.value.trim().replace(/\\n/g, ",") + "|rc=" + sh.value.exit_code);
      `,
    }, exec)
    assert.match(cm1.text, /Script completed \(2 edits, 1 bash, 1 read\)/)
    assert.match(cm1.text, /read=alpha,BETA_2,gamma\|rc=5/)
    assert.equal(readFileSync(join(dir, 'sample.txt'), 'utf8'), 'ALPHA_1\nBETA_2\nGAMMA_3\n')

    const cmMeta = registered.get('codemode').output.presentationMeta({}, cm1)
    assert.equal(cmMeta.diffs.length, 2)
    assert.equal(cmMeta.stats.editHunks, 2)
    assert.equal(cmMeta.stats.bash, 1)

    const starts = sessionEvents.filter((e) => e.type === 'tool/ptc-dispatch-start')
    const ends = sessionEvents.filter((e) => e.type === 'tool/ptc-dispatch')
    assert.equal(starts.length, 3)
    assert.equal(ends.length, 3)
    const bashEnd = ends.find((e) => e.data.name === 'bash')
    assert.equal(bashEnd.data.meta.cwd, dir)
    assert.match(bashEnd.data.content[0].text, /\n\[exit code: 5\]$/)
    const editEnd = ends.find((e) => e.data.name === 'edit')
    assert.equal(editEnd.data.arguments.file_path, 'sample.txt')
    assert.equal(editEnd.data.meta.diffs.length, 2)

    // 3. Session store persistence across calls
    const cm2 = await registered.get('codemode').execute({
      code: 'text("saved=" + load("lastExit"));',
    }, exec)
    assert.match(cm2.text, /saved=5/)

    // 4. Error propagation: missing file throws in direct read and emits settled error sub-call in codemode
    await assert.rejects(
      () => registered.get('read').execute({ path: 'missing.txt' }, exec),
      /ENOENT/
    )
    sessionEvents.length = 0
    const cmErr = await registered.get('codemode').execute({
      code: 'try { await tools.read({ path: "missing.txt" }); text("UNEXPECTED"); } catch (e) { text("CAUGHT:" + e.message); }',
    }, exec)
    assert.match(cmErr.text, /CAUGHT:.*ENOENT/)
    assert.equal(sessionEvents.filter((e) => e.type === 'tool/ptc-dispatch' && e.data.isError === true).length, 1)
  } finally {
    dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enforces per-session read-only sandbox policy, abort signal, and output spill cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pi-mode-ro-'))
  writeFileSync(join(dir, 'a.txt'), 'hello\n', 'utf8')
  const { ctx, registered, session, setMode, dispose } = createMockCtx(dir, { sandboxMode: 'workspace-write' })
  let spillPath = null

  try {
    apply(ctx)
    const exec = { callId: 'call-ro-1', rootCallId: 'call-ro-1', agent: { session } }

    // Switch session dynamically to read-only (simulates UI permission switch).
    setMode('read-only')

    // Read-only lookups still work.
    const rd = await registered.get('read').execute({ path: 'a.txt' }, exec)
    assert.match(rd.text, /hello/)

    // Mutating direct tools are blocked.
    await assert.rejects(() => registered.get('write').execute({ path: 'b.txt', content: 'x' }, exec), /read-only/)
    await assert.rejects(() => registered.get('edit').execute({ path: 'a.txt', edits: [{ oldText: 'hello', newText: 'bye' }] }, exec), /read-only/)
    await assert.rejects(() => registered.get('bash').execute({ command: 'echo x' }, exec), /read-only/)

    // Mutating tools inside codemode are also blocked, while tools.read still succeeds.
    const cmRo = await registered.get('codemode').execute({
      code: `
        const content = await tools.read({ path: "a.txt" });
        let blocked = false;
        try { await tools.bash({ command: "echo x" }); } catch (e) { blocked = /read-only/.test(e.message); }
        text(content.trim() + "|blocked=" + blocked);
      `,
    }, exec)
    assert.match(cmRo.text, /hello\|blocked=true/)

    // Pre-aborted signal short-circuits cleanly without spawning a worker.
    const ac = new AbortController()
    ac.abort()
    const cmAbort = await registered.get('codemode').execute({ code: 'text("never");' }, { ...exec, signal: ac.signal })
    assert.match(cmAbort.text, /Aborted before start/)

    // Output spill cap via // @options:
    const cmSpill = await registered.get('codemode').execute({
      code: '// @options: {"max_output_tokens": 256}\ntext("A".repeat(4000));',
    }, exec)
    assert.match(cmSpill.text, /output truncated at 256 tokens/)
    const m = cmSpill.text.match(/saved to (\S+\.txt)/)
    assert.ok(m, 'expected spill path')
    spillPath = m[1]
    assert.equal(existsSync(spillPath), true)
    assert.equal(readFileSync(spillPath, 'utf8').length, 4000)

    // Dedicated AGENTS.pi-mode.md loading (respects DSH_HOME override).
    const prevDshHome = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = dir
      writeFileSync(join(dir, 'AGENTS.pi-mode.md'), '# Custom Pi Mode Rule\nDefault to codemode.', 'utf8')
      assert.match(loadPiModeInstructions(), /Custom Pi Mode Rule/)
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  } finally {
    if (spillPath && existsSync(spillPath)) unlinkSync(spillPath)
    dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
