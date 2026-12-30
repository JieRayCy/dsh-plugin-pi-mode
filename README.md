# dsh-plugin-pi-mode

[中文说明](./README.zh-CN.md)

A **Pi Mode (`pi-mode`)** preset plugin for [DeepSeek Harness (`dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh).

Instead of using DSH's built-in `run_code` PTC runtime (TypeScript + persistent `bwrap`/Node subprocesses) or ACP bridging, `dsh-plugin-pi-mode` integrates Pi's native coding tools and QuickJS WASM `codemode` **in-process via ESM**, while keeping DSH's own agent loop, session storage, Web UI, skills, subagents, plan mode, compaction, web tools, and goal system completely intact.

## Highlights

- **In-process Pi Core Tools** (from `@earendil-works/pi-coding-agent`): exposes `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls` as native top-level DSH tools, honoring per-session `workingDirectory` and dynamic `sandboxPolicy` (`read-only` enforcement).
- **Native DSH Web UI Cards & Live Sub-Calls**: attaches DSH `presentationMeta` to `bash` (`cwd` + exit-code marker -> native `TerminalBlock`), `edit`/`write` (`path` + `diffs` -> native `DiffBlock`), `read` (`path` link), and `grep` (`SearchBlock`). Calls made inside `codemode` stream live `tool/ptc-dispatch-start` / `tool/ptc-dispatch` sub-calls into DSH's tool tree, aggregate all `diffs` onto the root `codemode` card, and show explicit edit/tool counts in the execution header (e.g. `Script completed (3 edits, 1 bash)`).
- **In-process QuickJS WASM `codemode`** (from `@earendil-works/pi-codemode`): runs JavaScript inside a 128 MB QuickJS WASM Worker (~0.1s startup, zero persistent `bwrap` processes) with `tools.read`/`write`/`edit`/`bash`/`grep`/`find`/`ls`, `Promise.allSettled`, `text()`, LRU session `store()`/`load()`, `// @options:` (`max_output_tokens` / `timeout_ms`), abort signal handling, and temp-file spill capping.
- **Dedicated Preset-Isolated `AGENTS.pi-mode.md`**: ships with [AGENTS.pi-mode.md](./AGENTS.pi-mode.md) and live-reloads `$DSH_HOME/AGENTS.pi-mode.md` (by `mtime`, falling back to the bundled copy) **only when `pi-mode` is active**. Other presets (`standard`, `ptc`, `ptc-fast`, `minimal`, `cordis`, `chat`) never load it.
- **Full DSH Ecosystem Preserved**: keeps DSH's `AGENTS.md` chain, `skill`, `subagent`, `subagent_fork`, `plan-mode`, `compaction`, `web`, `goal`, `document`, Web UI, and third-party plugins untouched.

## Architecture

```text
DSH Agent Loop (unchanged)
└── Preset: pi-mode (isolated Cordis preset scope)
    ├── Pi Core Tools (in-process ESM): read, write, edit, bash, grep, find, ls
    ├── Pi Codemode (QuickJS WASM Worker): codemode -> tools.*
    ├── System Prompt Section (tools:pi-mode): $DSH_HOME/AGENTS.pi-mode.md -> fallback ./AGENTS.pi-mode.md
    └── DSH Ecosystem: AGENTS.md, skill, subagent, plan-mode, compaction, web, goal, ...
```

## Prerequisites

- Node.js `>= 20`
- DeepSeek Harness (`dsh`) `0.4.x`
- `@earendil-works/pi-coding-agent` installed globally (auto-discovered under `~/.npm-global/lib/node_modules`, `/usr/local/lib/node_modules`, or `/usr/lib/node_modules`; override via `PI_CODING_AGENT_PATH`).

## Installation

### 1. Clone and link into DSH

```bash
git clone https://github.com/JieRayCy/dsh-plugin-pi-mode.git
dsh plugin --profile web add link:/path/to/dsh-plugin-pi-mode
```

Verify registration:

```bash
dsh web --dump-config | grep -A 8 "id: preset-pi-mode"
```

Restart your DSH service (e.g., `systemctl --user restart dsh-web.service`) and select **Pi Mode** in the preset switcher.

### 2. Optional: Customize `AGENTS.pi-mode.md`

The plugin bundles [AGENTS.pi-mode.md](./AGENTS.pi-mode.md) out of the box. To customize Pi Mode's tool-routing instructions without modifying the plugin directory, copy it to your DSH home:

```bash
cp /path/to/dsh-plugin-pi-mode/AGENTS.pi-mode.md "${DSH_HOME:-$HOME/.dsh}/AGENTS.pi-mode.md"
```

Changes are picked up automatically on the next turn (via `mtime` check) without restarting DSH.

> **Preset isolation guarantee:** `dsh-agent-instructions` only loads exact `AGENTS.md` / `CLAUDE.md` filenames, and `dsh-plugin-pi-mode` is mounted exclusively inside `preset-pi-mode`. `AGENTS.pi-mode.md` is never injected into `standard`, `ptc`, `ptc-fast`, or any other preset.

> **Why dedicated `AGENTS.pi-mode.md` matters:** In our experiments with reasoning models, soft suggestions to use `codemode` resulted in 0% `codemode` adoption (falling back to 50+ sequential shell calls). With the strict routing rules and patterns in [AGENTS.pi-mode.md](./AGENTS.pi-mode.md), `codemode` activation jumped to **100%** across both coding and review benchmarks.

## Benchmarks (Sanitized Real-World Evaluations)

All benchmarks were executed on a production C++/Qt5 desktop codebase (~830 `.h`/`.cpp` files, ~7 MB source). Repository names, file names, commit hashes, and endpoint details have been anonymized; all measurements are raw, unedited results from controlled runs.

### Overall Scorecard (100-Point Weighted Rating)

Weighted across **Quality & Accuracy (35)** + **Coding Efficiency (30)** + **Review Efficiency & Depth (20)** + **Context Economy (15)**:

- **🏆 `dsh pi-mode` (this plugin) — `94 / 100`** (`Quality 33/35` · `Coding 30/30` · `Review 17/20` · `Context 14/15`)
  - **Best overall.** 37%–44% faster than `dsh standard` on coding tasks, 100% review precision (8/8 true bugs, 0 false positives), lowest context overhead (smallest Turn-1 and lowest Fresh Input in review), and most exclusive / diff-regression findings.
- **🥈 `dsh standard` — `84 / 100`** (`Quality 35/35` · `Coding 19/30` · `Review 20/20` · `Context 10/15`)
  - **Best single-pass deep reviewer.** Fastest on read-heavy code review (556.9s, 4 P1 bugs, 0 false positives), but noticeably slower and heavier in Fresh Input on everyday coding/editing tasks. Highly complementary with `pi-mode` for cross-checking critical releases.
- **🥉 `pi` CLI (tuned) — `81 / 100`** (`Quality 33/35` · `Coding 24/30` · `Review 16/20` · `Context 8/15`)
  - **Strong standalone baseline.** Rock-solid coding speed and 0 false positives in review, but carries nearly 2× the Turn-1 prompt size (~17.5k vs ~9.0k) and lacks DSH Web UI / scheduling integration.
- **`dsh ptc-fast` — `52 / 100`** (`Coding 14/30`, 2.1× slower than `pi-mode` due to forced TypeScript wrapper overhead inflating reasoning ~2.5×; replaced by this plugin).
- **`dsh ptc` (built-in) — `28 / 100`** (50 KB+ tool schema bloat; timed out at 480s / 44+ steps; not recommended).

> **TL;DR Recommendation:** Use **`dsh pi-mode`** as your daily default for coding, bugfixes, and routine reviews. Before high-risk releases, run **`dsh pi-mode` + `dsh standard`** together — their findings overlapped on only 3 of 15 verified bugs while both stayed at 0% false positives, lifting combined recall from ~53% to **87% (13/15)**.

### Benchmark 1 — Multi-File Bugfix + Unit Tests (Isolated Git Sandbox)

- **Task:** 3-part cross-module bugfix (UI modal handling, serializer/planner state invariant, JSON persistence with range clamping & legacy fallback) + unit tests + build & test verification.
- **Methodology:** Warm build cache (`ccache`), identical task prompt and model (`DeepSeek V4.1 Flash`, `thinking: high`), same-window parallel execution. **Pure execution** measures turns/tokens up to the first green `build + test` (excluding post-task audit turns so verification overhead is equalized); LLM time is normalized at the 3-arm median throughput (`106.2 tok/s`) to eliminate API speed noise. Quality is graded blindly with the ground-truth commit's hidden unit tests, static C++ rule audit (diff-only new findings), API contract check, and layering check.

#### Same-Window 3-Way Comparison

| Metric | `dsh pi-mode` (this plugin) | `pi` CLI (tuned) | `dsh standard` |
|---|---:|---:|---:|
| **Pure Steps / Total Steps** | **23** / 33 | **20** / 24 | 37 / 43 |
| **Pure Output / Total Output (tok)** | **16,532** / **21,435** | 22,118 / 23,334 | 29,618 / 32,445 |
| **Normalized Pure LLM Time (@106.2 tok/s)** | **155.7s** | 208.3s | 278.9s |
| Observed Throughput / Wall Time | 107.2 tok/s / **285.0s** | 94.9 tok/s / 300.4s | 106.2 tok/s / 389.1s |
| **Turn-1 Prompt Input (tok)** | **9,581** | 17,187 | 11,091 |
| **Fresh Input (tok) / Cache Hit** | **110,882** (96.1%) | 140,157 (93.7%) | 143,470 (97.0%) |
| Tool Calls (`codemode` share) | **32** (`codemode`: 32, **100%**) | 25 (`codemode`: 19, `bash`: 6) | 78 (`bash`: 50, `read`: 23, `apply_patch`: 4, `skill`: 1) |
| Tool Errors / Inline Script Patches | 0 / 0 | 0 / 0 | 0 / 0 |
| **Quality (Hidden GT / New Audit / Gates)** | **PASS / +0 / PASS** | **PASS / +0 / PASS** | **PASS / +0 / PASS** |
| Diff Footprint | **7 files (+164 / -15)** | 8 files (+257 / -12) | 7 files (+239 / -4) |

#### Multi-Run Averages (Same Task Across All Modes)

| Mode (Runs) | Avg Pure Steps | Avg Pure Output (tok) | Normalized Pure Time (@106.2 tok/s) | Avg Turn-1 Input | Avg Fresh Input | Ground-Truth Pass |
|---|---:|---:|---:|---:|---:|---:|
| **`dsh pi-mode` (2 runs)** | **17.5** | **13,985** | **131.7s** | **9,274** | **113.9k** | **2 / 2** |
| `pi` CLI tuned (3 runs) | 17.3 | 17,351 | 163.4s | ~17.1k | 106.7k | 3 / 3 |
| `dsh standard` (2 runs) | 28.5 | 22,311 | 210.1s | 10,918 | 197.0k | 2 / 2 |
| `dsh ptc-fast` (1 run) | 39.0 | 29,858 | 281.1s | ~11.0k | 165.7k | 1 / 1 |
| `dsh ptc` built-in (1 run) | 44+ | timeout (480s) | — | >20k | — | timeout |

- Compared with `dsh standard` on coding tasks, **`dsh pi-mode` reduced pure output tokens by ~37–44% and fresh input by ~23–42%**, with **100% `codemode` activation (56/56 calls)** and identical 100% hidden-test pass rate.

---

### Benchmark 2 — Untimed Deep Code Review (Bug Hunting, Live Codebase)

- **Task:** Deep bug review on the live repository covering an 11-file uncommitted diff + 10 core transport/session/serialization files (~2.4k LOC primary scope, unrestricted call-chain tracing). Full toolset enabled, no artificial timeout, same-window parallel execution, model `DeepSeek V4 Flash Max 1M` (`thinking: high`).
- **Verification:** Every single reported finding across all 3 arms (16 deduplicated findings total) was manually verified line-by-line against the actual source code and classified into **True & Necessary Bug** (P1/P2), **Low-Necessity / Unused API Defect** (P3), or **False Positive**.

| Metric | `dsh standard` | `dsh pi-mode` (this plugin) | `pi` CLI (tuned) |
|---|---:|---:|---:|
| **Steps / Turns** | **59** | 115 | 148 |
| **Total Output (tok)** | **122,025** | 125,499 (+2.8%) | 133,163 (+9.1%) |
| **Normalized LLM Time (@214.1 tok/s)** | **569.9s** | 586.2s | 622.0s |
| Observed Throughput / Wall Time | 219.9 tok/s / **556.9s** | 214.1 tok/s / 589.0s | 209.3 tok/s / 648.1s |
| **Turn-1 Prompt Input (tok)** | 11,114 | **8,770** | 17,569 |
| **Fresh Input (tok) / Cache Hit** | 333,108 (98.1%) | **259,634** (99.0%) | 309,474 (99.2%) |
| Tool Calls (0 errors) | 134 (`bash`: 107, `read`: 24, `skill`: 3) | 116 (`codemode`: 113, `skill`: 3) | 147 (`codemode`: 147) |
| **True & Necessary Bugs / Reported** | **8 / 8 (100%)** | **8 / 8 (100%)** | **8 / 9 (88.9%)** |
| Breakdown (P1 / P2 / Low-Necessity / FP) | **4 / 4 / 0 / 0** | **2 / 6 / 0 / 0** | **3 / 5 / 1 / 0** |
| **Exclusive True Bugs** (missed by other 2 arms) | 2 | **3** | 2 |
| **Diff-Related Regression Bugs Found** | 0 | **2** | 1 |
| True Bugs per 10k Output Tokens | **0.66** | 0.64 | 0.60 |

#### Takeaways

- **Implementation & bugfix workflows:** `dsh pi-mode` clearly leads — batching reads and edits inside QuickJS `codemode` cuts round-trips and output tokens by **~37–44%** over `dsh standard` while cutting Turn-1 context nearly in half relative to standalone `pi`.
- **Deep read-heavy code reviews:** Reasoning dominates runtime across all modes (~87% of output tokens), so `dsh standard` (which batches multiple parallel native `bash`/`read` calls per step) and `dsh pi-mode` perform within **2.8%** of each other on output tokens, with `dsh pi-mode` saving **22.1% Fresh Input**, hitting **100% precision (8/8 true bugs, 0 false positives)**, and finding the most exclusive & diff-related bugs.

## Testing

```bash
npm run check && npm test
```

Tests cover synchronous Cordis `apply()`, registration and end-to-end execution of all 8 tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `codemode`), `Promise.allSettled`, session `store()`/`load()`, `ENOENT` propagation, dynamic per-session `read-only` sandbox blocking, pre-aborted `AbortSignal` short-circuiting, `// @options:` output spill capping, and `DSH_HOME/AGENTS.pi-mode.md` live override loading.

## Security & Trust Model

Pi's core tools execute directly in the session working directory and host shell (matching standalone `pi` CLI's trust model), while respecting DSH's `sandboxPolicy` (`read-only` mode blocks `write`, `edit`, and `bash` both at top level and inside `codemode`). `codemode` JS executes inside an isolated QuickJS WASM Worker (128 MB memory limit, no direct `fs`, `process`, timers, or network access).

## License

[MIT](./LICENSE)
