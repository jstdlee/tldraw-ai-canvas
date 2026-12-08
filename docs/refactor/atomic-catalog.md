# 原子 catalog（M2 冻结稿 + 裁剪提案）

2026-12-08 · 分支 `refactor/atomic-pipeline` · 规格以 `docs/PLAN-atomic-pipeline.md`（v3 定稿）为唯一活规格。输入：`m0-inventory.md` §4（裁剪候选初稿）、`m1-notes.md`。

**本期只出提案，零删改**：下面所有"不进 catalog / 裁"的判断都只是提案——现有画布节点一个不删、行为一处不改；裁剪执行等 D 点头，属后续里程碑。

## 冻结规则（catalog 文档头声明）

1. **builtin 只出不进**：进入本 catalog 的原子类型从此冻结——不删、不改对外行为；新能力一律走 code node 默认形态，不往 catalog 加新 builtin。
2. **进 catalog 走晋升，永不手加**：一个 code node 形态（代码 + schema + fixture + 版本链）被 ≥3 个不同画布复用（同构命中 N=3，起步阈值）→ 提名晋升为 builtin → 人工点头 → 才进 catalog。无人工点头，永不生效。
3. **原子判定（复述 PLAN）**：builtin 的唯一存在理由 = 高频 + 易错组合子。`>6 参数且无不变量承诺 → 不留`。不变量承诺 = 该组合子承诺了 code node 很难写对的语义（merge 的分支 settle、groupby 的空组/排序稳定性、pivot 的列展开、STOP 传播）。`merge / groupby / pivot` 豁免参数上限。`code` 是默认形态，不参与本判定。
4. **参数口径**：沿用 m0 §4——`shared/nodeSpecs.ts` 中该类型的 fields 数（每字段可接线，等价于一个输入参数）。以下计数为 M2 复核值（code 因新增 inputSchema/outputSchema 由 7 → 9，仍豁免）。

## 白名单（M2 冻结的 builtin 原子）

按 PLAN"高频 + 易错组合子"逐条给理由；"数据管线"范围内收录，AI 卡/图片卡不在本 catalog 范围（画布功能保留，见裁剪名单）。

| # | 原子 | 参数 | 理由（为何高频） | 承诺的不变量（为何易错，code node 难写对） |
| --- | --- | --- | --- | --- |
| 1 | `read_csv`（table 卡的读入形态：inline text / 声明目录文件） | 2–3 | 每条管线的起点；声明制目录读入是安全模型的入口 | 编码/BOM/分隔符嗅探；只准 `data/` 声明目录（越界报错，不是静默读） |
| 2 | `read_file`（file_in，asText/声明目录） | ≤4 | 第二读入路径（文本/文件→表） | 路径收口在声明目录内；二进制/文本分流 |
| 3 | `select`（列选择） | ≤3 | 最高频的列投影 | 列名缺省/重名/顺序保持；列缺失时报错而非静默空列 |
| 4 | `filter`（行过滤） | ≤3 | 最高频的行筛选 | 表达式求值的空值语义（null 不等于 false）；类型强转规则 |
| 5 | `sort` | ≤3 | 排序 | 稳定排序；多键混合类型比较（数字/文本混列的确定序） |
| 6 | `merge` | 2（mode/separator） | 多分支汇流，用户手搓必错 | **分支 settle 语义**（未取分支 STOP 不阻塞）、first/all 模式就绪判定（ExecutionGraph 专用调度，WP36） |
| 7 | `groupby` | 豁免 | 聚合高频 | **空组 / 排序稳定性 / NaN 分组语义**（pandas 细节，code node 每次重写都易错） |
| 8 | `pivot` | 豁免 | 列展开高频 | **列名展开的确定性**（重复索引聚合、空值填充、列排序） |
| 9 | `write`（save/output：落盘 / 导出） | ≤4 | 每条管线的出口 | 只写声明目录；文件名冲突模式（覆盖/序号）；写出编码 |
| 10 | `code`（py/js/ts 默认形态） | 9（豁免） | 复杂逻辑的默认归宿；catalog 冻结后唯一的新能力入口 | lang/timeout/输入输出名端口契约是框架承诺，不是用户每次手写的逻辑 |

