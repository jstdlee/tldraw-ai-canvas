# M3a 施工记录（atomic-pipeline，分支 refactor/atomic-pipeline）

规格：`docs/PLAN-atomic-pipeline.md`（唯一活规格）。输入：M1 `m1-notes.md`、M2 施工记录（commit log）、`m0-inventory.md`。
本期范围：M3a = 单张 code 卡的"一句话任务 → 生成 → fixture 小测 → verified / 自修 ≤3 轮"，画布不阻塞。M3b 的两场景（一句话分解成图、library 改造复用版本链）不做；library 只读。

## 交付

- **LLM 客户端层**（`server/omppLlm.ts`）：纯 fetch 的 OpenAI 兼容 `/chat/completions` 封装（零 SDK 依赖）。model/effort/超时/max_tokens 全 env 化：`OMPP_GATEWAY_URL`（默认宿主 `http://127.0.0.1:3425/v1`）、`OMPP_LLM_MODEL`（默认 `opencode-go/deepseek-v4.1-flash`，规格所写的带 token 的模型 id 未硬编码——env 可指）、`OMPP_LLM_EFFORT`（默认 high）、`OMPP_LLM_TIMEOUT_MS`、`OMPP_LLM_MAX_TOKENS`。失败一律结构化 `OmppLlmError{kind: timeout|network|http|bad-response}`；`reasoning_content` 留存为字段（M3b 改造复用，不落日志）；`addUsage/emptyUsage` 做多调用 usage 累加。配置每次调用时读 env（测试可改写）。
- **生成场景**：Code 卡 AI 面板的按钮改为 **Generate**——一句任务 + 卡上下文（`aiContext.describeCanvasNode` 取上游样本/错误，`fixtureSampleForNode` 取首输入前 8 行，加卡上已声明的 in/out schema、当前代码、上次报错）→ POST `/api/pipeline/codegen` → server 用 `server/prompts/codegen-generate.md`（repo 内模板文件，含 PLAN 原子哲学精简规则：py 单一入口 `def transform(df)` + `output = transform(__df)`、js/ts 单一入口 `run(inputs)`、列名约定、禁 pickle/eval/subprocess/监听 socket 基线、确定性）+ 相似 library 项（`server/codeLibrary.ts`，只读 `library/*.json`，token 相似度排序，M4 之前为空是常态）→ 强制 JSON `{code, outputSchema, fixture}` 回包，解析失败带 REMINDER 重试一次。落地：卡上 `aiRun` 字段显示实时阶段（AI generating…），**画布不阻塞**；落卡后自动跑 M2 的 fixture 小测 → verified。library 侧本期只读（prompt 注入相似项），保存/版本链是 M4。
- **自修循环**（`server/fixtureProbe.ts` + `server/pipelineCodegen.ts`）：fixture 小测 server 侧先跑一遍——探针走 M1 的既有 exec 缝（py→venv worker `{csv,outNames}`、js/ts→execd sidecar），产物按 `shared/frameSchema` 逐列比对声明 schema（M2 卡上小测的同款结构化 missing/extra/type）。不 OK → `server/prompts/codegen-repair.md`（附当前代码 + 声明 schema + 结构化 mismatch JSON + fixture）回模型，≤`CODEGEN_MAX_REPAIR_ROUNDS`(3) 轮；过 → `verified`（未声明 schema 时从实际 frame 引导声明）；3 轮耗尽 → `outcome:'exhausted'` 带最后一轮 mismatch 落卡（ghost，人工介入，不再重试）。全程无样测（上游没跑、模型也没给 fixture）→ `outcome:'generated'`，交回卡的 M2 fixture 路径。
- **测试**：36 新例（`tests/omppLlm.test.ts` 9、`tests/codeLibrary.test.ts` 6、`tests/pipelineCodegen.test.ts` 18（含真 venv 探针集成 4 例）、`tests/codegenRoute.test.ts` 3）+ `tests/e2e/atomic-pipeline-m3.spec.ts` 真实 LLM e2e（截图 `docs/refactor/m3-e2e.png`：任务面板 + 生成的 transform 代码 + verified 徽标 + 带 total 列的 Result）。全量 vitest 1067/1067 绿（1031 + 36），M1/M2 e2e 回归绿。

## 真实调用记录（容器内打真网关）

