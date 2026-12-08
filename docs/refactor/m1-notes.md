# M1 施工记录（atomic-pipeline，分支 refactor/atomic-pipeline）

规格：`docs/PLAN-atomic-pipeline.md`（唯一活规格）。施工图：`m0-inventory.md` §3 接缝清单 S1-S11。

## 交付

- **server 两条执行路由**（S6）：`POST /api/exec/python`、`POST /api/exec/js`（server/exec.ts + index.ts）。30s 请求上限（卡片更短的 Timeout 生效，更长的截到上限），失败一律 `{ok:false, error}` 结构化返回。
- **进程管理**（S6/S7/S8）：server/execProcesses.ts——python worker（长驻行式 JSON 子进程，请求串行；崩溃/超时即杀，下一次请求自动重启）与 execd sidecar（懒起、健康检查复用已有进程、死后重启）；server 启动预热（`warmUpExecProcesses`），server close / SIGINT / SIGTERM 时 `stopExecProcesses()` 收尾（worker 走优雅 `{cmd:"stop"}`，sidecar kill）。
- **前端接缝**（S3/S4）：`CodeNode.execute` 按 lang 分流——py→venv worker、js/ts→moejs sidecar，经 `client/pipeline/localRunner.ts`（与浏览器 runner 同 `CodeRunResult` 形状）。nodeTypes.executeNode / ExecutionGraph（S1/S2）零改动；浏览器 runner（S5）保留不动。
- **worker.py M1 协议**（S7）：`{cmd:"run", code, csv|data, inputs, outNames, maxRows}`；单表达式→eval（DataFrame→table / Series→单列表 / dict→outputs / 其他→value），语句→exec 后按 outNames 收集（DataFrame 值转 CSV 文本）；NaN→null；rows ≤10k 预览窗口 + rowCount 全量；cwd=DATA_DIR（S9）。
- **execd M1**（S8）：`lang:"ts"` 用 moejs CompileTS 原生编译 TS；新增 `log` 宿主函数（console shim 的底座，M0 实测 moejs 不带 console），响应携带 `logs`；async run 的 rejected promise 显式转结构化错误（`rt.Call` 对 async 函数本身不报 rejection 错）。
- **测试**：tests/execRoutes.test.ts（11 例：total=qty*price 正确列 / map 过滤 / console 捕获 / 错误注入 / 无 code 400 / **kill worker & sidecar 后下一次请求自愈**）；tests/e2e/atomic-pipeline-m1.spec.ts 全图 e2e，截图 docs/refactor/m1-e2e.png。

## S1-S11 对应

| # | M1 动作 |
| --- | --- |
| S1 执行入口 | 不动（startExecution 照旧） |
| S2 图调度 | 不动（浏览器仍是调度主体，code 卡一次执行 = 一次同步服务端调用） |
| S3 executeNode | 调用链自动生效（改在 S4 的 CodeNode.execute 内） |
| S4 CodeNode | `runPythonLocal` / `runCodeLocal`（py/js/ts 全走本机） |
| S5 浏览器 runner | 保留不删（codeRunner.ts / pythonRunner.ts 不再被 Code 调用） |
| S6 server 调度 | server/exec.ts 路由 + execProcesses.ts 生命周期 |
| S7 python worker | worker.py M1 协议（csv 串 / inputs / outNames / 10k 窗口） |
| S8 moejs sidecar | lang=TS、log 宿主函数、logs 回传；EXECD_LISTEN/MOEJS_DATA_DIR 由 server 注入 |
| S9 数据目录 | worker cwd=DATA_DIR；execd MOEJS_DATA_DIR=DATA_DIR（readFile 收口保持） |
| S10 LLM provider | 本期不接（M3） |
| S11 值传输 | string 进出：worker 返回 columns/rows，localRunner 转 toCsv 下传 |

## 坑

1. **moejs 无 console**（engine/realm.go 注明 host 才装）→ execd 提供 `log` 全局，server 组装模块时加 `const console = {log, info: log, warn: log, error: log}` shim。
2. **`rt.Call` 对 async 函数返回 Promise 本体**：fulfilled 时用 `moejs.PromiseResult` 解包；**rejected 时 Call 不报错**（直接 ToGo 出 `{}`），必须检查 state==Rejected 并经 `rt.Get(reason,"message")` 取消息（`reason.String()` 只是 "[object Error]"）。
3. **moejs 有 `CompileTS`**：server 无需引 sucrase，TS 卡直接进 sidecar。
4. **外部 SIGKILL 的竞态**：`process.kill(pid)` 后 `proc.killed/exitCode` 不同步（exit 事件未派发时进程还是"当前"的），manager 对 "exited before replying / not accepting requests" 做一次换新进程重试——下一次请求必成功（测试证明）。
5. **`app.request()` 不带 Host 头**（本地守卫 403）→ 测试显式传 `host` 头；`export const app` 供测试用。
6. **e2e 环境**：容器缺 playwright chromium（宿主 1243 版 docker cp 进去 + `playwright install-deps`）；样式面板常驻右上，截图前换宽 viewport 让位。
7. worker 输出 NaN 会产生非法 JSON（`json.dumps` 默认放行 NaN）→ 程序里 `where(notna, None)` 先清洗。

## 遗留（M2+）

- fetch() 在 moejs 里不可用（Code 卡 AI 提示词仍宣称可用）；httpOut outbound 仍在。
- >10k 行的全量回传（本期 rows 窗口即预览）；read_csv 节点化 / 声明制目录选择器。
- worker pandas import 在 spawn 时付一次性成本（已由启动预热摊掉）。
