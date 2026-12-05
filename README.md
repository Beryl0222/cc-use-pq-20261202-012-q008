# Market Lingo 多语种商品文案校对
该工具协助外贸运营人员校对中文商品介绍及英文、西班牙文译文。输入本地商品目录、术语表和成对文案，输出可追溯的句段对应、术语和数量差异及审核记录。它不翻译文本，不连接在线模型，也不自动确认语义不清楚的内容。
## 使用
环境为 Node.js 22 和 TypeScript。锁文件包含编译器及 Node 类型定义。依赖准备完毕后，`npm run build` 编译，`npm test` 运行测试，`npm run accept` 运行从错误译文到修订、发布、重启查询的本地验收。所有命令支持离线执行。
`npm start -- help` 查看命令及参数。默认读取 samples 中的 glossary.json、catalog.json，保存状态至 work/state.json。analyze 只分析输入；create 建立初稿；show 显示原文和译文对应关系、问题原文位置与复核状态。revise 创建新版本并重新分析。进入 review 后，accept-warning 可记录低置信对应的人工核对，严重问题必须通过编辑文案解决。publish 需要当前版本号和报告指纹，发布前重新核验商品及术语。
`condition-demo` 用 samples/promo-catalog.json 与 promo-bad/promo-good 演示“礼盒门槛被删除、发货门槛被改写”从阻断到修订发布的完整流程；analyze/create 等命令可用 `--catalog 目录JSON` 指定其他商品目录（例如 `--catalog samples/promo-catalog.json`）。
published 可读指定发布版本。compare 比较两版问题。audit 查看操作流水，inventory 按商品查看处理状态，export 输出每条文案最近一次已发布内容，可选择 JSON 或 CSV。若编辑了新稿但尚未发布，导出仍使用原发布版本。
## 输入与语义约定
文本位置为原始 JavaScript 字符串的 UTF-16 半开区间。词表用精确归一化词形映射概念，支持中文、英文和西班牙文。概念可拥有不同语言的多个表达及互斥关系。匹配优先保留更完整的连续词形，同一句中相同词形指向不同概念时交给人工复核。
商品目录的 requiredConcepts 必须在原文出现，allowedConcepts 限制可出现的内容，quantities 中的值按件、毫米、克、天登记。双按两件、打按十二件，带双的打按二十四件计算。中文整数及按语言选择的阿拉伯数字小数格式均可解析。当前仅处理肯定式、单一明确值及连续文字，遇到歧义文案请人工改写后复核。没有术语或数量锚点的对应关系会被标为低置信。
分析按句段顺序建立单对单、单对双、双对单和缺失侧的对应。术语与数量分别按对应组检查。问题报告列出定位区间和相关概念，不保证自然语言完整翻译准确性。
## 条件承诺与适用范围
除术语和数量外，系统还抽取“承诺—条件—规格例外”关系：礼盒（gift-box）、快速发货（fast-shipping）等 packaging/shipping 类别概念，以及商品目录 `promises` 登记的概念，都作为承诺锚点。中文（满/达到/至少/不少于/超过/多于/少于/不满/不超过/以上/起、除外/除……外/不含）、英文（at least/minimum/or more/10+、more than/over、less than/fewer than、at most/up to、except/excluding/not applicable to）和西语（al menos/mínimo/a partir de/o más、más de、menos de、como máximo/hasta、excepto/salvo/excluyendo/a excepción de）使用各自习惯的条件表达，标记只在数值附近的窗口内识别并保留原始区间。
数量边界区分 `gte`（达到/至少，含本数）、`gt`（超过，不含本数）、`lte`、`lt`、`eq`：相同数值但算子不同（如“满10件”与“more than 10 pieces”）判为边界变化，并给出买家待遇分歧的具体区间；数值按现有单位换算口径比较，12双与24件、2打与24件视为同一边界。多个门槛用 `且/and/y` 连接为同时满足（and），用 `或/or/o` 连接为任意满足（or），逻辑翻转单独报告。
条件与承诺按证据绑定：同一子句内直接绑定；条件句与承诺句被标点或句末拆开时，若附近候选承诺唯一则跨句绑定；一个条件范围内出现多个承诺且缺少明确并列关系、或条件找不到对应承诺时，不推测最宽/最窄范围，输出阻断问题 `condition-scope-unclear` 并保留全部证据。规格例外（如“定制规格除外”/“excluding custom specs”）只绑定并比较它所在的那个承诺；跨语言比较按对齐组内的承诺概念配对，源端快速发货的例外绝不会与译文礼盒承诺比较。若一句中先写礼盒门槛、后写发货门槛，两个条件分别绑定各自承诺；译文把同一门槛合并套给多个承诺时，会在第二个承诺上报告 `condition-changed` 及错误边界。
跨语言比对输出 `condition-missing`（条件被删除，有门槛承诺被译成人人可享）、`condition-changed`（边界/算子/且或逻辑变化）、`condition-added`（译文新增条件）以及 `exception-missing/changed/added`，均为阻断级；Finding 附带 `conditionChange` 结构化差异（承诺概念、双方条件描述、边界说明），报告 `promises` 字段含两侧全部承诺 claim、条件树、例外和歧义，`conditionComparisons` 给出每个对齐组内每条承诺的比较矩阵与关联问题编号，`show` 视图的 `promises` 段可直接供运营定位“哪个承诺的条件被删除/改变/添加、在哪个边界买家得到错误待遇”。
商品目录可加可选的 `promises` 数组登记必须遵守的条件承诺：`{id, concept, boundary:{kind,operator,value}, logic?, exclusions?, required?}`，其中 boundary.value 与 quantities 一样使用换算后的规范值，exclusions 可填术语编号（如 custom-spec）或规格原文。目录缺少 `promises` 字段、或只有 requiredConcepts/quantities 的历史记录照常解析和运行。条件类阻断问题与其他阻断一样不能由 accept-warning 接受，必须 revise 修订文案、重新分析并使报告无未解决问题后才能 review/publish。
## 持久化
每次更新需要取得本地状态锁，写入独立临时文件后原子替换状态文件。状态包含当前文案、完整历史、每次发布版本与审计序号，并通过摘要和版本关系校验。当前编辑、复核和发布的版本必须一致；旧版发布可独立回读。状态被占用时等待其他操作结束再重试；进程异常退出遗留锁时，由一名管理员在无并发恢复操作的情况下执行 recover-lock。
样例为合成商品及文案，所有数据仅供本地使用。
