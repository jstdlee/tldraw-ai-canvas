# M4 施工记录（atomic-pipeline，分支 refactor/atomic-pipeline）

规格：`docs/PLAN-atomic-pipeline.md`（唯一活规格）。输入：M3b `m3b-notes.md`（含遗留清单）。

## 交付

1. **M3b 残渣清理**：`git rm library/add-total-column.v2/v3/v4.json`（e2e byproduct，种子 v1 保留）。根因修掉：playwright.config 给 e2e API server 设独立 `OMPP_LIBRARY_DIR` 临时目录，并把种子 v1 **复制**进去（derive spec 仍能选中它），此后所有 e2e 写入都落在临时目录。回归：两条 M3b e2e 绿。
2. **晋升机制（数据驱动提名）**：`server/codeLibraryUsage.ts` —— `library/usage.json` 使用记录（最小侵入：条目文件永不被使用事件改写）。每次 **verified** codegen/derive 登记一个事件：
   - derive 成功 → key = **来源条目 id**（条目被复用了）；
   - 全新生成 → key = `task:<任务描述指纹>`（大小写/空白/标点归一的 token 集合）——同指纹即计入 `task` 字段相同的 library 条目；
   - 去重 = (key, cardId+codeHash) 指纹：同一卡同一代码不算两次。
   计数 ≥ `PROMOTION_THRESHOLD`(=3) 的条目进提名。`GET /api/pipeline/library` 每条附 `uses`/`builtinCandidate`，响应带 `promotionThreshold`；`POST /api/pipeline/library/nominate` 在**条目自己的文件**里写 `builtinCandidate: true`（真 builtin 化仍是人工后续）。UI：Code 卡 library 面板顶部"Promotion nominations (used ≥ 3×)"区（条目名 · 版本链 · 次数 · Mark builtin candidate 按钮；提名行数缓存为 shape 字段 `promoRows`，配合卡片的固定 px 高度预算）。
3. **`*.pipeline.json` 导出**：`shared/pipelineExport.ts`（契约：format `ompp-pipeline` v1；nodes 带完整卡片 props——code 卡的 code/双 schema/fixture/status/schemaVersion 全保留；只裁 volatile 运行结果 lastOutputs/logs/error/aiRun/fixtureResult/carryOn，同图两次导出可干净 diff）；edges 为连接形状的 start/end 绑定；variables 为 set_variable 卡（名字 + 末次运行值快照）。`client/pipeline/pipelineExport.ts` 纯前端序列化 + 触发浏览器下载；入口在 pipeline sidebar headerActions（完整态）与 railTop（rail 态），不新增 server 路由。`readPipelineExport`/`validatePipelineExport` 做 roundtrip 校验。
4. **U+2026 谜团 —— 已结案（根因：代码文本路径缺陷，已修）**
   - 错误串 `Line 2: SyntaxError: invalid character '…' (U+2026)` 由 `shared/codeRun.ts` 的 `formatCodeError/pythonErrorInfo` 格式化，源是 **venv python worker 对用户代码的编译期失败**（`File "<code>", line N`），14ms 即为秒败的解析错误。
   - 根因链：prompt 模板用 `…` 充当入口骨架占位（decompose.md 的 `def transform(df): …` / `run(inputs…) { … }`、reply 示例里的 `"text":"product,qty,price\n…"`；langRules 同样内嵌）→ 模型照抄骨架把省略号带进真实代码 → 代码文本路径（parseDraftJson → seedCode → 探针/卡片/runners）无任何清洗 → 某次真实执行解析失败。M3b 里"没有已知路径对该卡发起 run"的疑问也对上了：decompose 的 `ensureRan(上游)` 用 `startExecution(源节点)` 取真实样本，而执行图会**顺流跑完下游**——即把当时的 draft 代码卡真跑了一遍，失败记录就落在它头上（无日志的路径）。
   - 显示层排查结论：CodeArea 是受控编辑器，无截断写回路径；全库唯一的 `slice+…` 截断都在 label/预览层，从不写 `node.code`。
   - 修复：`sanitizeGeneratedCode` 在两个入口（parseDraftJson、seedCode 路径）清洗——`…`→`...`、NBSP→空格、零宽/控制字符删除，**真实字符串内容不动**（弯引号/破折号保留）；同时把四个 prompt 模板里的占位省略号全部清除（骨架改写为要求真实 body，reply 示例补全为具体表格）。未验证 run 的历史记录无落盘（run 状态是会话内存，非 shape 字段），repo/画布数据无需清理。
5. **测试**：容器内 vitest **97 文件 / 1133 例全绿**（1109 + 24 新：usage 记录/指纹/去重/阈值/文件 IO/原地标记 13、导出契约+roundtrip 6、sanitize 3、usage 流程钩子 3、route 提名 2 改 1 增）。e2e 新增 `tests/e2e/atomic-pipeline-m4.spec.ts`（**不依赖 LLM**）：导出（点击 sidebar 按钮 → 下载文件 → 校验 code 契约字段/边/无 volatile）+ 晋升面板（种 usage.json → 提名区可见 → Mark builtin candidate → 文件与列表落 flag → picker 仍可用），截图 `docs/refactor/m4-e2e.png`。M3b+M4 四条 e2e 同轮全绿。

## 坑

1. **playwright.config 模块被求值两次** → `mkdtempSync` 生成两个不同临时目录：API server 拿一个、测试进程拿另一个（M3b 纯 API 断言测不出来；M4 首次直接读写文件立刻爆雷）。修法：library 目录改为**按端口派生的确定性路径**（`tldraw-e2e-library-${API_PORT}`，rmSync+mkdirSync 重建），两次求值得到同一路径。DATA_DIR 的 mkdtemp 保留（server 只用它，无跨端读写）。
2. e2e library 起初为空目录，M3b derive spec 依赖种子 v1 → config 里把种子**复制**进临时目录（repo library 保持只读）。
3. 提名按钮点击与紧随其后的 radix picker 打开相互踩（TldrawUiButton 点击后下一拍 radix 才能再开）——spec 把 picker 检查挪到 mark 之前，先开先断言再 Escape。
4. M4 提名测试需先 zoom 到卡（AI block 高，未缩放时低处行落在固定底栏下方，点击永不 stable——M3b 工具栏溢出问题的同族表现）。
5. 单测并行 worker 的 8790 端口竞态偶发一红（本文件族测试注释里已知的既有模式），重跑即绿，与本期改动无关。
6. 环境占位符（`{{SECRET_*}}`）会被真实值替换后落进工具调用 —— 写测试时务必避免把这类 token 当字面量写进源码/命令（本次在 usage 测试里踩过一次并立即清洗，文件内现已无任何 secret 字节）。

## env 契约（无新增）
`OMPP_LIBRARY_DIR` 沿用 M3b；e2e 额外通过 `E2E_LIBRARY_DIR` 把同一目录暴露给 spec 进程。
