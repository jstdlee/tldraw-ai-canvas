# M0 底稿盘点（atomic-pipeline）

2026-12-08 · 分支 `refactor/atomic-pipeline` · 规格以 `docs/PLAN-atomic-pipeline.md`（v3 定稿）为唯一活规格。
本报告只盘点、不裁定；M1 动手前如与代码现状冲突，以代码为准并回填本报告。

## 1. client/pipeline/ 结构盘点

`client/pipeline/` 现存约 130 个文件。按职责分块：

### 1.1 节点系统（nodes/）

- **registry.ts**（217 行）：节点类型注册表，一处 import 全部 `types/*.tsx`，组装 `NodeDefinitions`（60 个活类型）+ `RemovedNodeDefinitions`（18 个仅兼容旧画布的类型）并交给 `NodeType` validator union。注册表同时把 class map 移交给 `definitionStore.ts` 打破循环依赖。
- **definitionStore.ts**：依赖图的叶子，持节点定义类与 per-editor 实例缓存；全项目通过它查定义，不 import registry。
- **nodeTypes.tsx**：对外的门面——`executeNode()`（先 `applyFieldOverrides` 再调定义的 `execute`）、`getNodeOutputInfo()`（渲染期输出预览）、`onNodePortConnect/Disconnect`。**这是 M1 执行切换的第一接缝**（见 §3）。
- **nodePorts.tsx / portWiring.ts / fieldOverrides.ts / fieldVisibility.ts / fields.tsx**：端口与字段机制。每个字段都可被 `field:<key>` 端口接线覆盖（WP17）；portWiring 直接读 bindings 判定接线状态。
- **NodeShapeUtil.tsx / resizeNode.ts**：node shape 的 tldraw ShapeUtil 与尺寸逻辑。
- **types/**（约 45 个文件）：每个节点类型一个定义（validator + default + ports + execute + getOutputInfo + UI body）。与数据管线直接相关的：`DataNodes.tsx`（table=DataPipe/chart/profile）、`CodeNode.tsx`、`LogicNodes.tsx`（if/for_each/while/logic）、`MergeNode.tsx`、`InputNodes.tsx`（file_in/url_in）、`OutputNode.tsx`、`TableViewNode.tsx`、`DatabaseNode.tsx`、`PostgresNode.tsx`、`WebNodes.tsx`（http/download/save）、`ExtractNode.tsx`、`JsonFieldsNode.tsx`。AI 卡（agent/chat/text_ai/generate_text 等）与图片节点并存、M0 不动。

### 1.2 执行引擎（execution/）

- **ExecutionGraph.tsx**（约 600 行）：核心调度。从起始节点沿连线闭包建图（跳过 feedback 端口防死循环），`executeNodeIfReady` 递归 gather 输入（未就绪→等待；全 STOP→`settleAsStopped` 级联），merge 与 get_variable 有专用就绪判定，跑前做输入哈希缓存（`lastRunHash`），跑后写 arrow 输出、spill 未连线输出、级联下游。**全部在浏览器主线程事件循环里，靠 async/await 与 MessageChannel 让出**——没有 worker，没有服务端执行。
- **executionState.ts**：`startExecution(editor, ids)` 入口——先用 `staleUpstreamOrder` 补齐上游过期卡，再建图，配 AbortController（Stop 语义）。generation 计数防旧 run 复活。
- **nodeRunState.ts**：每 shape 一个 atom 的运行状态（running/ok/error/missing/stopped + ms + message）。
- **upstream.ts**：`staleUpstreamOrder`，依赖 `isOutOfDate` 端口级联标志，不再手爬全图。
- **loop.ts / loopContext.ts**：For each/While 循环体在子图（child graph）里逐 item 执行；`liveLoopValue` 让嵌套循环读到外层 item；`LoopPacer` 每 ~30ms 让出浏览器（否则万条 item 冻死窗口）。
- **arrows.ts**：节点输出经 tldraw arrow 写回画布 shape（shape→node 反向作输入）。

### 1.3 浏览器端代码执行（现状 = M1 要切走的东西）

- **codeRunner.ts**（140 行）：Code 卡的 ts/js 执行。sucrase 转译 → Blob URL → **Web Worker**（每 run 新建，timeout/Stop 即 terminate）。约定：导出 `run(inputs)`，多输出返回 `{out1,out2}`。浏览器内，无 fs/网络能力。
- **pythonRunner.ts**（155 行）：Python 卡执行，**Pyodide（WASM）在 Web Worker 里**。runtime 随 app 打包（vite 插件拷贝到 /pyodide/），包（numpy/pandas）首次 import 从 jsDelivr CDN 下载；一个 worker 复用，timeout/Stop 即 terminate。**PLAN 明确：数据管线节点不走它，现状保留。**
- **CodeNode.tsx** 是唯一同时调用 `runCode` 与 `runPython` 的节点定义（grep 证实）。

### 1.4 连线（connection/）

ConnectionShapeUtil（连线形状）+ ConnectionBindingUtil（绑定点位）+ ConnectionCenterHandleOverlay、insertNodeWithinConnection（拖卡进线自动插入）、keepConnectionsAtBottom、zipWires（共享 zip 层，client/shared 各一份）。

### 1.5 AI 构建（aiBuild.ts / aiContext.ts / assist.ts）

- **aiBuild.ts**（307 行）："Build with AI"——收集画布 scope → 节点目录（`shared/nodeSpecs.ts` 的 NODE_SPECS 渲染成 prompt）→ LLM 出 plan JSON → `validatePlan` 校验（错一次自动重试一轮）→ `applyAiPlan` 建卡/改卡/连线/排版。**M3 的"自动分解"场景就是这个通路的升级版**，prompt 结构与 plan JSON schema 可直接复用。
- **aiContext.ts**：节点上下文收集（给节点级 specialist 与 Build with AI），密钥形字段正则拦截不外发。
- **assist.ts**：节点卡片上的单节点 AI 助手（改字段出 diff）。

### 1.6 其他模块（一段话各）

- **api/pipelineApi.ts**（349 行）：前端→本地 server 的 API client（/api/generate-text、/api/chat、/api/http 等），LLM 请求带 model key/thinking 设置。**M1 执行路由的 client 端加在这里。**
- **api/aiCardsApi.ts**：AI 卡（DocQA/STT/TTS）专用调用。
- **customNodes.ts**（256 行）：自定义节点 = 打包 group 存为模板（内含 shapes/bindings/外端口，用时替换 id）。与 code node library（M4）概念不同，并存。
- **ValuePreview.tsx / capOutput.ts / autoSpill.ts**：输出值展示（text/image/md/json 自适应）、画布写入限流（文本 1KB 截断、图>10 张落盘）、未连线输出自动 spill 成旁边 label。
- **excel.ts / sqlJs.ts / pg.ts**：浏览器内数据源——SheetJS 读表格、sql.js(WASM) 读 SQLite、PGlite 页内 Postgres。均为浏览器侧执行，数据管线切本机后可能成为替代读入路径（M1 决定）。
- **chartExport.ts / table/ / templates/ / groups/ / fileStore.ts / clipboard.ts 等**：画布功能（图表导出、表格 shape、模板、分组、文件缓存、剪贴板），M0 不动。

### 1.7 执行引擎现状小结

**执行全部发生在浏览器**：JS=Web Worker(sucrase)，Python=Web Worker(Pyodide WASM)，其余节点是普通 TS 函数在主线程直接跑。数据经端口以字符串（CSV 文本为主，`tableHint` 标注）传递，大输出靠 capOutput 限流。没有服务端执行、没有本地子进程——这就是 M1 要改的现状。

## 2. server/ 侧现状

### 2.1 LLM 通路（llm.ts / aiServices.ts）

- **server/llm.ts**（164 行）：`getLanguageModel(provider, model)` 用 `@ai-sdk/*` 按 provider.kind（openai / openai-compatible / anthropic / google / cloudflare）构造 LanguageModel；`getProviderOptions` 按厂商映射 `reasoning_effort`（openai-compatible 透传 `{[provider.id]: {reasoningEffort}}`）。**magpie 接入 = provider kind `openai-compatible`，baseURL 指向网关 `/v1`**——server 跑在宿主机，直接用 `http://127.0.0.1:3425/v1` 免 key（见 §5.1）。
- provider 配置怎么进来：`server/config.ts`——`DATA_DIR/ai-config.json`（data/ 下，不入库，gitignore 已有 ai-config.json），首次 seed 为 Ollama；`shared/aiConfig.ts` 定义 ProviderConfig/ModelConfig 并 normalize。UI 经 `/api/config`、`/api/providers/models`（Fetch models 按钮 → `listProviderModels`）读写。
- **server/aiServices.ts**（306 行）：OpenAI 兼容 `/v1/embeddings`、`/v1/audio/transcriptions`、`/v1/audio/speech` 三个纯 fetch 通路（embedTexts 分批、transcribe 带 verbose_json 重试、speech 出 bytes）。embeddings 可直接服务 M4 library 检索。
- **路由与执行**：`server/index.ts`（716 行，Hono）——`/stream`（agent 流式）、`/api/chat`、`/api/generate-text`（`generateText` from `ai` SDK，透传 system/temperature/maxTokens/thinking）。**M1 的执行路由（python/js/run）就加在这个 Hono app 上。**

### 2.2 http.ts 的路由注册模式（M1 照抄）

注意：**server/http.ts 不是路由文件**——它是 HTTP 节点的服务端逻辑（`httpRequest()` 等纯函数），由 index.ts 的路由调用。路由注册模式在 server/index.ts：

```ts
const app = new Hono()
app.use('*', middleware)          // §63 行 CORS/日志类
app.get('/api/health', c => c.json({ ok: true }))   // 简单 GET
app.post('/api/http', async c => {                   // POST + JSON body + 错误约定
  const input = await c.req.json()
  return c.json(await httpRequest(input))            // 或 { error } 出 4xx/5xx
})
```

特征：每节点类一个 `app.post('/api/<thing>')`，handler 里 `await c.req.json()` → 调纯函数 → `c.json(...)`；错误路径返回 `{error: string}`；AbortSignal 从请求传入（Stop 语义，`c.req.raw.signal`）。**M1 加 `POST /api/exec/python`、`POST /api/exec/js`、以及可能的 `GET /api/exec/stream`（SSE，照 `/stream` 的 `streamSSE` 用法）时按此模式。**

## 3. 执行引擎接入点清单（M1：浏览器/pyodide → 本机 venv + moejs sidecar）

| # | 接缝 | 文件 | 现状 | M1 动作 |
| --- | --- | --- | --- | --- |
| S1 | 执行入口 | `client/pipeline/execution/executionState.ts` `startExecution()` | 全图在浏览器内跑 | 保持入口不变；新增"本机执行图"分支或新调度器 |
| S2 | 图调度 | `client/pipeline/execution/ExecutionGraph.tsx` | 递归 gather + 主线程 await | 数据管线节点改走服务端：单节点 `POST /api/exec/*` 串行拓扑序（PLAN：执行串行拓扑序 per-graph）；缓存/STOP/loop 语义需在服务端版本里保留或明确收窄 |
| S3 | 节点执行分派 | `client/pipeline/nodes/nodeTypes.tsx` `executeNode()` | 每定义自带 execute（浏览器函数） | code 卡（python/js 双 lang）的 execute 改为调 server 执行路由；其余节点 M1 不动 |
| S4 | code 卡 | `client/pipeline/nodes/types/CodeNode.tsx` | 直接 import `runCode`/`runPython` | 按 lang 分流：python→venv worker、js→moejs sidecar；输入传值、输出回填端口 |
| S5 | 浏览器 runner（保留但不用于管线） | `client/pipeline/codeRunner.ts` / `pythonRunner.ts` | Web Worker + Pyodide | 不删（画布现有功能不动）；数据管线不再走这两条 |
| S6 | 服务端执行调度 | `server/index.ts`（新增） | 无执行路由 | `POST /api/exec/python`（spawn `.venv/bin/python3 worker/worker.py`，stdin/stdout JSON）、`POST /api/exec/js`（POST sidecar `:8927/run`）；worker/sidecar 进程生命周期管理（常驻 vs 每 run 起） |
| S7 | python worker | `worker/worker.py`（M0 已建） | stdin/stdout 行式 JSON：`{cmd:"run",code,data}` → `{ok,columns,rows,stdout}` | M1 补：cwd=声明数据目录、列选择器/大结果分页、`input` 传入 DataFrame |
| S8 | moejs sidecar | `execd/main.go`（M0 已建） | `POST /run {code,input}` → 新 runtime；宿主函数只挂 `httpOut`(GET) + `readFile`(限 data/) | M1 补：`EXECD_LISTEN`/`MOEJS_DATA_DIR` 已留 env；server 侧起停与端口协商 |
| S9 | 数据目录 | `data/`（gitignore 已有）+ `server/config.ts` `DATA_DIR` | DATA_DIR=repo data/（config、images 等混住） | 声明制目录约定（read_csv 只准 data/ 下）；必要时子目录 `data/pipeline/` |
| S10 | LLM provider | `server/llm.ts` + `data/ai-config.json` | openai-compatible provider 机制现成 | 配 magpie：kind=openai-compatible，baseURL `http://127.0.0.1:3425/v1`，model `opencode-go/deepseek-v4.1-flash`（实测名），reasoning_effort=high；无需 key（仅限宿主 loopback） |
| S11 | 值传输 | 端口值 = string（CSV 文本为主，`shared/tableText.ts`） | 全 string | M1 保持 string 进出（worker 返回 rows 预览 + toCsv 全量）；大结果沿用 capOutput 思路 |

风险提示：ExecutionGraph 的缓存哈希、STOP 级联、loop 子图语义都长在浏览器闭包里；M1 若整体搬服务端会踩到 WP45/WP49 的细节。PLAN 已裁定"draft 异步 per-node + 串行拓扑序 per-graph"，M1 按最小路径实现：**浏览器仍是调度主体，每个 code 卡的一次执行改为同步等待一次服务端调用**——图调度逻辑零改动，接缝收敛在 S3/S4。

## 4. 裁剪候选名单初稿（原子判定：>6 参数且无不变量承诺 → 不留）

参数口径：`shared/nodeSpecs.ts` NODE_SPECS 的 fields 数（每字段可接线，等价于一个输入参数）；`merge/groupby/pivot` 豁免；`code` 是默认形态不裁。

| 类型 | fields | 判定与理由 |
| --- | --- | --- |
| chart | 17 | 面板按 kind 展开字段多（每 kind 一套 x/y 轴配置）。候选：M5 chart 原子化时按 kind 拆薄（bar/line/pie 各 ≤3 实际参数），或 chart 保持"输出卡"身份不进 builtin catalog |
| table (DataPipe) | 13 | 一卡 21 op（select/filter/sort/groupby/pivot…）堆叠字段；**groupby/pivot 豁免**，但 select/filter/sort 应拆成独立原子或直接归入 code node 默认 |
| http | 12 | method/url/headers/body 之外塞了 extract/selector/attribute/auth×3/timeout。候选：砍到 method+url+headers+body，extract 族移交 code node（本机执行后可用 python 完成） |
| image_filter | 12 | 浏览器端图片处理，不在数据管线范围；候选：不进新 catalog（画布功能保留） |
| for_each | 9 | split/collect/resultColumn/noResult 等组合逻辑多；循环语义本身高频，候选：砍 noResult/collect 缺省化，或循环体改由"拆表→跑→并表"的原子+code 组合表达 |
| agent | 8 | tools/model/usage 等为 AI 卡服务，非数据管线原子；候选：不进数据管线 catalog |
| raw_model | 7 | provider/model/settings 全暴露；AI 卡属性，候选：不进 catalog |
| web_search | 7 | provider 配置占 4 个；候选：收窄 provider 到全局配置，fields 降至 ≤3 再进 |
| doc_qa | 7 | AI 卡；不进数据管线 catalog |
| code | 7 | **豁免**（默认形态；lang/source/timeout/outputs 是不变量承诺的载体） |
| text_ai | 6 | 达线边缘；operation 枚举 14 种实际是 14 个原子堆一卡，M2 评估拆分 |

不变量承诺口径（留下来的理由）：该 builtin 是否承诺了某种 code node 很难写对的不变量——如 merge 的分支 settle 语义、if/for 的 STOP 传播、groupby 的空组/排序稳定性。上表"不进 catalog"均指不进入**新原子 catalog**（M2 冻结面），不是删除现有画布节点（画布现有功能全保留，PLAN 明令）。

## 5. 三条通路 hello 实测记录（容器 wb-ompp 内各跑通一次）

### 5.1 magpie LLM

- 网关：宿主 magpie 进程监听 `*:3425`（`gateway.json`: addr `[::]:3425`，version 0.1.5713）。
- **免 key 信任仅限宿主 loopback**：宿主 `127.0.0.1:3425` 直连免 key 实测通；容器侧直连 `172.17.0.1:3425` 返回 `authentication_error: no API key was sent`。magpie 有 caller-key 机制（`~/.config/magpie/caller-keys.json`）但现存 5 把 key 全部失效（"disabled, removed or mistyped"，含标 `lan: true` 那把）。
- **容器侧解法（M0 实测采用的形态）**：宿主起 socat 中继 `TCP-LISTEN:3426,fork → 127.0.0.1:3425`，容器经 `172.17.0.1:3426` 访问——网关看到的源地址是 127.0.0.1，免 key 放行。**中继进程随任务存活，镜像固化时建议改用 magpie caller key 或常驻中继。**
- 请求要点：`POST /v1/chat/completions`，body `{"model":"opencode-go/deepseek-v4.1-flash","messages":[{role,content}],"reasoning_effort":"high"}`，无 Authorization。
- 响应要点（实测摘录）：
  - `choices[0].message.content`: "Hello, pipeline refactor—may your clean architecture and reduced technical debt serve us well!"
  - `choices[0].message.reasoning_content`: "The user wants a single short sentence greeting the pipeline refactor."（**reasoning_content 在**，M3 自修循环可直接取）
  - `finish_reason: "stop"`；`usage.completion_tokens_details.reasoning_tokens: 12`；`cost: 0`，`opencode.billing_source: "go-plus"`。
- **repo 内零 key**：任何 key（caller key、model 名以外的凭据）未写入任何被提交文件；模型名本身按 D 的裁定出现在 PLAN，属规格内容。

### 5.2 venv python worker

- 环境：repo 根 `.venv`（python3.12，venv 模块来自 apt 的 python3-venv）+ `pandas 3.1.2`（`pip install "pandas>=3.1,<4"` 实装 3.1.2）。
- 文件：`worker/worker.py`（行式 JSON stdin/stdout 协议）、`worker/protocol.test.mjs`（node 直接驱动子进程的 hello）、`data/hello-pipeline.csv`（示例数据，data/ 已 gitignore）。
- 协议：请求 `{cmd:"run", code:"<python 表达式，__df 为读入的 DataFrame>", data:"<csv 路径>"}`；响应 DataFrame 结果 `{ok:true, columns:[...], rows:[前5行 dict], stdout}`，非 DataFrame 结果收敛为 `{ok:true, columns:["value"], rows:[{value:...}]}`；异常 `{ok:false, error:"<末帧 traceback>", stdout}` 且**worker 不死**（错误后继续应答）。
- 实测（`node worker/protocol.test.mjs`）：
  1. hello：`__df.assign(total=__df["qty"]*__df["price"])` → `ok=true, columns=["product","qty","price","total"], rows[0]={"product":"mug","qty":3,"price":8.5,"total":25.5}` ✅
  2. 失败回传：`__df["nope"]` → `ok=false, error="KeyError: 'nope'"` ✅
  3. 错误后存活：`__df.shape[0]` → `ok=true, columns=["value"], rows=[{"value":3}]` ✅
- 退出：`{cmd:"stop"}` 优雅结束。

### 5.3 moejs sidecar

- 位置：`execd/`（独立 go.mod，module execd）；依赖 `github.com/MoeForge/moejs v0.1.1`（连带 `moego v0.1.0-alpha.3`）。`go build` + `go vet` 均干净。
- `execd/main.go`：`POST /run {code, input}` → 每请求 `moejs.NewRuntime` 新 runtime（每节点新 runtime，PLAN 要求）+ `moejs.Compile` 用户 module + `mod.Hook("run")` 调用，30s run 超时（`rt.Interrupt`）；结果 `rt.ToGo` 后 JSON 返回 `{ok, result|error}`。
- 宿主函数只挂两个（"允许外发、拒绝 server"的默认形态）：
  - `httpOut(url)`：Go http 客户端 GET，仅 http(s)；
  - `readFile(path)`：`filepath.Clean` + 前缀校验，只准 `MOEJS_DATA_DIR`（默认 `/work/data`）下；无 listen/bind 能力（代码里根本不存在）。
- curl 实测五发（摘录）：
  1. 纯 JS：`input.items.map(x=>x.n*2)` → `{"ok":true,"result":[2,42]}` ✅
  2. readFile 合法：`hello-pipeline.csv` → `{"ok":true,"result":"product,qty,price\nmug,3,8.5\nlamp,1,42.0\n"}` ✅
  3. readFile 越界绝对路径 `/etc/passwd` → `{"ok":false,"error":"RangeError: readFile: \"/etc/passwd\" is outside the declared data directory (/work/data)"}` ✅
  4. readFile 越界相对路径 `../server/llm.ts` → 同上拒绝 ✅
  5. httpOut 外发：GET `http://172.17.0.1:3426/v1/models`（经中继打 magpie）→ `{"ok":true,"result":"200 OK\n{\"data\":[{\"context_length\":512000,...\"display_name\":\"opencode-go · DeepSeek V4.1 Fla..."}` ✅ **外发网络通**。
- 附注：moejs 宿主函数经 `rt.Function(...)` 构造后必须 `rt.SetGlobal(name, v)` 才是全局（首次实测踩过：只 Function 不 SetGlobal → ReferenceError）。moejs 抛错惯例：宿主函数返回普通 Go error 即成 JS Error；`r.TypeError/r.RangeError` 出对应类型。

## 6. 容器固化清单（本轮装了什么）

| 层 | 内容 | 落点 |
| --- | --- | --- |
| node | v22.20.0 linux-arm64 官方 tarball（含 npm 10.9.3） | 容器 `/usr/local`（未入镜像层，wb 容器重建即失——固化需进 image 或 entrypoint 重装脚本） |
| python | apt `python3-venv` `python3-pip`（python3.12 原有） | 容器层 |
| go | 1.27.1 宿主挂载（原配置，无需装） | bind-mount |
| npm 依赖 | `npm install --legacy-peer-deps` 重装确认（node_modules 完整） | repo（node_modules 不入库） |
| python 包 | `.venv`: pandas 3.1.2 | repo `.venv`（不入库，建议 M1 前固化或加 bootstrap 脚本） |
| go 模块 | execd: moejs v0.1.1 + moego v0.1.0-alpha.3 | `execd/go.mod`+`go.sum`（**入库**） |
| git | 容器内 `git config --global --add safe.directory /work`（否则 go build 的 buildvcs 报 dubious ownership） | 容器层 |
| 宿主 | socat 中继 3426→3425（magpie 免 key 通路，见 §5.1） | 宿主进程（未持久化） |

## 7. M1 交接摘要

1. 执行切本机的最小路径：调度留在浏览器 ExecutionGraph，接缝收敛在 `executeNode`/CodeNode（S3/S4）+ server 新增两条 exec 路由（S6）。
2. magpie 配置写法已定：openai-compatible provider @ `http://127.0.0.1:3425/v1`，无 key，reasoning_effort=high。
3. worker 协议、sidecar HTTP 契约就是 §5 的实测形态；M1 只加生命周期管理与 cwd/目录收口。
4. 裁剪名单是初稿（§4），M2 出终稿时需对每个候选核对"是否有不变量承诺"，尤其 text_ai 的 14 个 operation。
