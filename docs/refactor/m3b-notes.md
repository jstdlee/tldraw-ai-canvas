# M3b 施工记录（atomic-pipeline，分支 refactor/atomic-pipeline）

规格：`docs/PLAN-atomic-pipeline.md`（唯一活规格）。输入：M3a `m3-notes.md`、M2 三态机制、`docs/refactor/atomic-catalog.md`。

## 交付
- **分解场景（AI 场景 3）**：入口 `DecomposePicker`（工具栏 popover，App.tsx 的 DefaultToolbar，TemplatePicker 旁）。`/api/pipeline/decompose`：模板 `server/prompts/decompose.md`（含冻结原子白名单 10 原子 + code 卡规范）→ 强制 JSON {nodes, edges} → 服务端校验（`shared/pipelineDecompose.ts`：kind 必须在白名单、边不可指入 read_csv/read_file、必须无环、code 卡必须带 outputSchema、参数必须是标量；坏包/违规 draft 重试一次并回喂全部问题清单，网关失败不重试）。客户端 `client/pipeline/decompose.ts`：拓扑序逐卡落图（分层 DAG 布局，整体放在现有内容之下，仍重叠则继续下移）、connection bindings 连线、code 卡各自异步自证（先跑上游取真实样本，draft 代码经 `seedCode` 走 M3a 的探针+≤3 自修轮）。画布全程不阻塞。
- **改造复用（AI 场景 4）**：Code 卡 AI 面板 "From library" → picker（`GET /api/pipeline/library`，name vN）→ `POST /api/pipeline/library/derive`：注入该项 code/schema/fixture（`server/prompts/codegen-derive.md`）→ 改造代码走同款探针+自修 → 过则写新条目 `<name>.vN.json`（version+1、parentId 指旧条目、旧文件不动；exhausted 不入链）→ 卡上显示 `⤷ derived from <name> v2`（`derivedFrom`）。
- **library 版本链**：`server/codeLibrary.ts` 写侧（normalizeEntry：旧条目无 version/parentId 即 v1；saveEntry/nextDerivedVersion/findEntry 最新优先）；检索仍为 M3a 关键词相似度，无向量。`libraryDir()` 支持 `OMPP_LIBRARY_DIR` env（测试隔离）。种子条目 `library/add-total-column.v1.json`。

## 测试
- 单测 1109 全绿（1067 + 42 新）：分解 24（白名单外拒绝/边方向/环/缺 schema/解析重试/网关不重试/布局防重叠/atom 映射）、seed 流 3、derive+版本链 5、library 链 12、route 5（decompose 400、library 列表、derive 400/不可达网关）。
- 真实 LLM e2e（tests/e2e/atomic-pipeline-m3b.spec.ts）：**两条均未走通，见下**。

## 真实调用记录
分解冒烟（开发期手工 curl，容器内打真网关）：~25-40s/次，effort high。e2e 因 UI 阻塞未拿到 route 层 token 数据。

## 坑（本期遗留，e2e 未过）
1. **工具栏溢出**：App.tsx 的 DefaultToolbar 项太多（DefaultToolbarContent + node 工具 + markdown/mermaid/comment/TableInsert/Template/Decompose），1680px 视口下 DecomposePicker 按钮被裁成不可见（`element is not visible`，420s 超时）。**注意 PipelineToolbar.tsx 组件本体是死代码**（App 只用它的 `overrides` 导出）——入口已改挂在 App.tsx 的 Toolbar。下一步候选：放 ImagePipelineSidebar 顶部，或给工具栏加收纳。
2. **"From library" 行未出现**：derive e2e 里点 AI → From library 后 `.CodeNode-libRow select` 5s 内不可见；未及定位（疑似点击被面板截胡或 toggle 状态未落）。卡上逻辑本身有 13 个单测覆盖。
3. M3a 坑 1（链式更新快照踩踏）的教训在 decompose.ts 复用：所有落卡更新都现读 shape。

## env 契约（新增）
```
OMPP_LIBRARY_DIR  # library 目录；默认 <repo>/library（测试指向临时目录）
```
