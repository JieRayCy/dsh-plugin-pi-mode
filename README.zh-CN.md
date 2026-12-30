# dsh-plugin-pi-mode

[English README](./README.md)

为 [DeepSeek Harness (`dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh) 新增 **`Pi Mode` (`pi-mode`)** 预设：通过**进程内 ESM 集成**引入 Pi 原生核心工具与 QuickJS WASM `codemode`（不走 ACP，不拉起 DSH `run_code` PTC 常驻子进程），同时完整保留 DSH 的 agent loop、Web UI、skills、subagent、plan-mode、compaction、web 与 goal 生态。

## 核心特性

- **Pi 原生 7 工具**（`@earendil-works/pi-coding-agent`）：`read`、`write`、`edit`、`bash`、`grep`、`find`、`ls`，遵循会话 `workingDirectory` 与 `read-only` 沙箱拦截。
- **QuickJS WASM `codemode`**（`@earendil-works/pi-codemode`）：128 MB 隔离 Worker（约 0.1s 启动），支持 `tools.*`、`Promise.allSettled`、`text()`、LRU `store()`/`load()`、`// @options:`、中断信号与超长输出落盘截断。
- **DSH Web UI 原生渲染**：`bash` 渲染为 `TerminalBlock`（带目录与退出码徽章），`edit`/`write` 渲染为 `DiffBlock`，`grep` 渲染为 `SearchBlock`；`codemode` 内部调用实时写入子调用树、根卡片汇总多文件 Diff，并在结果头标明编辑/工具计数（如 `Script completed (3 edits, 1 bash)`）。
- **严格隔离的专属 [AGENTS.pi-mode.md](./AGENTS.pi-mode.md)**：支持 `$DSH_HOME/AGENTS.pi-mode.md` 按 `mtime` 热重载，**仅在 `pi-mode` 生效**，绝不注入 `standard` / `ptc` 等其他模式。

## 快速安装

依赖：Node.js `>= 20`、`dsh` `0.4.x`、全局安装的 `@earendil-works/pi-coding-agent`（路径可用 `PI_CODING_AGENT_PATH` 指定）。

```bash
git clone https://github.com/JieRayCy/dsh-plugin-pi-mode.git
dsh plugin --profile web add link:/path/to/dsh-plugin-pi-mode
dsh web --dump-config | grep -A 8 "id: preset-pi-mode"
```

重启 DSH 后选择 **Pi Mode** 即可。如需自定义专属规则（仅 `pi-mode` 生效，修改即热重载）：

```bash
cp /path/to/dsh-plugin-pi-mode/AGENTS.pi-mode.md "${DSH_HOME:-$HOME/.dsh}/AGENTS.pi-mode.md"
```

> 专属 [AGENTS.pi-mode.md](./AGENTS.pi-mode.md) 将推理模型的 `codemode` 激活率从 0% 提升至 **100%**。

## Benchmark 实测（脱敏）

测试基于某生产级 C++/Qt5 桌面项目（~830 文件 / ~7 MB），项目名、文件路径、提交哈希与接口已完全脱敏。

### 综合总评分（满分 100 分）

权重：**质量 35** · **编码效率 30** · **Review 深度 20** · **上下文经济性 15**

- **🏆 `dsh pi-mode` — `94 / 100`**（`33 + 30 + 17 + 14`）— **综合第一**：写代码比 `standard` 快 **37%–44%**，Review **100% 准（0 误报）**，上下文最省，独占与 diff 回归命中最多。
- **🥈 `dsh standard` — `84 / 100`**（`35 + 19 + 20 + 10`）— **单次深度 Review 最强**（4 条 P1、0 误报），但日常写代码偏慢、Fresh Input 偏高；与 `pi-mode` 高度互补。
- **🥉 `pi` CLI（优化版）— `81 / 100`**（`33 + 24 + 16 + 8`）— 稳健基线（0 误报），但首轮 Prompt 近 `pi-mode` 两倍，且无 DSH Web UI 生态。
- **`dsh ptc-fast` — `52 / 100`** — 编码慢 2.1×（强制 TS 包装导致思考膨胀 ~2.5×），已淘汰替换。
- **`dsh ptc`（内置）— `28 / 100`** — 50 KB+ 工具声明膨胀，480s 超时，不推荐。

> **选型建议**：日常开发/修 Bug/常规 Review 默认用 **`dsh pi-mode`**；高风险发版前用 **`dsh pi-mode` + `dsh standard` 双跑交叉**（均 0 误报，真 Bug 召回率从 ~53% 提至 **87%**，13/15）。

### 1. 多文件修 Bug + 单元测试（Git 沙箱，`DeepSeek V4.1 Flash`，`thinking: high`）

统计至首次 `build + test` 通过的纯执行指标，按中位速率 `106.2 tok/s` 归一化，隐藏真值单测 + diff 静态审计验收：

| 模式 | 纯步数（同窗 / 均值） | 纯输出（同窗 / 均值） | 归一化纯耗时 | Turn-1 / Fresh（均值） | 质量（隐藏 GT / 审计） |
|---|---:|---:|---:|---:|---|
| **`dsh pi-mode`** | **23** / **17.5** | **16.5k** / **14.0k** | **155.7s** / **131.7s** | **9.3k** / **113.9k** | **PASS / +0** (2/2) |
| `pi` CLI（优化版） | **20** / 17.3 | 22.1k / 17.4k | 208.3s / 163.4s | 17.1k / 106.7k | **PASS / +0** (3/3) |
| `dsh standard` | 37 / 28.5 | 29.6k / 22.3k | 278.9s / 210.1s | 10.9k / 197.0k | **PASS / +0** (2/2) |
| `dsh ptc-fast` | 39 | 29.9k | 281.1s | 11.0k / 165.7k | PASS / +0 (1/1) |
| `dsh ptc` | 44+ | 超时 (480s) | — | >20k / — | 超时 |

### 2. 不限时深度 Code Review（真实仓库，`DeepSeek V4 Flash Max 1M`，`thinking: high`）

审查 11 个未提交改动文件 + 10 个核心传输/会话/序列化文件（~2.4k 行），全工具、不限时，全部 16 条去重缺陷逐条源码核实：

| 模式 | 步数 | 输出（@214.1 tok/s） | Wall | Turn-1 / Fresh | 真 Bug / 上报（准确率） | P1 / P2 / P3 / 误报 | 独占 / Diff 命中 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`dsh standard`** | **59** | **122.0k** (**569.9s**) | **556.9s** | 11.1k / 333.1k | **8 / 8 (100%)** | **4 / 4 / 0 / 0** | 2 / 0 |
| **`dsh pi-mode`** | 115 | 125.5k (586.2s) | 589.0s | **8.8k** / **259.6k** | **8 / 8 (100%)** | 2 / 6 / 0 / 0 | **3 / 2** |
| `pi` CLI（优化版） | 148 | 133.2k (622.0s) | 648.1s | 17.6k / 309.5k | 8 / 9 (88.9%) | 3 / 5 / 1 / 0 | 2 / 1 |

## 测试与协议

```bash
npm run check && npm test
```

[MIT](./LICENSE)
