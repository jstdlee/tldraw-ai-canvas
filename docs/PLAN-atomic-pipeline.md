# PLAN-atomic-pipeline（v3 定稿）

裁定：D，2026-12-08。本文件是 pipeline 子系统重构的唯一活规格。

## 演进记录

- **v1**（2026-12-08 上午）：初版计划被 D 纠偏三处——底稿是本 repo（tldraw-video-canvas / oh-my-tldraw），不是新 repo；沙盒 = 本机 venv + moejs，不是浏览器 QuickJS；运行时零 vm/docker，隔离只用于开发环境。LLM 定 magpie glm-5.3-flash high。历史开发全部保留。
- **v2**：砍掉人为沙盒限制（能力矩阵 / consent 面板 / RLIMIT 卖点化）。隔离由引擎天然提供。
- **v3（定稿）**：数据访问限固定目录；网络 = 允许外发、拒绝 server 型；开发全程 workbench（WB）隔离。

## 目标一句话

把 `client/pipeline/` 重构为 AI 原生数据管线：原子 builtin + code node 默认 + fixture 小测 + library 晋升；执行走本机（venv python + moejs JS + 固定目录数据）；LLM = magpie `opencode-go/glm-5.3-flash`，effort high。画布全部现有功能不动。

## 架构

```text
浏览器（tldraw 5.6 画布，现有功能全保留）
  └─ pipeline 节点系统（重构区）
      原子卡 + code 卡（python/js 双 lang，ghost/verified/stale 徽标）
            │ ws/http（现有通路）
Node server（现有 server/ 扩展 = 执行调度）
  ├─ python 节点 → venv 子进程（pandas 3.x，cwd=声明数据目录）
  ├─ js 节点     → moejs sidecar（~200 行 Go，embed MoeForge/moejs，每节点新 runtime）
  └─ LLM         → 现有 server/llm.ts 通路 → magpie gateway
本地目录数据（data/ 起步，声明制扩展）
```

运行时 = node + go 二进制 + venv python 三个本机用户态进程，**零 vm/docker**。
开发/构建/测试/验证全程 workbench 容器（WB 隔离）。

## 机制

| 机制 | 内容 |
| --- | --- |
| 原子判定 | builtin 唯一存在理由 = 高频+易错组合子；**>6 参数且无不变量承诺 → 不留**；merge/groupby/pivot 豁免 |
| catalog 冻结 | builtin 只出不进，新能力走 code node；进 builtin 走晋升，永不手加 |
| code node 默认 | 复杂逻辑一律 code node；生成后自动跑一次 fixture 小测，过 → `verified`，挂 → 结构化错误回传 AI 自修 ≤3 轮 |
| 三态与 stale | ghost（draft 中，不可执行）/ verified / stale（重生成 version+1，下游黄标：重跑或沿用，不静默） |
| 执行模型 | draft 异步 per-node（不阻塞画布）；执行串行拓扑序 per-graph；预连线声明式，执行前统一校验 |
| library | code node 保存（代码+schema+fixture+版本链）→ 检索 → LLM 改造复用；同构命中 ≥3 → 提名晋升 builtin，人工点头 |

## AI 四场景（glm-5.3-flash high）

1. **新节点生成**：任务描述 + 上下游 schema + library 相似项 → 代码 + 测试 + schema 声明
2. **自修**：fixture 失败信息回传，≤3 轮，超限转人工
3. **自动分解**：一句话 → 原子图 draft（builtin 原子节点 + code node 混排，自动连线，逐节点出契约）
4. **改造复用**：library 检索命中 → LLM 改造 → 新版本链

## 安全模型 v3

| 维度 | 规则 | 实现 |
| --- | --- | --- |
| 数据 | 只准访问固定目录（`data/` 声明制） | python worker cwd = 声明目录，越界报错；moejs 走宿主函数读声明目录 |
| 网络 | **允许外发，拒绝 server** | python bootstrap 拦 `socket.bind/listen`；moejs 只挂 outbound 宿主函数（如 `httpOut`），listen 能力不存在 |
| 其余 | 无人为限制（eval/装包/CPU/内存不管） | 隔离由引擎天然提供 |

定位：防 AI 代码误操作（误开服务、误碰目录），不是对抗恶意绕过。

## 里程碑

| # | 内容 | 量级 | 验收 |
| --- | --- | --- | --- |
| M0 | 底稿盘点 + 三条通路 hello（magpie glm / venv / moejs sidecar） | 半天 | 三条通路各跑通一次；盘点报告入 docs/refactor/ |
| M1 | 执行引擎接入 server：`read_csv → code → preview` 本机跑通 | 1-2 天 | 浏览器内全图可跑 |
| M2 | 节点重构：原子 catalog（裁剪名单出稿）、code 卡三态、fixture 小测、schema 连线守卫 | 2-3 天 | ghost→verified 全流程 |
| M3 | AI 四场景 + 自修循环 + 流式状态 | 2 天 | 一句话分解出可执行图 |
| M4 | library + 晋升面板 + `*.pipeline.json` 导出 | 1-2 天 | 改造复用端到端 |
| M5 | chart 原子节点 + Full run（1M 行不卡画布） | 1-2 天 | 大数据实测 |

每个里程碑：WB 容器内构建/测试 → Alma 浏览器亲自验收 → 分步 commit。

## 默认决定（D 未反对即生效，2026-12-08）

1. `~/dev/ompp-web` 归档不删，当零件库（contract runner 思路、测试模式移植进本 repo）
2. 本 repo 开 `refactor/atomic-pipeline` 分支，master 不动
3. AI 卡 / 聊天 / 图片节点与数据管线并存不动
4. 目录数据：项目 `data/` 起步，read_csv 可指声明目录
5. 晋升阈值 N=3 起步，人工点头才入库

## 底稿资产对接

- `client/pipeline/`（nodes/connection/execution/api）现状盘点于 M0 产出
- `server/`（llm.ts/aiServices.ts 已有 AI 通路）扩展为执行调度
- pyodide（浏览器内 python）保留现状，数据管线节点不走它
- `PHASE2.md` 的 CUT/KEEP 决策与本计划冲突处以本计划为准（本计划是活规格）
