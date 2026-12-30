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
  return {
    ctx,
    registered,
    sections,
    setMode(m) { currentMode = m },
    dispose: () => { for (const d of disposers) d() },
  }
}

test('synchronous apply registers all 7 Pi core tools + codemode and runs end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pi-mode-test-'))
  writeFileSync(join(dir, 'sample.txt'), 'alpha\nbeta\ngamma\n', 'utf8')
  const { ctx, registered, sections, dispose } = createMockCtx(dir)

  try {
    // Must be synchronous (non-Promise) so Cordis seals tools before turn 1.
    const ret = apply(ctx)
    assert.equal(ret, undefined)

    const names = [...registered.keys()].sort()
    assert.deepEqual(names, ['bash', 'codemode', 'edit', 'find', 'grep', 'ls', 'read', 'write'])
    assert.equal(sections.length, 1)

    const exec = { agent: { session: { id: 'test-session' } } }

    // 1. Direct read + edit + grep + bash
    const r1 = await registered.get('read').execute({ path: 'sample.txt' }, exec)
    assert.match(r1.text, /beta/)

    await registered.get('edit').execute({
      path: 'sample.txt',
      edits: [{ oldText: 'beta', newText: 'BETA_2' }],
    }, exec)
    assert.equal(readFileSync(join(dir, 'sample.txt'), 'utf8'), 'alpha\nBETA_2\ngamma\n')

    const g1 = await registered.get('grep').execute({ pattern: 'BETA_2', path: '.' }, exec)
    assert.match(g1.text, /sample\.txt/)
    const b1 = await registered.get('bash').execute({ command: 'echo hello && exit 3' }, exec)
    assert.match(b1.text, /hello/)

    // 2. Codemode: Promise.allSettled + tools.bash exit_code + tools.edit + store/load
    const cm1 = await registered.get('codemode').execute({
      code: `
        const [rd, sh] = await Promise.allSettled([
          tools.read({ path: "sample.txt" }),
          tools.bash({ command: "echo hi; exit 5" }),
        ]);
        store("lastExit", sh.value.exit_code);
        await tools.edit({ path: "sample.txt", edits: [{ oldText: "gamma", newText: "GAMMA_3" }] });
        text("read=" + rd.value.trim().replace(/\\n/g, ",") + "|rc=" + sh.value.exit_code);
      `,
    }, exec)
    assert.match(cm1.text, /Script completed/)
    assert.match(cm1.text, /read=alpha,BETA_2,gamma\|rc=5/)
    assert.equal(readFileSync(join(dir, 'sample.txt'), 'utf8'), 'alpha\nBETA_2\nGAMMA_3\n')

    // 3. Session store persistence across calls
    const cm2 = await registered.get('codemode').execute({
      code: 'text("saved=" + load("lastExit"));',
    }, exec)
    assert.match(cm2.text, /saved=5/)

    // 4. Error propagation: missing file throws in direct read and is catchable inside codemode
    await assert.rejects(
      () => registered.get('read').execute({ path: 'missing.txt' }, exec),
      /ENOENT/
    )
    const cmErr = await registered.get('codemode').execute({
      code: 'try { await tools.read({ path: "missing.txt" }); text("UNEXPECTED"); } catch (e) { text("CAUGHT:" + e.message); }',
    }, exec)
    assert.match(cmErr.text, /CAUGHT:.*ENOENT/)
  } finally {
    dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enforces per-session read-only sandbox policy, abort signal, and output spill cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pi-mode-ro-'))
  writeFileSync(join(dir, 'a.txt'), 'hello\n', 'utf8')
  const { ctx, registered, setMode, dispose } = createMockCtx(dir, { sandboxMode: 'workspace-write' })
  let spillPath = null

  try {
    apply(ctx)
    const exec = { agent: { session: { id: 'ro-session' } } }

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
