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

## e2e 走通记录（本轮收尾）
- **坑 1 根因与修法（工具栏溢出）**：App.tsx 的 DefaultToolbar 在 1680px 下裁掉 DecomposePicker（`element is not visible`）。修法（最小侵入）：入口移到 **ImagePipelineSidebar 顶部** —— 完整模式挂在 header 右侧（新增 `.ImagePipelineSidebar-headerActions`，与 Collapse 并排），rail 模式挂在 railTop（与 Expand 并排）。DecomposePicker 增加可选 `editor` prop（sidebar 在 `<Tldraw/>` 之外，用 `useMaybeEditor()` 兜底），popover 经 sidebar 既有的 ContainerProvider/flyoutRoot 传送门（gated on `flyoutsReady`，同 GroupFlyout 前例）。spec 选择器改为 `.ImagePipelineSidebar-header button[title=…]`。
- **坑 2 根因与修法（"From library" 未弹出）**：探针实测（截图/ DOM dump，无 LLM）——**libRow 其实弹出了**（356×40 的 bounding box，UI 截图正常），真正的失配是 spec 的选择器：picker 是 `NodeSelect→UiSelect`（styled 触发按钮 + 传送门菜单），**根本不是原生 `<select>`**，`.CodeNode-libRow select` 永远匹配不到。修法全在 spec：点 `.UiSelect-trigger` → 断言 `.tlui-menu` 含 `add-total-column v1` → 点菜单项 → Derive。
- **新发现的坑 3（本轮修）**：derive 落卡后 `⤷ derived from` 行被裁成 1px —— AI 面板 block 高度写死 `AI_HEIGHT_PX(120)`，而 `getBodyHeightPx` 已按 showLibrary(+40)/derivedFrom(+22) 给卡片预留空间；block 不跟着长，后面画的行把 provenance 行盖没了。修法：block 高度同公式增长（CodeNode.tsx）。**未解之谜**：code 卡 run 状态里有一条 `Line 2: SyntaxError: invalid character '…' (U+2026)` 的历史 run 失败记录（14ms，且 fixture 已 verified 通过）——只有 ExecutionGraph 写 run 状态，但本场景没有任何已知路径对该卡发起过真实 run；不影响两条 e2e 的断言与截图，留待下轮查。
- **坑 4（popover 不关闭，本轮修）**：`TldrawUiPopover` 的 open 是 `state || tlmenus-tracked`，程序化 `setIsOpen(false)` 不会从 tlmenus 注销 → 落卡后 popover 常驻（第一条 e2e 因此 toHaveCount(0) 失败）。修法：onBuild 成功后按 useMenuIsOpen 同款 id 规则 `tlmenus.deleteOpenMenu(…)`（context editor 在 `<Tldraw/>` 内带 contextId 后缀，sidebar 外用裸 id）。
- **真实 LLM 耗时**：本轮两条 e2e 全绿各 ~12-14s（ decompose 或 derive 单次调用 + 代码卡自证/fixture 全链），远低于开发期 curl 的 25-40s 估计（DeepSeek V4.1 Flash via 网关，effort high）。route 层不回 usage/token（routes 直接 c.json(handle*())，usage 在 pipelineCodegen 内部聚合未外露）——token 数没拿到，留给下轮若需要再开。
- 最终：vitest 1109/1109 绿；`npx playwright test tests/e2e/atomic-pipeline-m3b.spec.ts` 2 passed；typecheck 绿；截图 `docs/refactor/m3b-e2e.png`（多卡+连线）、`docs/refactor/m3b-e2e-derive.png`（含 ⤷ derived from 行）。
