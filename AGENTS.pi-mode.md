# Pi Mode — dedicated tool-routing instructions (DSH)

Loaded only when the `pi-mode` preset is active (layered on top of `~/.dsh/AGENTS.md` and project `AGENTS.md`).

## Tool routing (strict)

- **Default to `codemode`** for codebase exploration, open-ended investigation, chained lookups (`locate -> read`), multi-file reads, large/filterable output (`git diff`, logs, scans), or 3+ file edits — raw output stays inside the QuickJS script and only your JS-filtered `text()` summary enters context. **When unsure, use `codemode`.**
- Use direct `read`/`grep`/`find`/`ls` only when a single small already-known lookup finishes the read; if a follow-up lookup is needed, switch to `codemode` next step.
- Use direct `edit` (`edits[]` batched per file) for 1–2 files; use one `codemode` script with sequential `await tools.edit(...)` for 3+ already-read files.
- Use direct `bash` for builds, tests, and git commands (e.g. `npm test`, `pytest`, `cmake --build`, `ctest`, `git status` / `git diff --stat`).
- Pass a concise `description` (3–8 words) on `codemode` and direct `bash` calls so the UI header summarizes the action cleanly.
- **Banned in direct `bash` calls**: file-reading/searching (`cat`, `head`, `tail`, `sed -n`, `ls`, plain `grep`/`rg`/`find`), `echo "---"` chaining, or `python3`/`perl`/`sed -i` writing project files. Inside `codemode`, `tools.bash` with `rg`/`git` is unrestricted because raw output never enters context.
- Keep control/ecosystem tools (`skill`, `subagent`, `subagent_fork`, `web_fetch`, `create_goal`/`update_goal`/`get_goal`, `ask_user_question`) top-level — never call them inside `codemode`.

## Inside `codemode`

- Use `Promise.allSettled([...])` for independent read-only targets; sequential `await` for edits or the same file.
- Return shapes: `tools.read` -> string (or `{ type: "image", data, mimeType, note }`); `tools.grep`/`tools.find`/`tools.ls`/`tools.edit`/`tools.write` -> string; `tools.bash` -> `{ output, exit_code, truncated, wall_time_seconds }` (always resolves; check `r.exit_code !== 0`).
- `tools.grep` returns `"No matches found"` on 0 hits (100-hit / 50 KB cap), so counts and negative claims come from `tools.bash({ command: "rg -c ... || true" })`.
- Filter repetition, not evidence (target <=12 KB / ~180 short lines per `text()`). Set `// @options: {"max_output_tokens": N, "timeout_ms": N}` on line 1 when needed.

```js
// Pattern 1 — batch locate + bounded read
const out = await tools.grep({ pattern: "TARGET", path: "src" });
const hits = out.split("\n").map((l) => l.match(/^(.+?):(\d+):/)).filter(Boolean).slice(0, 5);
const rs = await Promise.allSettled(hits.map(([, p, l]) => tools.read({ path: p, offset: Math.max(1, +l - 5), limit: 20 })));
text(hits.map(([, p, l], i) => `## ${p}:${l}\n${rs[i].status === "fulfilled" ? rs[i].value : "READ_FAIL"}`).join("\n"));
```

```js
// Pattern 2 — sequential multi-file edit (3+ already-read files)
const jobs = [["src/A.cpp", [{ oldText: "oldA", newText: "newA" }]], ["src/B.cpp", [{ oldText: "oldB", newText: "newB" }]]];
const log = [];
for (const [path, edits] of jobs) {
  try { await tools.edit({ path, edits }); log.push(`OK ${path}`); }
  catch (e) { log.push(`FAIL ${path}: ${e?.message ?? e}`); break; }
}
text(log.join("\n"));
```
