# dsh-plugin-pi-mode

[中文说明](./README.zh-CN.md)

Adds a **Pi Mode (`pi-mode`)** preset to [DeepSeek Harness (`dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh): integrates Pi's core tools and QuickJS WASM `codemode` **in-process via ESM** (no ACP bridge, no DSH `run_code` PTC subprocesses), while keeping DSH's agent loop, Web UI, skills, subagents, plan mode, compaction, web tools, and goal system intact.

## Features

- **Pi Core Tools** (`@earendil-works/pi-coding-agent`): `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, honoring per-session `workingDirectory` and `read-only` sandbox policy.
- **QuickJS WASM `codemode`** (`@earendil-works/pi-codemode`): 128 MB isolated Worker (~0.1s startup), `tools.*`, `Promise.allSettled`, `text()`, LRU `store()`/`load()`, `// @options:`, abort handling, and temp-file spill cap.
- **Native DSH Web UI**: renders `bash` as `TerminalBlock` (`cwd` + exit badge), `edit`/`write` as `DiffBlock` (`path` + hunks), `grep` as `SearchBlock`; streams live `codemode` sub-calls into DSH's tool tree, aggregates multi-file diffs on the root card, and prints tool/edit counts (e.g. `Script completed (3 edits, 1 bash)`).
- **Preset-Isolated [AGENTS.pi-mode.md](./AGENTS.pi-mode.md)**: bundled and live-reloaded from `$DSH_HOME/AGENTS.pi-mode.md` **only when `pi-mode` is active** — never injected into `standard`, `ptc`, or other presets.

## Quick Start

Requires Node.js `>= 20`, `dsh` `0.4.x`, and globally installed `@earendil-works/pi-coding-agent` (override lookup via `PI_CODING_AGENT_PATH`).

```bash
git clone https://github.com/JieRayCy/dsh-plugin-pi-mode.git
dsh plugin --profile web add link:/path/to/dsh-plugin-pi-mode
dsh web --dump-config | grep -A 8 "id: preset-pi-mode"
```

Restart DSH and select **Pi Mode**. To customize its dedicated prompt (hot-reloaded by `mtime`, `pi-mode` only):

```bash
cp /path/to/dsh-plugin-pi-mode/AGENTS.pi-mode.md "${DSH_HOME:-$HOME/.dsh}/AGENTS.pi-mode.md"
```

> Dedicated routing rules in [AGENTS.pi-mode.md](./AGENTS.pi-mode.md) lift `codemode` adoption on reasoning models from 0% to **100%**.

## Benchmarks (Sanitized)

Evaluated on a production C++/Qt5 desktop codebase (~830 `.h`/`.cpp` files, ~7 MB). All repo/file identifiers and endpoints are anonymized.

### Overall Scorecard (100 pts)

Weights: **Quality 35** · **Coding Speed 30** · **Review Depth 20** · **Context Economy 15**

- **🏆 `dsh pi-mode` — `94 / 100`** (`33` + `30` + `17` + `14`) — Best overall: **37%–44% faster** coding than `standard`, 100% review precision (0 FP), lowest context usage, most exclusive/diff bugs.
- **🥈 `dsh standard` — `84 / 100`** (`35` + `19` + `20` + `10`) — Fastest single-pass deep reviewer (4 P1s, 0 FP), slower & heavier context on coding. Complements `pi-mode` well.
- **🥉 `pi` CLI (tuned) — `81 / 100`** (`33` + `24` + `16` + `8`) — Solid baseline (0 FP), ~2× larger Turn-1 prompt, no DSH Web UI ecosystem.
- **`dsh ptc-fast` — `52 / 100`** — 2.1× slower coding (forced TS wrapper inflates reasoning ~2.5×); deprecated.
- **`dsh ptc` — `28 / 100`** — 50 KB+ tool schema bloat; timed out (480s).

> **Recommendation:** Use **`dsh pi-mode`** daily. For critical releases, cross-check with **`dsh pi-mode` + `dsh standard`** (0 FP; combined recall jumps from ~53% to **87%**, 13/15 verified bugs).

### 1. Multi-File Bugfix + Unit Tests (Git Sandbox, `DeepSeek V4.1 Flash`, `thinking: high`)

Pure execution up to first green `build + test`, normalized at median `106.2 tok/s`, graded with hidden ground-truth tests & diff-only static audit:

| Mode | Pure Steps (Same-Window / Avg) | Pure Output (Same-Window / Avg) | Norm. Pure Time | Turn-1 / Fresh Input (Avg) | Quality (Hidden GT / Audit) |
|---|---:|---:|---:|---:|---|
| **`dsh pi-mode`** | **23** / **17.5** | **16.5k** / **14.0k** | **155.7s** / **131.7s** | **9.3k** / **113.9k** | **PASS / +0** (2/2) |
| `pi` CLI (tuned) | **20** / 17.3 | 22.1k / 17.4k | 208.3s / 163.4s | 17.1k / 106.7k | **PASS / +0** (3/3) |
| `dsh standard` | 37 / 28.5 | 29.6k / 22.3k | 278.9s / 210.1s | 10.9k / 197.0k | **PASS / +0** (2/2) |
| `dsh ptc-fast` | 39 | 29.9k | 281.1s | 11.0k / 165.7k | PASS / +0 (1/1) |
| `dsh ptc` | 44+ | timeout (480s) | — | >20k / — | timeout |

### 2. Untimed Deep Code Review (Live Repo, `DeepSeek V4 Flash Max 1M`, `thinking: high`)

11-file uncommitted diff + 10 core transport/session/serializer files (~2.4k LOC), full tools, no timeout, all 16 deduplicated findings verified line-by-line against source:

| Mode | Steps | Output (Norm. @214.1 tok/s) | Wall | Turn-1 / Fresh Input | True Bugs / Reported (Precision) | P1 / P2 / P3 / FP | Exclusive / Diff Hits |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`dsh standard`** | **59** | **122.0k** (**569.9s**) | **556.9s** | 11.1k / 333.1k | **8 / 8 (100%)** | **4 / 4 / 0 / 0** | 2 / 0 |
| **`dsh pi-mode`** | 115 | 125.5k (586.2s) | 589.0s | **8.8k** / **259.6k** | **8 / 8 (100%)** | 2 / 6 / 0 / 0 | **3 / 2** |
| `pi` CLI (tuned) | 148 | 133.2k (622.0s) | 648.1s | 17.6k / 309.5k | 8 / 9 (88.9%) | 3 / 5 / 1 / 0 | 2 / 1 |

## Test & License

```bash
npm run check && npm test
```

[MIT](./LICENSE)