白名单合计 10 个。不在白名单、且属于数据管线语义的原生需求（join、union、窗口函数、去重等）**不新增 builtin**：先以 code node 形态存在，同构命中 ≥3 走晋升。

## 裁剪名单（m0 §4 的 10 类，逐条提案——只提案，零删改）

判定一律沿用原子判定；"不进 catalog"指不进入本冻结面，**不是删除画布节点**。逐条为何不进：

| 类型 | 参数（M2 复核） | 提案 | 为何不进原子 catalog |
| --- | --- | --- | --- |
| `chart` | 17 | 不进 | 无不变量承诺（每 kind 一套 x/y 轴配置，本质是 17 个展示参数）。候选拆法（M5 才做）：按 kind 拆薄为 bar/line/pie 各 ≤3 实际参数，或 chart 保持"输出卡"身份（数据管线的终点渲染，不是组合子） |
| `table`（DataPipe） | 13 | 不进整卡；**其 select/filter/sort/groupby/pivot 语义已由白名单拆出** | 一卡 21 op 堆叠（select/filter/sort/groupby/pivot/...），参数无上限趋势；groupby/pivot 虽豁免但混在 21 op 里没有独立契约。白名单 3/4/5/7/8 即其拆薄后的去处；其余 op（fill/pattern/...）按 code node 默认走 |
| `http` | 12 | 不进；候选砍到 method+url+headers+body | extract/selector/attribute/auth 族是抓取参数，本机执行后移交 code node（python/js 完成）更合适；网络卡片承诺的只有"外发、拒 server 型"这一条安全不变量，无需 12 参形态 |
| `image_filter` | 12 | 不进 | 浏览器端图片处理，不在数据管线范围；12 个滤镜参数纯展示调参，无组合子不变量。画布功能保留原样 |
| `for_each` | 9 | 不进整卡；循环语义候选改为"拆表 → code → 并表"的原子+code 组合 | split/collect/resultColumn/noResult 是组合开关而非不变量；循环体执行语义（子图、WP45 timeout/Stop）长在 ExecutionGraph 里，不是这个卡片的参数承诺。拆分等 D 点头 |
| `agent` | 8 | 不进 | AI 卡（tools/model/usage），非数据管线组合子；8 参全是模型调用配置。画布功能保留 |
| `raw_model` | 7 | 不进 | provider/model/settings 全暴露的 AI 卡属性；无数据语义。画布功能保留 |
| `web_search` | 7 | 不进（现状）；候选：provider 收窄到全局配置、fields ≤3 再议 | 4 个参数是 provider 配置，不是组合子逻辑；候选收窄后若 ≤3 参且有"分页/去重"不变量承诺，可重新提名（走晋升通道，不手加） |
| `doc_qa` | 7 | 不进 | AI 卡（文档问答）；chunk/topK/embed 是检索配置，非数据管线组合子。画布功能保留 |
| `text_ai` | 6 | 不进（达线边缘，仍不豁免） | 6 参刚到判定线内，但 operation 枚举 14 种 = 14 个原子堆一卡，无不变量承诺；M2 评估维持不拆不进，M3 AI 场景再决定是否按 operation 拆薄 |

补充两条判定记录：

- `code`：**豁免**（默认形态；lang/source/timeout/outputs/inputSchema/outputSchema 是不变量承诺的载体），进白名单 #10。
- m0 初稿的口径在本期复核中修正一处：`code` 因 M2 新增两个 schema 声明字段由 7 → 9 参，仍属"不变量承诺载体"，豁免结论不变。

## 与 PLAN 机制的衔接

