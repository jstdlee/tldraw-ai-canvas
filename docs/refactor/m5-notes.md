# M5 施工记录（atomic-pipeline，分支 refactor/atomic-pipeline）

规格：`docs/PLAN-atomic-pipeline.md`（唯一活规格）。输入：M4 `m4-notes.md`（含遗留清单）。chart 原子家族一棒交付（`5f26b2a`，1147/1147 全绿），本棒收尾 Full run + 文件模式。

## 交付

1. **编译门修复（上一棒的导入/补丁残缺）**：`ImagePipelineSidebar.tsx` 的 `IconPlay` 实际未导入（补丁条件判断失效）；`DataNodes.tsx` Table 卡 execute 的 `previewNote` 被 lastInfo 引用但 execute 分支补丁未落。按该文件现状补齐：execute 里第三数据源（`source === 'data'`）走 `apiPipelineDataFile` 取 ≤10k 头部预览，`previewNote = " · data/<file> (first N rows)"`；source 分段选择器加 `data/` 档；layout 的 file 行预算把 `data` 档算进去。
2. **文件模式（data/ 声明制）**：`server/dataFiles.ts`——目录列表（仅 `.csv/.tsv/.txt`、不递归）+ ≤10k 行逐行头预览 + 路径守卫（`resolveDataPath`：限 DATA_DIR 内直接文件名，拒绝绝对路径/`..`/任何分隔符/白名单外扩展名，缺失文件给结构化 ConfigError）。路由 `GET /api/pipeline/data-files`、`GET /api/pipeline/data-file`。Table 卡 picker 列 server 声明文件。
3. **Full run（整图在 server 跑）**：`shared/fullRun.ts`（契约 + `validateFullRunRequest` + Kahn 拓扑序/环检测 + 徽标摘要文案）、`server/fullRun.ts`（执行器）、`client/pipeline/fullRun.ts`（序列化 → `POST /api/pipeline/fullrun` → 全卡 running→摘要徽标、chart 卡回填 chartData）。大帧只存在于进程内（worker stdin / server 字符串），浏览器只见摘要（≤10k 采样 + chart 聚合数据）。内容寻址 memo：同类型+同设置+同输入哈希命中 `cacheHits`（徽标 "cached"）；错误只跳自身下游（"skipped"），图继续跑逐卡上报；白名单外节点/算子报结构化 `unsupported in full run: …`。
4. **worker 等价实现**：`worker/worker.py` `cmd:"atom"` 分发表——DataPipe 卡（声明源即读步骤，source=inline 走全量 csv、=data 走 worker cwd=DATA_DIR 的相对路径）+ select/drop/rename/filter/regexp/sort/dedupe/head/skip_first/groupby/pivot/unpivot + 三 chart 原子，pandas 全量计算；code 节点（py/js）走既有 venv/moejs 通路，`fullrun:true` 下回传全量 csv + `ru_maxrss` 峰值内存。**本棒修掉上一棒冒烟漏掉的三个真 bug**：
   - atom 成功回复缺 `ok:true`，而 server/fullRun 判 `reply.ok`——按现状会全军覆没；
   - chart 通路读 NaN 裸单元格：`str(nan)='nan'` 回灌 `_finite` 得 float NaN，`json.dumps(allow_nan=False)` **直接打死 worker**（下一节点无 worker 可答）。修法：chart 两轴全部先 objectify（notna→""）；main 循环加 `_print_reply` 兜底（序列化失败降级为结构化错误，永不崩进程）；
   - 全量 csv 数字格式漂移（pandas `42.0` vs 浏览器 `String(42)='42'`）：`_csv_text` 按列把整值浮点转 int 再 to_csv，Full run 下游卡看到的就是预览同款文本。另修 `_op_unpivot` 行序（runTable 是逐行展开，pandas concat 是整列拼接，稳定排序对齐）。
5. **路由**：`POST /api/pipeline/fullrun`（校验 400 / 环 400 / 逐卡结果 200）。
6. **测试**：容器内 vitest **101 文件 / 1203 例全绿**（1147 + 56 新）。三组新单测：
   - `tests/fullRunExecutor.test.ts`（16）：请求校验、Kahn 序/环、执行器 memo 命中 cacheHits、unsupported/skipped 传播边界、code+chart 链、12k 行采样 ≤10k、route 三态；
   - `tests/workerAtom.test.ts`（31）：真实 worker 进程逐 kind 与 `runTable`/`prepareChartAtomic` 全量 CSV 对拍（21 个算子 case + 分发/unsupported/结构化错误/图表三 kind/折尾/分桶/空格 null 语义）；
   - `tests/dataFiles.test.ts`（9）：守卫（越界/绝对路径/分隔符/非白名单扩展/NUL/缺失）+ 列表过滤 + 预览截断与 clamp。
