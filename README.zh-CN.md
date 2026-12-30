# dsh-plugin-pi-mode

[English README](./README.md)

为 [DeepSeek Harness (`dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh) 增加 **`Pi Mode` (`pi-mode`)** 预设的插件。

不改动 `dsh-agent-loop`、不走 ACP 桥接，而是通过**进程内 ESM 代码集成**，用 Pi 原生核心工具与 QuickJS WASM `codemode` 替换 DSH 内置的 `fs` / `fs-search` / `bash` / `run_code` PTC 工具，同时完整保留 DSH 的会话存储、Web UI、`AGENTS.md`、`skills`、`subagent`、`plan-mode`、`compaction`、`web`、`goal` 等生态能力。

## 核心特性

- **Pi 原生 7 工具（来自 `@earendil-works/pi-coding-agent`）**：顶层直接注册 `read`、`write`、`edit`、`bash`、`grep`、`find`、`ls`，按会话动态解析 `workingDirectory` 与 `sandboxPolicy`（`read-only` 模式下严格拦截写操作与 shell）。
- **DSH Web UI 原生卡片与实时子调用树**：为 `bash`（`cwd` + 退出码标记 -> 原生终端卡片 `TerminalBlock`）、`edit`/`write`（`path` + `diffs` -> 原生 `DiffBlock`）、`read`（可点击文件路径）、`grep`（`SearchBlock`）输出完整 `presentationMeta`；`codemode` 内部每次 `tools.*` 调用实时写入 `tool/ptc-dispatch-start` / `tool/ptc-dispatch` 子调用事件，自动展开嵌套 `Edit`/`Write`/`Bash`/`Read` 行，在根卡片汇总多文件 Diff，并在结果头明确显示编辑与工具统计（如 `Script completed (3 edits, 1 bash)`）。
- **进程内 QuickJS WASM `codemode`（来自 `@earendil-works/pi-codemode`）**：128 MB 堆上限、约 0.1s 启动、无常驻 `bwrap`+Node PTC 子进程；脚本内可调用 `tools.read`/`write`/`edit`/`bash`/`grep`/`find`/`ls`，支持 `Promise.allSettled`、`text()`、64 会话 LRU `store()`/`load()`、`// @options:`（`max_output_tokens` / `timeout_ms`）、`AbortSignal` 中断与超长输出落盘截断。
- **专属且严格隔离的 [AGENTS.pi-mode.md](./AGENTS.pi-mode.md)**：插件自带默认规则，并支持从 `$DSH_HOME/AGENTS.pi-mode.md` 按 `mtime` 热加载覆盖。**仅在 `pi-mode` 预设生效**，绝不会注入到 `standard`、`ptc`、`ptc-fast`、`minimal` 等其他模式。

## 安装与配置

### 1. 安装插件

前置依赖：Node.js `>= 20`、`dsh` `0.4.x`，以及已全局安装的 `@earendil-works/pi-coding-agent`（默认自动搜索 `~/.npm-global/lib/node_modules`、`/usr/local/lib/node_modules`、`/usr/lib/node_modules`，也可通过 `PI_CODING_AGENT_PATH` 指定）。

```bash
git clone https://github.com/JieRayCy/dsh-plugin-pi-mode.git
dsh plugin --profile web add link:/path/to/dsh-plugin-pi-mode
dsh web --dump-config | grep -A 8 "id: preset-pi-mode"
```

重启 DSH 服务后，即可在预设下拉菜单中选择 **Pi Mode**。

### 2. 自定义专属 `AGENTS.pi-mode.md`（可选）

插件开箱即内置 [AGENTS.pi-mode.md](./AGENTS.pi-mode.md)；如需按个人习惯微调规则，复制到 DSH 目录即可热生效（无需重启）：

```bash
cp /path/to/dsh-plugin-pi-mode/AGENTS.pi-mode.md "${DSH_HOME:-$HOME/.dsh}/AGENTS.pi-mode.md"
```

> **隔离说明**：`dsh-agent-instructions` 只读取精确文件名 `AGENTS.md` / `CLAUDE.md`，而 `dsh-plugin-pi-mode` 仅挂载于 `preset-pi-mode` 隔离作用域内，因此其他模式完全不会读取或感知 `AGENTS.pi-mode.md`。
>
> **为何需要专属规则**：实测表明，仅靠温和建议时推理模型容易忽略 `codemode`（激活率 0%）；启用 [AGENTS.pi-mode.md](./AGENTS.pi-mode.md) 中的严格工具路由规则后，`codemode` 激活率在编码与 Review 基准中均稳定达到 **100%**。

## Benchmark 实测数据（脱敏）

测试基于某生产级 C++/Qt5 桌面项目（约 830 个 `.h`/`.cpp` 源码文件，约 7 MB C++ 代码）。项目名称、具体文件路径、提交哈希与内部接口信息均已脱敏；所有效率与质量数据均为受控实验真实记录。

### 综合总评分（满分 100 分）

评分权重：**质量与准确率（35 分）+ 写代码/修 Bug 效率（30 分）+ 深度 Review 效率与深度（20 分）+ 上下文与 Token 经济性（15 分）**：

- **🏆 `dsh pi-mode`（本插件）— `94 / 100`**（质量 `33/35` · 编码 `30/30` · Review `17/20` · 上下文 `14/15`）
  - **综合第一。** 写代码/修 Bug 比 `dsh standard` 快 **37%–44%**，Review **100% 准确（8/8 真 Bug、0 误报）**，首轮提示词最小、Review Fresh Input 最低（省 22.1%），且拿到最多独占与未提交 diff 回归 Bug。
- **🥈 `dsh standard` — `84 / 100`**（质量 `35/35` · 编码 `19/30` · Review `20/20` · 上下文 `10/15`）
  - **单次深度 Review 强项。** 靠单步并行原生工具在纯读 Review 中最快（556.9s，命中 4 条 P1、0 误报），但日常写代码明显偏慢且 Fresh Input 最高；与 `pi-mode` 高度互补。
- **🥉 `pi` CLI（优化版）— `81 / 100`**（质量 `33/35` · 编码 `24/30` · Review `16/20` · 上下文 `8/15`）
  - **稳健的独立基线。** 编码快且 Review 0 误报，但首轮上下文接近 `pi-mode` 的两倍（~17.5k vs ~9.0k），且缺少 DSH Web UI 与定时任务生态。
- **`dsh ptc-fast` — `52 / 100`**（强制每步写 TS 导致思考 token 膨胀 ~2.5×，编码耗时为 `pi-mode` 的 2.1×，已由本插件替代）。
- **`dsh ptc`（内置）— `28 / 100`**（50 KB+ 工具声明膨胀，44+ 步超时 480s，不推荐使用）。

> **一句话选型建议**：日常开发/修 Bug/常规 Review 直接以 **`dsh pi-mode`** 为主力；核心高风险模块发版前可用 **`dsh pi-mode` + `dsh standard` 双跑交叉审计**——两者均 0 误报且仅重合 3/15 条真 Bug，双跑可将召回率从 ~53% 提升至 **87%（13/15）**。

### 基准 1：多文件 Bug 修复 + 单元测试（独立 Git 沙箱）

- **任务**：3 项跨模块 Bug 修复（UI 弹窗边界、序列化/规划器状态一致性、JSON 持久化与范围裁剪/旧格式兼容）并补充单元测试、完成编译与测试验证。
- **方法**：预热编译缓存（`ccache`），同模型（`DeepSeek V4.1 Flash`，`thinking: high`），同时间窗口并行运行。**纯执行**统计至首次 `build + test` 通过（剔除任务后审计步骤以保证公平），并按三方中位速率 `106.2 tok/s` 归一化以剔除 API 吞吐波动；质量通过历史真实提交的隐藏单元测试（盲测）、diff 新增静态规范审计及架构门禁验证。

#### 同时间窗口三方对比

| 指标 | `dsh pi-mode`（本插件） | `pi` CLI（优化版） | `dsh standard` |
|---|---:|---:|---:|
| **纯执行步数 / 总步数** | **23** / 33 | **20** / 24 | 37 / 43 |
| **纯执行输出 / 总输出 (tok)** | **16,532** / **21,435** | 22,118 / 23,334 | 29,618 / 32,445 |
| **归一化纯 LLM 耗时 (@106.2 tok/s)** | **155.7s** | 208.3s | 278.9s |
| 实测速率 / 端到端 Wall | 107.2 tok/s / **285.0s** | 94.9 tok/s / 300.4s | 106.2 tok/s / 389.1s |
| **首轮 Input (Turn-1)** | **9,581** | 17,187 | 11,091 |
| **Fresh Input / 缓存命中** | **110,882** (96.1%) | 140,157 (93.7%) | 143,470 (97.0%) |
| 工具调用分布 | **32 (`codemode`: 32, 100%)** | 25 (`codemode`: 19, `bash`: 6) | 78 (`bash`: 50, `read`: 23, `apply_patch`: 4, `skill`: 1) |
| 报错 / 内联脚本改文件 | 0 / 0 | 0 / 0 | 0 / 0 |
| **质量（隐藏 GT / 新增审计 / 门禁）** | **PASS / +0 / PASS** | **PASS / +0 / PASS** | **PASS / +0 / PASS** |
| 改动规模 | **7 files (+164 / -15)** | 8 files (+257 / -12) | 7 files (+239 / -4) |

#### 多轮均值对比（同任务全模式汇总）

| 模式（轮次） | 平均纯步数 | 平均纯输出 (tok) | 归一化纯耗时 (@106.2 tok/s) | 平均 Turn-1 Input | 平均 Fresh Input | 隐藏测试通过 |
|---|---:|---:|---:|---:|---:|---:|
| **`dsh pi-mode`（2 轮）** | **17.5** | **13,985** | **131.7s** | **9,274** | **113.9k** | **2 / 2** |
| `pi` CLI 优化版（3 轮） | 17.3 | 17,351 | 163.4s | ~17.1k | 106.7k | 3 / 3 |
| `dsh standard`（2 轮） | 28.5 | 22,311 | 210.1s | 10,918 | 197.0k | 2 / 2 |
| `dsh ptc-fast`（1 轮） | 39.0 | 29,858 | 281.1s | ~11.0k | 165.7k | 1 / 1 |
| `dsh ptc` 内置（1 轮） | 44+ | 超时 (480s) | — | >20k | — | 超时 |

---

### 基准 2：不限时深度 Code Review（真实仓库找 Bug）

- **任务**：直接对真实工作区进行深度 Bug Review（11 个未提交改动文件 + 10 个核心传输/会话/读写序列化文件，主范围 ~2.4k 行且允许自由追踪调用链），全工具权限、不设超时，同时间窗口并行运行，模型 `DeepSeek V4 Flash Max 1M`（`thinking: high`）。
- **验证**：对三组上报的全部 16 条去重缺陷逐条翻源码人工核实，区分为「真且必要 Bug（P1/P2）」「无生产调用方的低必要性缺陷（P3）」「误报」。

| 指标 | `dsh standard` | `dsh pi-mode`（本插件） | `pi` CLI（优化版） |
|---|---:|---:|---:|
| **步数 (Steps / Turns)** | **59** | 115 | 148 |
| **总输出 (tok)** | **122,025** | 125,499 (+2.8%) | 133,163 (+9.1%) |
| **归一化 LLM 耗时 (@214.1 tok/s)** | **569.9s** | 586.2s | 622.0s |
| 实测速率 / 端到端 Wall | 219.9 tok/s / **556.9s** | 214.1 tok/s / 589.0s | 209.3 tok/s / 648.1s |
| **首轮 Input (Turn-1)** | 11,114 | **8,770** | 17,569 |
| **Fresh Input / 缓存命中** | 333,108 (98.1%) | **259,634** (99.0%) | 309,474 (99.2%) |
| 工具调用（0 报错） | 134 (`bash`: 107, `read`: 24, `skill`: 3) | 116 (`codemode`: 113, `skill`: 3) | 147 (`codemode`: 147) |
| **真且必要 Bug / 上报总数** | **8 / 8 (100%)** | **8 / 8 (100%)** | **8 / 9 (88.9%)** |
| 分布（P1 / P2 / 低必要性 / 误报） | **4 / 4 / 0 / 0** | **2 / 6 / 0 / 0** | **3 / 5 / 1 / 0** |
| **独占真 Bug**（另两组未发现） | 2 | **3** | 2 |
| **命中当前未提交 diff 关联 Bug** | 0 | **2** | 1 |
| 每万输出 tok 产出真 Bug | **0.66** | 0.64 | 0.60 |

#### 结论小结

- **日常开发 / Bug 修复**：`dsh pi-mode` 优势显著，相比 `dsh standard` 纯执行输出减少 **37%–44%**、Fresh Input 减少 **23%–42%**，且相比独立 `pi` 首轮上下文几乎减半。
- **大型深度 Review**：三组均为 **0 误报**；`dsh standard` 凭借单步并行原生工具调用耗时略快（输出差仅 2.8%），`dsh pi-mode` 凭借 `codemode` 过滤将 Fresh Input 压低 **22.1%**、拿到最多独占真 Bug 且精准命中未提交 diff 回归。

## 本地测试

```bash
npm run check && npm test
```

## 开源协议

[MIT](./LICENSE)