- 本 catalog 是 M2 的**冻结面**：M3（AI 分解）生成的图只允许使用白名单 builtin + code node 两类节点；M4（library 晋升）是 catalog 唯一的生长通道。
- 裁剪名单的每一项都是**待 D 点头的提案**，点头的产出物才是后续里程碑的施工项；在此之前画布全部现有功能不动（PLAN 明令）。

## M5 增补：chart 原子家族（2026-12-08，PLAN M5 授权）

PLAN 的 M5 验收明确包含"chart 原子节点"：按原子判定设计 chart 家族并追加进本 catalog。这不是晋升通道的产物，而是 M5 里程碑授权的一次**白名单增补**（晋升机制从此对 chart 家族照常生效：只出不进，改行为走版本链）。

### 增补的白名单条目（#11–#13）

| # | 原子 | 参数（spec fields 口径） | 理由（为何高频） | 承诺的不变量（为何易错，code node 难写对） |
| --- | --- | --- | --- | --- |
| 11 | `chart_line` | 5（text/x/y/agg/title） | 表格→趋势线是数据管线最常见的终点之一 | **视觉映射语义收敛**：x 列缺失回退、y 列数值回退（沿用 chart 卡 resolveColumns 规则）、非数值/空单元格 = 间隙（null，绝不发明 0）、点数超上限（1000）→ 按行序等宽分箱取均值（大表不炸） |
| 12 | `chart_bar` | 5（text/x/y/agg/title） | 分类对比是第二高频终点 | bar **必聚合**（agg 无 none 档）：同 x 合并后才画，宽表（类别数 > 1000）按值保头去尾并入 `(other)`——1M 行表不可能画出 1M 根柱子 |
| 13 | `chart_pie` | 5（text/x/y/agg/title） | 占比图是第三高频终点 | pie **必聚合**且切片数封顶 12，尾部并入 `(other)`；空类别不成为切片 |

白名单合计 13 个（#1–#10 + #11–#13）。

### 为何三个原子、参数为何敢收敛（豁免/收敛设计说明）

- **拆的是"高频+易错的视觉映射组合子"，不是拆参数堆**：17 参的 chart 卡里真正高频的是 bar/line/pie 三种 kind，每一种都带着一整套易错的列解析与聚合语义（上面"承诺的不变量"列）。三原子各自把"kind 选择"从参数里赶出去（一张卡一种映射），剩下的就是 x/y/agg/title 四个真参数 + 表格 text 兜底字段，全部 ≤6。
- **不豁免、只收敛**：三原子不引用 PLAN 的豁免条款（merge/groupby/pivot 式），靠参数收敛直接过判定线。
- **聚合档位即不变量的一部分**：line 独有 `none`（raw 逐行 + 超限分箱）；bar/pie 无 `none` 档（`none` 输入按 `sum` 处理，向后兼容已保存卡）。这条不对称是设计而非疏漏——raw 的 1M 点柱状图正是 chart 家族要消灭的炸画布形态。
- **渲染无新依赖**：三原子在卡上以自绘 SVG 渲染（`shared/chartAtomic.ts` 出数据、卡组件画 SVG），不引 echarts；主题沿用 M2 的 palette 语义（`getChartTheme`：tldraw 主题的 blue/orange/green… 序列色 + 文本/轴/网格线色）。
- **与全量执行的对偶**：浏览器侧在 ≤10k 预览窗口上出图；server 端 Full run 在**全量数据**上用 pandas 算同一套聚合（worker 的 chart 分发与 `prepareChartAtomic` 同语义，单测对拍），回传的只有聚合结果 + ≤10k 样本。
- **AI 分解（M3b 场景 3）暂不生成 chart 原子**：decompose 白名单与 prompt 仍是 M2 冻结的十原子；chart 家族本期以手加卡与 Full run 为主，进入 decompose 白名单留给后续（catalog 先行、prompt 跟进，避免 M3b 已验收流程回归）。