7. **e2e**：`tests/e2e/atomic-pipeline-m5.spec.ts` 两条（容器内 playwright，DATA_DIR 确定化）：
   - 1M 行全链：`scripts/genSynthCsv.ts` 合成 1M 行确定性 csv 进 e2e 自己的 DATA_DIR（脚本进 repo，**csv 本体不提交**，data/ 整目录已 gitignore）→ Table 卡（data 文件 + select）→ Code 卡（python 全量 groupby）→ chart_line，点击 sidebar Full run 按钮全图跑通；断言三卡徽标（1,000,000 rows × 2 cols / 12 rows × 3 cols / chart summary）、chartData 落卡且 SVG 渲染、**fullrun 响应体 < 3MB**（唯一过线载荷，摘要级）且每卡采样 ≤10k；耗时/内存写 `test-results/m5-metrics.json`；截图 `docs/refactor/m5-e2e.png`；
   - 文件模式日常态：守卫 API 断言（白名单 400 之外）+ 卡自跑 ≤10k 头部预览、lastInfo 报 `data/synth-10k.csv (first 10,000 rows)`。

## 1M 行实测（容器 wb-ompp，1 worker，2026-12-08）

`test-results/m5-metrics.json`（Full run 服务端计时，不含浏览器往返）：

| 项 | 值 |
| --- | --- |
| 图 | read(data/synth-1m.csv + select) → code(py groupby) → chart_line |
| 服务端总耗时 `totalMs` | **1,422 ms**（读+select 844ms；python 全量 groupby 536ms；chart 3ms） |
| worker 峰值内存 `ru_maxrss` | **364 MB**（364,384 KB；读阶段 242 MB） |
| fullrun HTTP 响应体 | 314,834 字节（≈315 KB，摘要级；原始表 ~25 MB 从未过线） |
| 浏览器侧 | 0 大帧；每卡摘要 ≤10k 采样；chart 卡只见 12 点聚合数据 |
| e2e 全链（含 vite/浏览器） | 4.8 s |

## 坑

1. **atom 回复无 `ok` 字段**（上一棒手工冒烟只核对字段内容，未走 server 的 `reply.ok` 判断）——首次联跑必炸。以后冒烟要走真实调用方路径。
2. **NaN 穿透 json 严格序列化会杀死常驻 worker**：`allow_nan=False` 下一个 NaN 直接让 main 循环抛异常退出（多节点图静默断流）。既有 run 通路也有同样风险，`_print_reply` 兜底后两类 cmd 都免疫。
3. **pandas 数字格式 ≠ JS Number.toString**：int 列没事，float 列整值带 `.0` 尾巴，Full run 下游（code 卡/对拍测试）与浏览器预览文本不一致。`_csv_text` 统一。反向启发：等价实现测试别只对 `rows` 抽样对拍，要拿**全量 csv 文本**对拍才抓得住这类漂移。
4. **tldraw 会剔除视口外形状**：e2e 里 x=1250 的卡在 zoomToFit 前连 DOM 都不存在，断言前先 zoom。
5. **playwright.config 双求值**（M4 已知坑的 DATA_DIR 版）：M5 spec 要往 server 用的 DATA_DIR 写 1M 行文件，mkdtemp 两次求值必炸 → DATA_DIR 也改成按端口派生（`tldraw-e2e-data-${API_PORT}`，rm+recreate），`process.env.E2E_DATA_DIR` 供 spec 读取。跑全套 e2e 前记得清掉上一轮残留的 tsx watch / vite（8795 被占会报 reuseExistingServer）。
6. **vitest 并行文件的 8790 端口竞态**（M4 坑 5 的实锤版）：新增 server/index importer 触发必现 → 新 suite 自带 `API_PORT=8798`。
7. 环境占位符（`{{SECRET_*}}`）会被真实值替换后落进工具输出——源码/命令里绝不把这类 token 当字面量。
8. **全量 e2e 套件首跑记录：274 passed / 3 failed**，失败的 3 条（`control-flow.spec.ts` 的 Code 卡三例：错误横幅行号、超时打断、Python offline）**在 `5f26b2a`（本棒开工点）上同样失败**，且单跑同样红——既有缺陷（execd 侧 JS 错误信息缺 "Line N:" 前缀等），非本期回归。边界（不动 M0-M4 已交付行为）之内不在本棒修，记录在案。其余 274 条（含 M1-M5 全部 atomic-pipeline spec）全绿。

## env 契约（无新增必需）

- `DATA_DIR`（server 与 worker cwd 共用，已存在）；e2e 测试进程经 `E2E_DATA_DIR` 拿同一路径。
- `.gitignore` 已含 `data/`（合成 1M csv 不入库）；`test-results/` 已忽略（metrics json 是本地产物，数值抄入上表与 commit message）。