| 调用 | 耗时 | tokens（prompt/completion/total） | 备注 |
| --- | --- | --- | --- |
| 生成冒烟（生成场景首验） | 19.5 s | 670 / 2497 / 3167（calls 1） | 一句话生成 + schema + fixture，首包即合法 |
| 生成+探针全流程冒烟 | 5.9 s | 690 / 671 / 1361（calls 1） | 过滤+新增列，首次生成即 verified |
| 路由级 curl（e2e 同款 payload） | 33.2 s | 670 / 3084 / 3754（calls 1） | 含 worker 往返，verified |
| e2e 全程（点 Generate → verified 徽标 + 清跑） | 24.8 s（playwright 计时） | 未逐次记录（route 层未打 token 日志，见坑 6） | 含源卡运行、生成、fixture、清跑、截图 |

gateway 往返单次观察 5–33 s（effort high、DeepSeek V4.1 Flash 级别），无超时重试发生。

## 坑

1. **组件内链式更新的快照踩踏（最大的坑）**：`CodeNodeComponent` 原有 `set/setContract` 都基于渲染闭包的 `shape.props.node`（M2 每次交互只更新一次所以无感）。M3a 一次异步流程内链式更新（落代码 → fixture 跑完更新 → 清 aiRun），第二个更新会把第一个的写入用旧快照盖掉——症状是"接口 200、aiRun 清空、代码没落、无错误"。修法：组件内新增 `applyNode`，每次更新先从 `editor.getShape` 现读 node 再 merge；`set`/`setContract`/`runFixtureCore` 全走它。类定义里的 `execute()` 单次更新不受影响。
2. **模型自造 fixture 会偏离真实上游列**：模型给 `qty,price` 样本、真实上游是 `product,qty,price`——探针 verified，真实 run 却被 M2 的契约检查打回 ghost（extra product）。修法：**有连线样本时连线样本即 fixture**（`fixtureSampleFor` 优先 `request.inputSample`），探针与卡上小测跑同一批真实行；模型 fixture 只在无上游时兜底。模板同步注明。
3. **e2e 里源卡必须先跑**：table 卡不跑时端口上没有 frame，`fixtureSampleForNode` 返回 null → 上面的坑 2 复现。e2e 在 Generate 前先 `runNode(source)`，与真实使用一致。
4. **样式面板挡卡片 footer**（M1 已知坑在本期复现）：runNode 点源卡 Run 按钮被常驻样式面板截胡 → e2e 开场就 `setViewportSize(1680x960)`。
5. **并行导入 server 的端口竞争**：`tests/codegenRoute.test.ts` 与 `execRoutes.test.ts` 并行 worker 都监听 8790，输家 `process.exit(1)` 变 unhandled rejection——route 测试文件自带 `API_PORT=8796`。另见一次瞬态 "execd sidecar did not become healthy"（多 worker 并发拉起 sidecar 的健康检查竞速，重跑即绿，非本期代码问题）。
6. **token 记账只在 reply 层**：`/api/pipeline/codegen` 把 usage 放进响应体，e2e 侧未聚合打印；逐次 token 数据来自冒烟/直连调用。M3b 若要流式状态可顺手把 usage 事件推给卡。
7. **execd 对 ts 模块包裹**：探针 js/ts 路径传给 `execJs` 的 code 必须带 `export default (async) function run(...)`（`server/exec.jsModule` 校验），prompt 的入口规则与此对齐；py 侧 `output = transform(__df)` 与 worker 的 outNames 收集约定对齐。

## env 契约

```
OMPP_GATEWAY_URL     # OpenAI 兼容网关 base URL；默认宿主 http://127.0.0.1:3425/v1（容器 e2e 时经 env 注入中继值，不入库）
OMPP_LLM_MODEL       # 默认 opencode-go/deepseek-v4.1-flash
OMPP_LLM_EFFORT      # 默认 high
OMPP_LLM_TIMEOUT_MS  # 默认 120000，上限 600000
OMPP_LLM_MAX_TOKENS  # 默认 8192
```

## 遗留（M3b/M4）

- 生成中仅"AI generating…"单态（server 侧循环，客户端看不到轮次推进）；流式/轮次状态属 M3b。
- library 只有只读检索缝，`library/` 目前为空目录级约定（`server/codeLibrary.ts` 读不到即无注入）；写入/版本链/晋升是 M4。
- json 解析重试每回合一次（生成 1 次、每轮修复各 1 次）；修复轮内第二次坏包直接 parse 失败终局。
