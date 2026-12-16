# Changelog

## 0.6.0 — 2026-12-13

**吸收 eda-flow-agent 的五类能力，但按 wishpcb 的“多 skill + 薄编排 + 机器门禁”架构重写。**

- 新增 `pcb-exec`：嘉立创/EasyEDA Pro CLI 的唯一安全执行适配器。支持官方探测器、能力协商、CLI 自有会话、工程/文档 UUID 双锁、白名单操作计划、stdin `--code-file -`、可验证备份、保存后磁盘稳定哈希、读回证据、manifest/current 指针。写入必须显式 `--allow-write`；超时标 `UNKNOWN`，禁止自动重放副作用。
- 新增 `.wishpcb/runs/<run-id>` run 级证据与 `.wishpcb/current.json` 指针；`flow.js` 不再递归选取备份/证据目录里的 PCB。
- `pcb-flow` 新增 `legacy` / `native-v2` profile、`--native`、`--profile`、`--route manual-assisted|auto`，阶段从 7 个调整为 8 个（新增 S4.5），规则扩展至 F001–F030。
- `pcb-layout-rules` 新增电气门禁 `electrical.js`（E001–E009）与美观门禁 `aesthetics.js`（A001–A008）；`mech.js` 扩展 M013–M016，覆盖插拔包络实测、时钟约束、天线净空、电源回路/反馈/去耦。
- `pcb-design-review` 评审包升级到 schema v2，新增 `review-state.js`、`docs-sync.js`、`lib/verdict.js`，支持 fresh verdict、输入/评审包哈希失效、P0/P1 ledger、`open → fixed → verified`、两轮返工升级，以及 DESIGN/BOM/CHECKLIST 三文档同步（R017–R023）。
- 安装器从 5 个 skill 扩展到 6 个；统一回归入口新增 `exec` 套件。当前源码回归 **237 领域用例 + 35 装配器用例全绿**；已安装目录需重新 bootstrap 后再验证。
- 真实客户端写入冒烟必须同时显式传 `--allow-real-client --allow-write`，且只允许系统临时目录内的合成工程；默认 smoke 只打印步骤，不启动客户端。
- 审查后补强：操作计划缺 `projectRoot` 不再崩溃；连续写操作分别记录各自 before/after 磁盘哈希；native-v2 的 `pcb-dump.json` 在布局评分前替换为当前 run 证据；`review.js` 对损坏的 `current.json/manifest.json` 做防护；E005 铜拓扑检查改用空间网格，避免大板上 O(n²) 接触判断。
- P3 样本：`pcb.exportEvidence` 增加 `designRules` 分组，真实导出 `exec/design-rules.json`；`pcb.exportEvidence` 的 capability 检查改为按 `args.groups` 动态判定。`electrical.js` 的 E006 新判定链支持客户端显式阈值、user/frozen 显式阈值、完整 PCB DRC 覆盖证明三类证据；三者都不可用时仍按“未获取”阻断，不从默认过孔尺寸推算，也不猜制造厂阈值。
- P3.2 真实只读 DRC group 采样：默认 `JLCPCB Capability(Two Layers Board)` 的 `checkDetailed({includeGroups:true})` 返回 8 个 group，但不含 annular / Pad Hole Ring / Hole Ring / Via Ring / 环距 / 孔环相关名称；因此当前配置下 E006 不能依赖 DRC group 覆盖证明。E006 增加无过孔板语义：`copper.vias=[]` 时仅记 not-applicable note，不误阻断；缺 `copper.json` 或缺 `vias` 数组仍阻断；DRC 明确报环距违规时即使 `vias=[]` 也阻断。E006 当前仅覆盖 via 环距，不覆盖 through-hole pad annular。
- P3.3 显式 `viaAnnularMinMil` 接入上游链路：`req.json` 新增可选 `electrical_rules`（`via_annular_min_mil` / `via_annular_source` / `via_annular_evidence` / `confirmed_by`，默认全 `null`，Agent 不得自动填）；填了阈值就要求三件套齐全且 source 只允许 `user`/`frozen`、阈值必须为正有限数值（`null` ≠ `0`），否则 `req.js check` 阻断。`placement.js constraints derive` 只在阈值非空时传播为 `constraints.electrical.viaAnnularMin = { value, unit:"mil", source, evidence, confirmed_by }`，`constraints check` 新增 C033（缺人确认）/ C034（值、单位、来源、出处非法，含旧平铺格式缺 source）。`electrical.js` 与 `flow.js` 的消费路径不变（CLI > constraints > lock > design-rules），阈值缺失时 E006 仍 fail-closed。回归新增 24 例（源码 261 领域用例全绿），并对三处新判据做变异测试验证：逐一退回旧行为后 req 3 例、constraints derive 1 例、constraints check 7 例、electrical/flow 各 2 例与 1 例变红。

- P3.4 真实飞线证据接入 route.apply：以安装版 `lceda-pro 4.1.128.eafc08c8` 的 `doc api` 与系统临时目录合成工程只读采样为准，确认 `PCB_Document.getRatlines(options)` 返回分页结构 `{items: IPCB_Ratline[], hasMore, nextCursor?, total?}`（`limit` 必须 1..1000 整数、`cursor` 必须非负整数），`getCalculatingRatlineStatus()` 返回 `'active'|'inactive'`；并实测到关键陷阱 —— `getRatlines({limit:1,cursor:'99'})` 返回 `items:[]` 而 `total:2`，即**空 items 不等于 0 飞线**，且画布未激活时返回 `UNSUPPORTED`/`TypeError` 而非空列表。新增 `pcb-exec/scripts/lib/ratlines.js` 统一判定：manual-assisted 的 `completed` 只在「飞线计算 active + 翻页到 hasMore=false + 权威计数（优先 `total`，无 total 才用完整翻页累计条数）为 0」时成立；计数 > 0 → `manual-required`；`null`/API 不支持/`inactive`/分页截断/`total` 自相矛盾/结构解析不了 → `unknown`，一律阻断且不自动重放。`client/route.js` 的 `manualSource` 改为只读分页采样原始结构（不做判定），`ops/route.js` 的 auto 策略在作业 `completed` 后同样以真实飞线读回决定 `unroutedCount`（作业终态只说明引擎停了）；`exec/route-result.json` 升级为 schema `pcb-exec/route/2`，新增 `unroutedCountSource`、`ratlineCalculatingStatus`、`ratlinePages/Total/Accumulated/HasMore/Truncated`、`ratlineNets`、`reason`、`readError`。`getRatlines` 与 `getCalculatingRatlineStatus` 从 OPTIONAL 提升为 `REQUIRED.route`。`electrical.js` E003 同步收紧：`completed` 还必须带 active 状态、未截断与明确计数来源，`unroutedCount` 必须是可解析数值。回归新增 24 例（源码 285 领域用例全绿），fixture 全部抄自真实采样；变异测试验证：忽略 `total` → 3 红、放过 `inactive` → 1 红、忽略分页截断 → 1 红、退回旧 E003 → 4 红。新增 `pcb-exec/references/ratline-evidence.md` 记录签名、采样原文与判定规则。

- P3.6 修复 P3.5 真机发现的 F023 误报：`manifest.plan.operations[]` 从 `{opId, op}` 扩展为 `{opId, op, effect}`，`effect` 一律由 `planner.effectOf(plan, op)` 写入（`route.apply` 在 `manual-assisted` 下是 `read`、`auto` 下是 `write`），`manifest.strategy` 保留。`flow.js` 的 F023 改为**只针对 `effect === "write"` 的操作**要求 `exec/backup.json`；旧 manifest 缺 `effect` 时按 `manifest.strategy` 回退（`route.apply` + `auto` → write、+ `manual-assisted` → read，策略缺失/未知保守按 write），未知操作名同样保守按 write，`effect` 与操作名冲突时以 `effect` 为准且不放宽写操作备份要求。其余 F023 语义不变：真实写操作缺备份、`sourceSha256 !== backupSha256`、session/identity 缺失仍阻断。修正前默认 manual-assisted 的只读 passed run 会被判 `native.valid=false`，S3/S4/S4.5/S5 门禁全部不跑。文档同步：`pcb-exec/SKILL.md` 铁律 1/2、`pcb-flow/references/native-evidence.md`（新增 manifest effect 契约与读/写操作分类）、`handoff-contract.md` S4.5、`AGENT.md` 与 flow 的 next 命令提示（不再把 manual-assisted 的 `route.apply` 写成需要 `--allow-write`）。回归新增 16 例（exec 3 + flow 13，源码 301 领域用例全绿）；变异测试：退回 `route.apply` 无条件写 → 1 红、放宽 `effect=write` → 6 红、manifest 不记 effect → 3 红。

- P3.7 真机复验 F023 修复 + 板框几何真实导出：（1）在系统临时目录合成已布通工程上跑只读 `route.apply`，真机确认 `manifest.plan.operations[0].effect="read"`、无 `backup.json` 时 `flow.js status --native` **不再报 F023**、`native.valid=true`，`route-result` 为 `completed` / `unroutedCount=0` / `ratlineCalculatingStatus=active`；缺 req/lock/design 导致的 F001/F003/F006/F012 仍在，符合预期。（2）板框证据：以安装版 `doc api` 查询为准，确认板框层 `EPCB_LayerId.BOARD_OUTLINE=11`，可用组合是 `PCB_Primitive.findPrimitives({layers:[11]})` + `PCB_PrimitivePolyline.get(id).getState_Polygon().getSource()`；实测三个坑 —— 摘要 `type` 报 `Region` 但 `pcb_PrimitiveRegion.get/getAll` 返回空、`IPCB_Polygon.discretize()` 返回 `Not implemented`、`getCenter()` 抛 TypeError，且 `TPCB_PolygonSourceArray` 文档声明 SVG（Y 向下）而图元/bbox 用 Cartesian（Y 向上）。新增 `lib/board-outline.js`：只在「单个 R 模式 + rot=0 + round=0」推导矩形，并强制与「原生 bbox 内缩 lineWidth/2」交叉校验，对不上或多图元/非 R 模式/getter 失败一律 `available:false` 并保留原始几何，绝不用 bbox 或 design 尺寸冒充板框。新增 readback group `boardOutline`（沿用 group-aware capability，`REQUIRED.boardOutline=[PCB_Primitive.findPrimitives, PCB_PrimitivePolyline.get]`，只请求 copper 的导出不被误拦），产出 `exec/board-outline.json`（schema `pcb-exec/board-outline/1`，含 source/units/coordinateSystem/outline/bbox/lineWidth/primitives/available/notAvailable/reason/exportedAt），同时请求 copper+boardOutline 时把 outline 写进 `exec/pcb-dump.json`。`aesthetics.js` 的 A005/A006 板框来源改为 `board-outline.json` → `pcb-dump.json#outline` → `copper.json#boardOutline` 三级优先，`board-outline.json` 存在即必须自证可用（available/units/source/outline），损坏或缺字段直接阻断且不退回旧来源，finding 带 `outlineSource`。真机只读导出验证通过（500×350mil 板，outline 0,0-500,350，lineWidth 10，bbox ±5），A005 接受该真实证据。回归新增 18 例（exec 7 + layout-rules 11，源码 319 领域用例全绿），fixture 抄自真实采样；变异测试：忽略 board-outline.json → 7 红、取消 bbox 交叉校验 → 1 红、放过 units 缺失 → 1 红。新增 `pcb-exec/references/board-outline-evidence.md`。

- P3.7a 板框证据边界修复：`lib/board-outline.js` 的 `normalize` 原先用 `p && p.x === undefined ? null : p.x` 三元写法，遇到 `primitives:[null]` 会抛 `TypeError: Cannot read properties of null`；改为逐元素类型守卫，非法元素（null/undefined/非对象/数组）安全记录成字段全 null，并返回 `available:false` + 点名下标的 reason，绝不崩溃、绝不当作可用几何。`client/readback.js` 的 boardOutline 分页收紧：达到 20 页上限仍 `hasMore=true`、`hasMore=true` 却无 `nextCursor`、游标不前进三种情况都标 `truncated:true`，并返回 `pagesRead`/`pageLimit`；`normalize` 见截断直接判 `available:false`，reason 带 `TRUNCATED` 与页数，不再静默截断。回归新增 6 例（含在子进程里用桩 eda 直接跑客户端源码验证分页/截断，共享 harness 是同步的故不引入 async 用例），源码 325 领域用例全绿；变异测试：退回原三元写法 → 7 红、删除截断标记 → 3 红。真实板框样本用例保持不变。

- P3.8a 真实 pad 几何导出 + copper/boardOutline 组合只读闭环：以安装版 `doc api` 为权威，确认 `IPCB_PrimitivePad.getState_Pad()`（`['ELLIPSE'|'OVAL'|'NGON',w,h]` / `['RECT',w,h,round]` / `['POLYGON',src]`）、`getState_Hole()`（`['ROUND',d]` / `['RECT',边长]` / `['SLOT',宽,长]` / `['ROUND_RECT',宽,长,圆角]`，`null` 表示无钻孔）、`getState_HoleOffsetX/Y`、`getState_HoleRotation`、`getState_Metallization`、`getState_PadType`、`getState_SpecialPad`、`getState_PrimitiveLock`，以及焊盘 bbox/位号来源 `PCB_Primitive.findPrimitives({types:['ComponentPad']})`（实测 `types:['Pad']` 返回 total 0，类型名不是 `Pad`）与 `getPrimitivesBBox`。新增 `lib/pad-geometry.js` 规范化：`mount` 只按 `getState_Hole()` 是否为 null 判定（**不看 layer**，实测 through-hole 焊盘 layer=12 而 SMD 是 layer=1），孔径 0/负数/非数值判几何非法（`holeDiameter=null` + `getError`，绝不当 0 也不当无孔），hole 读取失败或旧证据缺 hole 字段 → `mount='unknown'`（不得默认 SMD），POLYGON 外形不做尺寸推导（`shapeSupported=false` 且保留原始 source），bbox/位号缺失写 null + `getError`，绝不用坐标伪造 bbox。`client/readback.js` 的 copper 分组追加真实 getter 与 ComponentPad 摘要分页（上限 50 页，撞上限/游标不前进标 `padSummaryTruncated`；无 `findPrimitives` 时记 `UNSUPPORTED` 且不影响铜导出），`ops/readback.js` 与 `ops/pcb.js` 写证据前统一规范化，copper.json 顶层新增 `padGeometry` 汇总。schema 兼容性判断：只追加可选字段、原字段名与语义未变、现有消费者全部兼容，因此**保留 `pcb-exec/copper/1`**（不 bump），并以回归用例保证旧 copper.json 不会假绿、A005/E005/E006 结论不变。真机只读验证：临时合成工程（0603 SMD ×2 + 自定义 30mil 钻孔 through-hole ×2）执行 `groups=["copper","boardOutline"]`，同一 run 产出 copper.json（4 焊盘：2 SMD `hole=null`、2 through-hole `hole=['ROUND',30]`、bbox/designator 齐全、`padGeometry` 统计正确）、board-outline.json（available，0,0-500,350）与 pcb-dump.json#outline；`aesthetics.js` 对真实数据判 A005 且 `outlineSource=exec/board-outline.json`（4 个焊盘间距 100~175mil 如实报出）；`flow.js status --native` 无 F022/F023、`native.valid=true`，只剩缺 req/lock/design 的 F001/F003/F006/F012。E010 本阶段未启用，仅备齐前置证据。`ops/readback.js`、`ops/pcb.js`（dump / importChanges / layout.apply）与 `ops/route.js`（auto 作业 completed 后的读回）**全部**在写 `exec/copper.json` / `exec/pcb-dump.json` / `exec/pour.json` 前调用 `padGeometry.normalizeCopper`，不留任何一条写旧结构的路径。回归新增 18 例（exec 16 + layout-rules 2），源码 343 领域用例 + 35 装配器用例全绿；fixture 逐字段抄自真实采样，并用子进程 + 桩 `eda` 直接执行仓库自有 `client/readback.js` 源码，确保客户端映射本身不被假 CLI 绕过（第一版变异测试正是靠这条才发现 client 层零覆盖）。变异测试：把 `hole=null` 当孔径 0 → 2 红、不校验孔类型 → 1 红、ops 忽略规范化退回旧 copper 结构 → 2 红、一律判 SMD 忽略孔几何 → 10 红、client 退回旧映射 → 1 红、`ops/route.js` 退回直接写 `rb.value.copper` → 1 红。新增 `pcb-exec/references/pad-geometry-evidence.md`，并在 `electrical-rules.md` 注明 E010 前置证据已具备但未启用。

- P3.8b native pcb-dump ↔ pcb-placement 兼容与硬校验：`pcb-flow` 在 native-v2 下会把 `runs/<run>/exec/pcb-dump.json` 提升为 S3.5 的 `--dump`，但该文件是 `pcb-exec/pcb-dump/1` 格式（`pads` 是数组、器件用 `designator`/`rotation`），与 placement 历史 legacy dump（`pads` 是 id→对象表、器件用 `ref`/`rot`）不同，旧 `loadModel` 会静默得到 `comps>0 / pads=0` 并让 score 全 0 显示"通过"。真机只读采样确认器件↔焊盘归属的权威来源：`IPCB_PrimitiveComponent.getState_Pads()` 返回**截断短 ID**（实测 `"e7"`/`"e8"`，对不回 20 位焊盘图元，与 0.5.1 记录过的归属丢失同源），而 `PCB_PrimitiveComponent.getAllPinsByPrimitiveId()` 与 `PCB_Primitive.findPrimitives({types:['ComponentPad']})` 的 `componentId` 给出完整 ID 且两者集合逐一相等；`getState_Footprint()` 给 `{libraryUuid,uuid,name}`（真实采样 R1→R0603、J1→TH2，remarks 明确是内存态绑定）。据此 pcb-exec 只**追加可选字段**：`components[].ref`（=designator）、`rot`（=rotation）、`footprintName`/`footprintUuid`、`padIds`（由 ComponentPad 摘要的 componentId 反查，摘要不可用时留空数组，绝不用坐标邻近或位号猜），`padGeometry` 追加 `componentCount`/`componentsWithoutPads`/`padsWithoutComponent`，`pcb-dump.json` 追加 `units:'mil'`；已有字段名与语义一字未改，故 `pcb-exec/pcb-dump/1` 与 `pcb-exec/copper/1` 均不 bump，所有 copper/dump 写入路径仍走 P3.8a 的统一 `normalizeCopper`。`pcb-placement/lib/model.js` 新增 native 适配：识别 `pcb-exec/pcb-dump/1` 与 `pcb-exec/copper/1`，按 `padIds` 优先、`componentId` 反查兜底做 **Map O(n)** 归属，映射 designator→ref、rotation→rot、footprintName→footprint、padShape/shapeWidth/shapeHeight→几何、mount=through-hole→`sides:[top,bottom]` 且 hole 取 `holeDiameter`；`pads` 是数组但 schema 不识别、未知 `pcb-exec/*` schema、器件缺 ref/x/y/rotation、器件无归属焊盘、padIds 断链、pad 缺 componentId 或指向不存在器件、同一焊盘归属两器件、`mount=unknown`、`shapeSupported=false`、影响几何的 `getError`、缺 shapeWidth/shapeHeight/x/y/rotation/number、通孔缺有效 holeDiameter、以及"components 非空但转出 0 pads"全部**硬失败抛错**（placement 非零退出 → flow 报 F018），绝不静默假绿；legacy dump 行为一字未改，`toDump` 仍输出 route.py/drc_full.py 依赖的 legacy 格式。真机闭环：临时合成工程（0603 SMD + 30mil 钻孔 through-hole 各一）只读 `pcb.dump` 后，真实 `exec/pcb-dump.json` 经 `loadModel` 得 comps=2 / pads=4、footprint R0603 与 TH2、通孔焊盘 `sides=[top,bottom]` 且 hole=0.762mm、`toDump` 往返 4 焊盘 units=mil；并用真实 dump 跑通 `candidates`（4 个候选）与 `score`（exit 0、ranking 非空）。回归新增 23 例（placement 16 + exec 4 + flow 3），源码 366 领域用例 + 35 装配器用例全绿；变异测试：退回旧 loadModel → placement 13 红 + flow 1 红、把 mount=unknown 当 SMD → 1 红、同时删除归属与 0-pads 两道校验 → 1 红、只删 per-component 归属校验 → 1 红。新增 `pcb-placement/references/dump-formats.md`，并更新两份 SKILL、`pcb-flow/references/native-evidence.md` 的 S3.5 dump 提升说明、`pcb-exec/references/pad-geometry-evidence.md` 的归属章节。E010 本阶段仍未实现。

- P3.8c 实现 E010（through-hole pad annular 通孔焊盘环距）及其完整上游链路，判定口径按监督侧拍板执行、未自行放宽。上游：`req.json` 的 `electrical_rules` 新增可选三件套 `pad_annular_min_mil` / `pad_annular_source` / `pad_annular_evidence`，校验与 `via_annular_*` 完全同构（填了阈值就必须给 source∈{user,frozen}、evidence、以及两组共用的 `confirmed_by`；阈值必须正有限数值，`null` ≠ `0`；全 null 不阻断），`req.js check` 逐项点名。`placement.js constraints derive` 只在阈值非空时传播成 `constraints.electrical.padAnnularMin = {value, unit:"mil", source, evidence, confirmed_by}`，`constraints check` 新增 **C035**（缺 confirmed_by）与 **C036**（value/unit/source/evidence 非法，含 null、0、非 user|frozen），并登记进 RULE_DOC；via 侧 C033/C034 语义不变、两条互不串码。E010 判定链（保守 fail-closed）：① 缺 `copper.json` 或 `pads` 非数组 → 阻断；② 任一焊盘 `mount=unknown` 或缺 mount → 阻断（旧证据不得默认当 SMD）；③ 无 `mount=through-hole` 且 `metallization=true` 的焊盘 → `not-applicable` note（非 error），并声明不覆盖 via 环距；④ `metallization=false` 逐个记 not-applicable note 不阻断，`metallization` 为 null/缺失 → 阻断；⑤ 有合法显式阈值时逐焊盘几何判定，环距 = (min(shapeWidth,shapeHeight) − holeMaxDim)/2（holeMaxDim：ROUND/RECT 取直径或边长，SLOT/ROUND_RECT 取 max(宽,长)），是真实环距的保守下界；仅当 `shapeSupported=true`、`holeType∈{ROUND,RECT,SLOT,ROUND_RECT}`、`holeDiameter>0`、`holeOffsetX=holeOffsetY=0` 且无影响几何的 getError 时才判，其它（偏心孔、POLYGON 外形、字段缺失、几何 getError）一律阻断并写明"无法判定"，不估算；不足则 error 并带 pad id/designator/net/padType/ringMil/thresholdMil/thresholdSource/holeType；`padType=1/2` 不豁免，只在 note/finding 里记录；⑥ 无显式阈值时，PCB DRC 明确报出 pad annular/ring 类违规 → 阻断并引用条数，否则沿用 P3.2 结论（默认 JLCPCB 两层板配置无环距 group）fail-closed 阻断并提示去 `req.electrical_rules` 填三件套 + 人确认。E010 阈值只认 `constraints.electrical.padAnnularMin`，不回退 lock/design-rules/CLI/默认值；E006 的 via 环距边界不变。flow 不改代码逻辑，E010 经既有电气门禁汇入 **F025** 并停在 S4.5（新增 3 条 flow 回归：无阈值阻断、阈值达标推进到 S6、阈值不足阻断）。顺带修一处防御性缺陷：`electrical.js` 的 E005/E009 在 `copper.pads` 等字段不是数组时会 `for..of` 抛 TypeError 导致整个门禁连 JSON 都输出不了，现按空数组处理（结构非法仍由 E008/E010 报错），不改任何判定语义。回归新增 38 例（requirements 8 + placement 9 + layout-rules 18 + flow 3），源码 **404** 领域用例 + 35 装配器用例全绿，fixture 逐字段抄 P3.8a/P3.8b 真机采样；变异测试：mount=unknown 当 SMD 放行 → 1 红、偏心孔不阻断 → 1 红、无阈值时放行 → 2 红、环距公式改用 max(边) → 1 红。文档同步：`electrical-rules.md` 新增 E010 章节（判定链、保守环距定义、覆盖边界、padType/metallization 语义、无真机样本分支清单）并把标题与各处 E001–E009 改为 E001–E010，`pcb-requirements/SKILL.md` 第 1.6 步与 `references/handoff.md` 补 pad 三件套，`pcb-placement/references/constraints-schema.md` 与 SKILL 码表补 padAnnularMin/C035/C036，README/README.en/AGENT/各 SKILL 用例数按实际输出更新。E010 全部为离线门禁，本阶段未启动客户端。

- P3.9 丝印真实证据导出 + A006/A007/A008 消费升级：以安装版 `doc api` 与真机只读采样为权威，确认位号丝印是 **Attribute 图元**（`key='Designator'`、`valueVisible=true`）而不是 String（实测 `pcb_PrimitiveString.getAll()` 返回 0 条、`findPrimitives({types:['String']})` total 0，而 `{types:['Attribute']}` total 6），丝印层为 `EPCB_LayerId.TOP_SILKSCREEN=3` / `BOTTOM_SILKSCREEN=4`（`doc api --search 丝印/silkscreen` 均 total 0，客户端没有 silkscreen 概念，只能按层号+图元类型取）。新增 readback group `silkscreen`（`REQUIRED.silkscreen=[PCB_PrimitiveAttribute.getAll, PCB_PrimitiveString.getAll]`，`findPrimitives`/`getPrimitivesBBox` 作为可选增强，缺失只写 null+summaryError，只请求 copper 的导出不被误拦），产出 `exec/silkscreen.json`（schema `pcb-exec/silkscreen/1`：source/units:'mil'/coordinateSystem/available/notAvailable/truncated/reason/summary/items[]/exportedAt，item 含 text/ref/componentId/kind/layerId/layer/mirror(+mirrored 别名)/reverse/heightMil/lineWidthMil/rotation/alignMode/x/y/bbox(含 source)/pin1/polarity/key/valueVisible/getError）。规范化层剔除 `valueVisible/keyVisible` 均为 false 的不可见属性（实测每只器件另有 Footprint/Device 两条，x=y=0、bbox 全 0，混进来会在原点制造假重叠）与非丝印层图元，退化 bbox(0,0,0,0) 判不可用，归属只认摘要 `designator`/`componentId` 或 Attribute 的 `parentPrimitiveId`（String 无父图元 → ref=null），绝不用坐标邻近猜；`getAll` 失败或摘要分页截断（撞 50 页上限仍 hasMore、hasMore 无游标、游标不前进）→ `available:false` + reason 带 TRUNCATED，不伪造条目。`aesthetics.js` 升级消费：silkscreen.json 存在即必须自证可用（available/units/items/schema），损坏、available=false、字段非法、未知 schema 一律 A006+A007+A008 阻断且不退回旧结构，缺文件保持原缺证据语义，无 schema 的旧文件仍按旧结构兼容消费；A006 压焊盘改用真实焊盘外形三级来源（`copper.pads[].bbox` → `shapeWidth/shapeHeight+x/y/rotation` 旋转 AABB → 旧 `width/height` 真实值），三者都没有则报"外形不可用，无法判定"并阻断，**删除 `p.width || 20` 假默认**，finding 带 `padRectSource`；A007 字高/线宽为 null 或带 getError 时按"未获取"阻断不得当达标；A008 因客户端无 pin1/极性权威字段（`pin1`/`polarity` 恒 null）继续消费 design.json + 丝印文本，并在 msg 注明"丝印侧 pin1 证据未获取"。A005 中心点判据本阶段未动。真机只读闭环：临时合成工程执行 `groups=["silkscreen","copper","boardOutline"]` 导出成功，真实证据里 2 条 Designator 丝印（fontSize 45 / lineWidth 6 / rotation 90 / mirror false，bbox 105,175-150,216 与 255,175-300,211.1）、4 条不可见属性被剔除、summary 统计正确；用真实证据跑 `aesthetics.js` 得到 A006「丝印 R1/J1 压到焊盘」且 `padRectSource=findPrimitives:ComponentPad`（该合成封装的位号确实压在焊盘上），A007 在默认阈值下不报、把阈值参数化抬到 50/8mil 后按真实值报「字高 45mil 小于 50mil」「线宽 6mil 小于 8mil」，证明消费的是真实字段而非默认值。回归新增 25 例（exec 11 + layout-rules 12 + flow 2），源码 429 领域用例 + 35 装配器用例全绿，fixture 逐字段抄真机采样；变异测试：忽略 available=false 放行 → layout-rules 1 红 + flow 1 红、A006 退回 width||20 假默认 → 1 红、丝印截断不标记 → exec 6 红。新增 `pcb-exec/references/silkscreen-evidence.md`，同步 `aesthetic-rules.md`（A006/A007/A008 证据源与新语义 + 丝印证据章节）、`pcb-exec/SKILL.md`、`pcb-flow/references/native-evidence.md`、CHANGELOG/README/README.en/AGENT 用例数。

- P3.9b A005 升级为外形边界判定 + 清理 P3.9 两个非阻断遗留项。（1）**A005 不再用中心点**：焊盘复用 A006 的三级真实外形来源（`copper.pads[].bbox` → `shapeWidth/shapeHeight + x/y/rotation` 旋转 AABB → 旧字段 `width/height` 真实值），via 用 `diameter/2` 外扩（`x±d/2`、`y±d/2`），line 用 `width/2` 外扩两端点包围盒，按外形矩形四边到板框四边的最小距离与 `edgeClearanceMil` 比较（负值即已出板）；外形三级全拿不到、`diameter` 缺失/非正数/非数值、`width` 缺失或非正数、端点坐标缺失一律判「无法判定」并阻断，**不退回中心点、不把 null 当 0**；finding 附带 `kind/id/net/designator/clearanceMil/rectSource/rect/outlineSource`。arc 因 `copper.arcs` 只有 `id/net/layer`、几何证据未获取，**不判**，改为在结果新增的 `notes` 里如实记录 `status:'not-covered'` 与条数，不假装覆盖。板框来源优先级链与 `outlineSource` 不变；旧证据（无 bbox/shape/width/diameter）按新口径阻断，是有意的保守行为，已写进文档。（2）**丝印 layer getter 出错不再静默剔除**：`lib/silkscreen.js` 只有"层号是数值且不在 3/4"才当非丝印剔除，层号读取失败或缺失时保留为 item（`layerId`/`layer`=null + `getError.layer`），summary 新增 `itemsWithLayerUnknown` 与 `itemsMissingLayer`；A007 对 `layer` 既非 top 也非 bottom 的项报「层未获取，无法判定镜像匹配」并阻断，不默认当顶层放行。（3）**A006 缺铜证据不再静默跳过**：丝印有 items 而 `exec/copper.json` 缺失或 `pads` 不是数组时报「缺铜证据，无法判定丝印压焊盘」并阻断，原有逐焊盘「外形不可用」阻断语义保留。A001–A004、A007/A008 其余语义、E001–E010、mech、design-review 均未改。回归新增 15 例（layout-rules 13 + exec 2：层号未知保留的单元判定与端到端落盘计数），源码 **444** 领域用例 + 35 装配器用例全绿；两条 P3.8b 期旧用例按新口径升级（板框优先级用例改用外形边界仍可区分的几何；旧 copper 兼容用例拆成「无外形字段 → 判无法判定并阻断」与「旧式但带真实 width/height → 按外形判定，出板 -5mil 被抓」两条，固化保守语义），flow 的 E010 fixture 焊盘移到板框正中以免 A005 掩盖被验目标。变异测试：A005 退回中心点判据 → 4 红、via diameter 缺失当 0 → 1 红、A006 缺铜证据静默跳过 → 2 红、丝印 layer 未知静默剔除 → 3 红（exec 2 + layout-rules 1）。真机只读复验（lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程 `p39b-a005-geometry`，500×350mil、两只 0603、LINK/RETURN 全布线，`pcb.exportEvidence --groups copper,boardOutline,silkscreen`）：真实证据里 `copper.lines[].width=10`、`vias[].diameter=26`/`holeDiameter=12` 均有值，`arcs` 0 条；同一份证据跑 aesthetics → A005 无 finding、A006 如实报出 R1/R2 两条真实压焊盘（`padRectSource=findPrimitives:ComponentPad`）、A007 通过（`heightMil=45`/`lineWidthMil=6`/`layer=top`）、丝印摘要 `itemsWithLayerUnknown=0`；会话 close+abort 后 `session list` 为空、临时目录已删除，全程无客户端写操作。文档同步：`aesthetic-rules.md`（A005 外形边界判据表、arc 未覆盖声明、旧证据保守阻断语义、A006/A007 新条件）、`silkscreen-evidence.md`（坑 4→5，新增层号未知保留策略与 summary 字段）、`pcb-exec/SKILL.md` 与 `pcb-layout-rules/SKILL.md` 规则表同步新判据，CHANGELOG/README/README.en/AGENT/pcb-flow SKILL 用例数 429 → 444。

- P3.10 A003 原理图文本 bbox 真实证据化。以安装版 `lceda-pro 4.1.128.eafc08c8` 的 `doc api` / `doc format` 为唯一权威：原理图自由文本只能走 **canvas 系 `SCH_PrimitiveText.getAll()`**（`SCH_SourcePrimitiveText` 只有 `add`/`remove`，Source 系读不到文本；`SCH_SourceDocument` 也不提供），`ISCH_PrimitiveText` 只有 `getState_PrimitiveId/PrimitiveType/X/Y/Content/Rotation/FontSize/FontName/TextColor/Bold/Italic/UnderLine/AlignMode`，**没有任何 bbox/width/height getter**；逐条 bbox 的唯一来源是 `SCH_Primitive.getPrimitivesBBox([单个 id])` → `ISCH_PrimitiveBBox{minX,minY,maxX,maxY}`，doc 明确单位是 **0.01inch（1 单位 = 10mil）**，且**多 id 返回并集**（实测 `[MID,EDGE]` → 400..1294.996 / 500..820）。图页边界的权威来源是 `SCH_PrimitiveComponent.getAll()` 里 `getState_ComponentType()==='sheet'` 的图框图元真实 bbox（实测 A4 = 0,0–1170,825），与 `DMT_Schematic.getSchematicPageInfo(uuid).titleBlockData` 的 `Size:'A4'/Width:1170/Height:825` 互相印证；`getAllSchematicPagesInfo()` 给工程内全部图页（页面数量权威来源）。`doc api --search 图框/图纸/SheetSize/paper` 均 total 0，`IDMT_SchematicPageItem` 本身没有宽高字段，`ISCH_DocumentBBox` 接口存在但没有任何方法下发它 —— 所以"图页整体 bbox"这条路本版本不可用。新增 readback group `schTexts`（`REQUIRED.schTexts=[SCH_PrimitiveText.getAll, SCH_Primitive.getPrimitivesBBox, SCH_PrimitiveComponent.getAll]`；`DMT_Schematic.getSchematicPageInfo/getAllSchematicPagesInfo` 登记为 OPTIONAL 增强，缺了写 null 不阻断；只请求 `schDrc`/`netlist` 的导出不被误拦），产出 `exec/sch-texts.json`（schema `pcb-exec/sch-texts/1`：source/units:'0.01inch'/milPerUnit:10/coordinateSystem/available/notAvailable/truncated/reason/page/summary/items[]/exportedAt；item 含 id/text/pageUuid/x/y/heightUnits/rotation/alignMode/fontName/bbox(含 source)/clipped(恒 null)/getError；page 含 uuid/name/schematicUuid/rect/rectSource/reason/titleBlock/titleBlockSizeMismatch/pageCount/coveredPageCount）。**六个实测坑写进证据契约**：① Source 系读不到文本；② canvas 系只读当前激活图页，激活的不是原理图页时 `getAll()` **静默返回 []**、`getPrimitivesBBox` 返回 **undefined**（与 `types:['Pad']` 那个坑同类），所以 op 层把 `document.activate` 成功的事实（`activated:true`）+ `pageUuid` 一起带进证据，规范化层对 `activated !== true` 一律 `available:false`，绝不把 0 条写成"这页没有文本"；③ 多 id 是并集，逐条必须一次一个 id；④ `undefined` 不是报错也不是 0 尺寸，记 `bbox:null`+`getError.bbox` 由消费侧阻断；⑤ 文本没有尺寸 getter，**不得按字数×字号估算宽高**；⑥ 单位是 0.01inch 不是 mil，原样保留不换算、不与 PCB 证据混用。另两条工程事实：一次导出只覆盖一页（`pageCount`/`coveredPageCount` 如实记录），图页名以 DMT 图页属性为准（op 层 `selectDocument` 按原理图 uuid 激活首页时返回的 name 其实是原理图名，实测 `Schematic1` vs 真实图页名 `P1`）。`getAll` 无分页，本阶段无截断路径，`truncated` 字段保留以便将来沿用硬规则。`aesthetics.js` 的 A003 升级消费：文件存在即必须自证可用（schema/available/units==='0.01inch'/items 是数组），损坏、不可用、单位不对、未知 schema 一律阻断且**不退回旧结构**，缺文件保持原「缺证据」语义，无 schema 旧文件保持既有兼容消费；重叠改用真实 bbox + **空间网格**（同 E005 做法）两两判定、去重排序，finding 带 pair/a/b/overlap；裁切用图框真实 bbox，`page.rect` 为 null → 报「图页边界未获取，无法判定文本是否被裁切」并阻断（不静默跳过、不用固定图纸尺寸猜原点），finding 带 pageReason/overflow/pageRectSource；单项 bbox 缺失/退化/getError → 该项报「包围盒未获取」阻断；`pageCount > coveredPageCount` → 报「只覆盖 1/N 页」阻断。A001/A002/A004–A008、E001–E010、mech、design-review 判定语义均未改。真机只读闭环：系统临时目录合成工程 `p310-schtexts`（A4 图页 + 两只 0603 全布线 + 5 条文本，文本用 `easyeda-eprj3/scripts/add-text.js` **写盘**而非客户端写操作），只读 `sch.exportEvidence --groups schDrc,netlist,schTexts` 成功；真实证据 5 条文本 bbox 齐全（MID 400,500–527.4689788818359,520；OVERLAP 405,502–533.4778594970703,522；EDGE 1150,800–**1294.996078491211**,820；ROT90 rotation=90 → 680,300–700,402.1957550048828；CENTERED alignMode=5 → 628.9639739990234,590–771.0360260009766,610），rotation=0 时 bbox 高度正好等于 fontSize=20、rotation=90 时宽度等于 20、居中时 bbox 以锚点为中心 → **bbox 已含旋转与对齐**；图框 bbox 与 titleBlock 宽高一致、`page.name='P1'`、`pageCount=1`。用真实证据跑 `aesthetics.js` 得到**恰好 2 条 A003**：EDGE 真实裁切（overflow.right=124.996）与 MID/OVERLAP 真实重叠（交集 405,502–527.469,520），ROT90/CENTERED 无误报；再把真实证据复制到临时目录做只读参数化（`page.rect=null` / 单项 `bbox=null` / `available=false`），分别得到「图页边界未获取…无法判定裁切」（重叠仍照报）、「包围盒未获取」、「证据不可用」三种阻断，证明判定方向正确且未改语义。会话 close+abort 后 `session list` 为空、临时目录已删除，客户端全程只读。回归新增 24 例（exec 12 + layout-rules 10 + flow 2：新 schema 文本证据不可用与真实采样重叠/裁切都经既有美观门禁汇入 F026 并停在 S4.5，flow 逻辑未改），源码 **468** 领域用例 + 35 装配器用例全绿，fixture 逐字段抄真机采样（layout-rules 侧直接让采样 payload 过真实规范化层，保证与生产路径一致）；变异测试：忽略 available=false → 1 红、未知 schema 退回旧结构 → 1 红、页面边界缺失静默跳过 → 1 红、单项 bbox 缺失静默跳过 → 1 红、覆盖不全静默放行 → 1 红、网格只占首格（漏跨格长条对）→ 1 红、未确认激活也放行 → exec 1 红、多 id 并集当逐条 bbox → exec 1 红。新增 `pcb-exec/references/sch-texts-evidence.md`（权威签名、采样原文、六个坑、schema、fallback 政策未实现只记可行性），同步 `aesthetic-rules.md`（A003 证据源与 8 条消费规则）、`pcb-exec/SKILL.md`（铁律 2 group 清单、证据布局、参考文档、测试数 91→103）、`pcb-layout-rules/SKILL.md` 规则说明、`pcb-flow/references/native-evidence.md` 证据布局，CHANGELOG/README/README.en/AGENT/pcb-flow SKILL 用例数 444 → 468。

- P3.11 M013/M014/M016 实测可行性评估与 native 证据链接入。以安装版 `lceda-pro 4.1.128.eafc08c8` 的 `doc api`/`doc format` + 系统临时目录合成工程只读采样为唯一权威，逐项给出结论：**M013 本体 XY 包络可行（已接入）** —— 权威来源是**元件外形层 `EPCB_LayerId.COMPONENT_SHAPE=48`**（`findPrimitives({types:['Polyline'],layers:[48]})` 每条带 `componentId`+`designator`+`bbox`，配合 `PCB_PrimitivePolyline.get().getState_LineWidth()/getState_Polygon().getSource()`），**不是** `findPrimitives({types:['Component']})` 的摘要 bbox：实测 R0603 外形层 `267.504..332.496`（内缩线宽后 62.992×31.496mil = 1.6×0.8mm，正是 0603 本体），而 Component 摘要是 `242.469..357.531`（封装全部绘制图元含丝印的并集），J1 恰好丝印落在本体内所以两者看起来一样，**必须用 R0603 这类样本才能区分**；外形层 bbox = 轮廓几何外扩 `lineWidth/2`（实测 lineWidth=2，J1 轮廓 -20..200 → bbox -21..201），判定用含线宽的**保守外包络**并记录 `geometryRect` 供人核对。**M013 本体高度不可行**（`IPCB_PrimitiveComponent` 无尺寸 getter、`getState_Model3D` 只给库 uuid、`LIB_3DModel.get`→`ILIB_3DModelItem` 零几何字段、`getAllPropertyNames` 只有 Footprint/Description/Reuse Block/Group ID/Channel ID）。**M014 路径长度只能上界** —— `PCB_Net.getNetLength('CLK')=220.68mil` 恰为三段铜 35.34+35.34+150 之和，而 R1→R2 实际路径只有 70.68mil；源→汇权威长度需 `getPadPairGroupMinWireLength(组名)`，但 `getAllPadPairGroups()` 实测 `[]`，建组是写操作故不做；**参考层部分可行未接入**（`PCB_Layer.getStackup()` 权威给层序/kind/厚度/材料，可推相邻铜层，但"走线正下方是否被地平面完整覆盖"需覆铜 net + 几何求交）；**参考地焊盘连接可行但未实现**（需铜拓扑连通图）。**M016 回路面积不可行**（`doc api --search 回路` total 0，需真实电流回路拓扑）、**反馈长度只能上界**、**去耦距离只能参考不接入判定**（焊盘中心欧氏距 ≤ 实际走线长度、也 ≠ 边缘距，接受它当达标就是放宽）。`doc api --search courtyard/本体/外伸/回路` 与 `doc format --search courtyard/占位` 均 total 0，`TOP_ASSEMBLY=9/BOTTOM_ASSEMBLY=10/SHELL_3D_OUTLINE=53` 在本工程为空。新增 readback group `mech`（`REQUIRED.mech=[PCB_Primitive.findPrimitives, PCB_PrimitivePolyline.get, PCB_PrimitiveComponent.getAll]`；`PCB_Net.getNetLength`/`PCB_Layer.getStackup`/`PCB_Drc.getAllPadPairGroups` 登记为 OPTIONAL 增强，缺了写 null 不阻断；只请求 copper 不被误拦），产出 `exec/mech-measurements.json`（schema `pcb-exec/mech-measurements/1`：units:'mm'/sourceUnits:'mil'/milToMm:0.0254/shapeLayerId:48/available/truncated/reason/board/summary/components[]/plug_envelopes[]/clock_paths[]/stackup/notMeasured[]/exportedAt）。`plug_envelopes[]` 对每个器件都给出（导出层不知道选型锁，消费侧按 `pluggable` 挑选），含 ref/semantics/method/source/overhang_mm(+mil)/board_edge_clearance_mm(+mil)/bbox/bboxMm/geometryRect/lineWidthMil/boardRect/boardRectSource/reason；外伸量=四边最大出板量、板边间距=四边最小间距（负值即出板）；板框只取同一 run 的 `exec/board-outline.json`，缺了写 null+reason，**不用 design.json 板尺寸猜原点**；`args.nets` 必须显式给出才测长度（避免无界遍历）；外形层分页上限 50 页，撞上限/游标异常显式 `truncated`+`available:false`；归属只认 `componentId`，无归属的外形线计入 `shapesWithoutComponent` 不硬塞。`mech.js check` 新增 `--evidence <runDir>`：**M013** 在 native 下消费该证据（`layout.measurements` 优先，legacy 行为一字未改），守卫要求 `semantics==='measured'` + `source` 匹配 `findPrimitives:Polyline@48` + bbox 非退化，任一不满足报「本体包络证据不合格…不得当实测放行」且**不进入数值比较**；证据损坏/不可用/未知 schema/units 非 mm/plug_envelopes 非数组一律阻断，缺文件保持原「缺原生实测」语义；**M014** 对 `semantics:'upper-bound'` 的长度**一律不得当实测放行**（finding 带 upperBoundMil/semantics/maxLengthMil/upperBoundExceedsMax，上界超上限额外点明），legacy `clock_paths` 语义不变；**M016 判定语义未改**仍 fail-closed；非 native 模式完全不读该证据。E001–E010、A001–A008、M001–M012/M015 判定语义均未动。真机只读闭环：合成工程 `p311-mech-probe`（500×350mil，J1 内联两脚通孔连接器 outline [-60,-40,160,40] 摆在 (40,175) **左侧故意出板**，R1/R2/C1 = 0603，CLK 带 T 形分支），只读 `pcb.exportEvidence --groups boardOutline,mech --nets CLK,GND` 成功；真实证据 J1 `overhang_mm=0.5334`（21mil）、`board_edge_clearance_mm=-0.5334`、`geometryRect=-20,135–200,215`、`lineWidthMil=2`，R1 `bodyBBox.x1=267.504` vs `componentBBox.x1=242.469`，CLK 上界 220.68mil=5.605272mm，`padPairGroupCount=0`、`stackupAvailable=true`。用真实证据跑 `mech.js --native`：冻结外伸 0.8mm → 如实报「实测 0.5334 与冻结 0.8 不一致」；冻结 0.508mm（轮廓几何值，差 0.0254 < 0.05 容差）→ **M013 不报**（证明真实数据可通过）；再加 `min_edge_clearance_mm=0.5` → 如实报「-0.5334mm 小于要求 0.5mm」；时钟上限 100mil → 报上界已超上限，**上限抬到 1000mil（上界达标）仍阻断**；缺证据文件 → 原「缺原生实测」语义；损坏文件 → 不可用阻断。会话 close+abort 后 `session list` 为空、临时目录已删除，客户端全程只读（工程由 build.js 写盘生成）。回归新增 23 例（exec 11 + layout-rules 12），源码 **491** 领域用例 + 35 装配器用例全绿，fixture 逐字段抄真机采样（layout-rules 侧让采样 payload 过真实规范化层）；变异测试 4/4 咬住：忽略缺实测放行 → 2 红、**上界冒充达标放行 → 2 红**（上界达标用例的 M014 直接消失）、**伪造测量值放行（去掉 semantics/source/bbox 守卫）→ 1 红**、用 Component 摘要 bbox 当本体 → exec 4 红。新增 `pcb-exec/references/mech-measurements-evidence.md`（权威签名、采样原文、逐项可行性结论、六个坑、schema、fallback 未实现只记可行性），`mech-rules.md` 补 M013/M014/M016 三节并把「门禁不覆盖的」清单更新（XY 本体已可权威取得、Z 向高度仍缺、新增时钟源→汇长度/参考平面完整性/电源回路三项），`pcb-design-review` 的「本地无证据、必须人工验证」清单同步（只改信息性清单，判定语义未动），两份 SKILL 规则表与 group 清单/证据布局/参考/测试数、`native-evidence.md`、CHANGELOG/README/README.en/AGENT/pcb-flow SKILL 用例数 468 → 491。顺带修复 P3.10 遗留的一处格式回退：`pcb-exec/tests/lib/fake-cli.js` 的 `function defaultValue(op, code) {` 被合并成一行，已恢复两行格式（无行为变化）。

- P3.12 SCH DRC readback 返回违例数组，修复 E001 布尔不可解析（试点 P4 S3 暴露的真实链路缺口）。根因：`client/readback.js` 调 `eda.sch_Drc.check()` 默认返回**门禁布尔**（doc api：`check(strict, userInterface, includeVerboseError)`，`includeVerboseError=false` → boolean），而 `electrical.js` E001 的 `drcErrors` 对布尔返回 null → 「SCH DRC 结果格式无法解析」永远 fail-closed；试点 verbose 探针 `check(true,false,true)` 返回 `[]` 证明 verbose 可用。修复：readback `schDrc` 改用 `check(true, false, true)`（headless 不呼 UI）；新增 `lib/sch-drc.js` 把 verbose 数组 `[{type:'error'|'warn',rule,primitives}]` 归一成与 pcb-drc 同构的 `{violations,warnings,complete,raw}`（error 与形状不明条目计 violations、warn 计 warnings、保留 raw）；`ops/schematic.js` 写 `exec/sch-drc.json` 时用归一结果。**fail-closed 纪律不变**：布尔 true/false 原样保留 → E001 判不可解析阻断（不得把布尔 true 当通过）；null/缺文件/INCOMPLETE_RESULT 阻断；warning 策略不变（默认 warn 不阻断，`--warning-policy error`/`--strict-warnings` 阻断）。E001 判定语义未改，仅证据形状补齐。回归新增 12 例（exec 5：readback 三参断言/归一分流/布尔保留/ops verbose 形状/ops 布尔保留；layout-rules 7：verbose 0 error 通过、有 error 阻断、布尔 true/false 阻断、缺文件、INCOMPLETE、warning 默认不阻断+strict 阻断），源码 **503** 领域用例 + 35 装配器用例全绿。变异 3/3 咬住：归一层把布尔 true 当 0 违例 → exec 2 红；归一层忽略 error 全计 warn → exec 1 红；E001 `drcErrors` 把布尔 true 当 0 → layout 1 红。文档同步：`pcb-exec/SKILL.md`（铁律 2 verbose 说明、测试数 114→119）、`electrical-rules.md` E001 行、`native-evidence.md` sch-drc 形状、CHANGELOG/README/README.en/AGENT/pcb-flow SKILL 用例数 491→503。入库后对试点 `proj-s3` 重跑只读 `sch.exportEvidence` + `flow.js status --native` 验证 F024 转绿（见试点 S3-STATUS.md）。

- P3.13 网表 readback 双侧激活，修复 netlist-diff 单侧空（试点 S3.5 暴露）。根因：`sch_Netlist.getNetlist`/`pcb_Net.getNetlist` 依赖**当前激活文档**，readback 不切换激活导致一侧网表空，`sys_Tool.netlistComparison`  likewise 单侧空 → netlist-diff 42 条假差异。修复：readback netlist 分组先 `openDocument+waitForDocumentReady+activateDocument` 激活 sch 页取 sch 网表、再激活 pcb 取 pcb 网表；两侧都非空才解析 Protel2 网块 `( NET ref-pin … )` 逐网比较生成 diff（形状不变 `{type,object,net1,net2}`）；任一侧空 → `netlistDiff=null` + `netlistSideEmpty=true`，ops 写 `netlist-diff.json` `{diff:null,sideEmpty:true,schError,pcbError}` → E004 fail-closed，**不伪造 diff=0**。E004 判定语义未改。回归新增 8 例（exec 4：双侧激活顺序/单侧空 null/真实差异 net1net2/ops sideEmpty 落盘；layout 4：diff 空通过/有差异阻断/diff null 阻断/缺文件阻断），源码 **511** 领域用例 + 35 装配器全绿；变异：单侧空当 diff=0 → 1 红。文档同步 pcb-exec/SKILL、electrical-rules.md E004、native-evidence.md、CHANGELOG/README/README.en/AGENT/flow SKILL 用例数 503→511。
- P3.13a 网表节点解析修正：Protel2 网块内**每节点一行**，首 token 才是 designator-pin；行内其余 parttype-pin/属性不得计入（否则 sch/pcb 两侧 parttype token 数量不同造成假差异，试点实测 40 条）。parseNets 改为按行取首 token；回归 +1（exec 124），源码 **512** 领域用例全绿；计数同步 511→512。

## 0.5.1 — 2026-12-12

**Top-K 真布线验证接入 score；真实工程实证暴露的三个缺口全部修复。**
在空气质检仪真实工程（`builds/air-quality-monitor`，68 器件/261 焊盘）上跑通
derive → check → candidates → score → propose 全链路，实证中发现并修复：

- **dump 焊盘归属丢失**：客户端 API `comp.pads[].primitiveId` 返回截断短 ID（`e8`），
  与完整 20 位 pad ID 对不上，旧 `pcb-dump.json` 归属全丢（loadModel pads=0）。
  修复：重新 dump 时用（短 ID 后缀 + net + padNumber）三元组 + 空间邻近消歧，261/261 全归属
  → `pcb-dump2.json`。教训：**dump 脚本必须自校验归属完整性**。
- **keepout 误伤本体**：Type-C 沉板槽/天线禁铜区是 L0 禁布区，但 J1/ANT1 自己就压在上面。
  新增 `exclude_refs` 豁免字段（constraints 校验 C001 + evalL0 C021 + score 出口探测三处落地）。
- **冻结的细间距器件无提案**：propose 对 L0 冻结器件一律 rejected，而 12-10 的 J2/U1
  （0.4mm、出口被堵、冻结）恰恰需要"留铜环"这个唯一 L0 安全的布局动作。
  修复：pitch ≤0.65mm 且有堵/有失败证据的冻结器件必须产出 `keepout_ring` 提案（`frozen:true`）。
  真实工程重跑 propose：J1（0.30mm/4 堵）、U1（0.40mm/7 堵）、J2（0.40mm/28 条布线器实测失败）
  三个留铜环提案自动产出 —— 12-10 那天系统从没提出过这个。

### 新增：score 的 Top-K 真布线验证（`lib/routecheck.js`）

- `score --python <exe> --route-py route.py --drc-py drc_full.py --topk N`：
  对几何排名 Top-N 的 L0 合法候选各跑一遍真布线 + 真 DRC。
- 三指标（violations / openNets / islands=max(3V3,GND)）字典序**前置于**几何 key。
- 每候选独立工作目录 `layout/routecheck/<id>/`（预测 dump → route → drc，日志留档）。
- 外部依赖显式给路径，缺任何一个就退回纯几何排名；单候选失败 C060（排在验证过的之后），
  Top-K 全失败 C061 阻断 —— **不许拿纯几何分当验证结论**。
- `parseDrc` 格式变化时报 parseError，绝不给假 0；drc_full exit 1 时照取 stdout。
- `model.toDump`：mm 模型写回 mil dump，供外部布线器消费。

测试：placement 19 → 28 用例（keepout 豁免 ×3、parseDrc ×2、真布线链路 ×2、loadModel 归属自检 ×1），
全套 **148 领域用例 + 35 装配器用例全绿**（真布线链路用例用 node 假扮 python，不依赖真实环境）。

## 0.5.0 — 2026-12-11

**布局从一次性产物变成搜索对象。** 直接导火索：12-10 空气质量检测仪 7 轮全量重布，失败网络
13/8/11/8/10/9/13 震荡，CLEAR / VIA_COST / 排序方向全调过，**布局一次没动**；最后定稿仍接受
7 网络人工补线，而那 7 个网络的根因全是 0.4mm 连接器引脚出口被贴脸铜挤掉 0.1mm —— 连接器转个
角度就通。搜索预算全投在布线器参数空间，布局空间零搜索，这是结构性缺陷，不是调参能解决的。

### 新增：`pcb-placement` skill（S3.5 布局候选与评分）

- **四级约束模型** `constraints.json`：L0 冻结（违反 = 候选作废，必须人确认 `confirmed_by`）/
  L1 功能电气（罚分）/ L2 可布性（评分）/ L3 美观（最后才看）。选优用**字典序**不用加权求和 ——
  烂权重会把硬失败平均掉。
- `constraints derive --req` 从 req.json 生成草案（板框/限高/安装孔/屏 mate/`placement[]`），
  文本 keepouts 进 `unparsed` 强制结构化（C005）。
- `candidates` 多候选生成：冻结器件一个不动，同 seed 可复现，L0 违规候选直接丢弃（C040/C041）。
- `score` 秒级代理指标：引脚出口方向数（blocked pads）、HPWL、密度分桶、平面完整性预期。
- `propose` 把布线失败翻译成布局提案：ESCAPE-BLOCKED→旋转、贴板边 via 不可达→内移、
  细间距失败→禁布环、平面孤岛→改层；归因不在布局时给 P000/P002/P003，不许为了改布局而改布局。
- `verify` 落板后复核预测与实际铜皮一致（C050）。
- 19 个回归用例。

### 编排层 `pcb-flow`（F001–F016 → F001–F020，六阶段 → 七阶段）

- 新增 S3.5 阶段与门禁：`--placement` 强制启用，工程里有 `constraints.json`/`score.json` 自动启用；
  老工程两者皆无 → F017 warn 不阻断（向后兼容）。
- **F017** 缺 constraints / **F018** 缺候选评分 / **F019** 有布线失败记录但没 proposals（warn）/
  **F020** constraints 比 score 新（改了 L0 没重算）。
- S4 机械门禁入口从"S2 通过"改为"S3.5 通过"：布局候选层未通过时 mech.js 不跑 ——
  判一套没经过 L0 检验、没评分选优的坐标是假绿。
- 人工确认点压缩：**S2 选型不再要人拍板**（库存/价格/尺寸来源门禁自动判，异常才上报），
  S4 放宽约束不再问人（L0 违反 = 候选作废）。人只剩 S1（需求 + L0 确认）和 S6（纸样物理验证）。

### 上游同步

- `pcb-requirements`：req.json 新增 `placement[]` 结构化约束通道（template 带示例条目），
  `req.js check` 体检条目字段与 level 合法性，L0 未确认进 notes 提示；硬规则 +2 条
  （布局硬约束必须结构化、Agent 不许自己填 `confirmed_by`）。
- `pcb-layout-rules`：M001–M012 全部标注 `constraint_level`（机械项 = L0，M012 = L3），
  findings 输出该字段，`rules` 命令展示；三处"要用户确认"的 fix 文案改为"L0 违反即候选作废，
  改产品定义才回 S1"。
- 装配器：`bootstrap.js` / `install.js` 的 skill 清单 4 → 5（含 `pcb-placement`）。

### 文档

- AGENT.md：五层职责表、七阶段链路图（ASCII）、铁律 10 → 12 条（新增"布线失败必须先出布局提案"
  "Agent 不许自己填 confirmed_by"）、S3.5 命令示例、验证期望 110 → 139。
- README：组成表 + 对比表 + 目录树 + 用例数同步；`docs/pipeline.svg` 重画为七阶段两行布局，
  含 S3.5 自环（fails → propose）。
- `handoff-contract.md`：新增 S3.5 交接契约，S1/S4 同步，边界表加 placement 行。

### 测试

139 领域用例（+29：placement 19、flow 7、req 3、mech 1）+ 35 装配器用例，全绿。

**发版注意**：需要打 `v0.5.0` tag，并把 AGENT.md / README / one-shot-prompt 里的
`@v0.4.2` CDN 引用统一升到 `@v0.5.0`（tag 未发布前不能改，否则用户读到 404）。
README.en.md 与 docs/pipeline.en.svg 的英文同步留待发版时一并做。

## 0.4.5 — 2026-12-08

README 开头从 14 行压到 9 行：0.4.4 那版把「这套 skill 做什么」和「对许愿一块板有什么用」分成两段讲，
其实是同一件事说两遍。合并后只留四块 —— 硬指标一句话、看不见的那一半、你出一句话其余交给六阶段、
四个 skill + wish/gate + 选型用真实数据。

## 0.4.4 — 2026-12-08

README 开头补上「这套东西对许愿一块板到底有什么用」，中英同步。

- 新增一段把 `wish` 落到实处的说明：你只出一句话（多大、什么接口、给谁用、装在哪儿），
  S1→S6 各自把它变成什么；任何一步过不了下一步就不开始，不会被「先画着看」带到沟里。
- 同一段里说清立创 MCP 为什么是必需项而不是可选插件：S2 选型要的是真实型号 / 阶梯价 / 库存 /
  Datasheet / 替代料，拿不到就只是猜；并点出 `lcsc.js mcp-register` 能把它写进你已在用的客户端配置。

## 0.4.3 — 2026-12-08

MCP 注册从"只打印片段"升级成"能真写"——但改别人配置文件这件事，规矩比功能多。

- 新增 `tools/mcp-register.js` + `lcsc.js mcp-list` / `lcsc.js mcp-register`：
  只改**已存在**的配置文件（绝不代建）、先备份（`<file>.bak-<时间戳>`）、写后重新解析校验、
  校验不过自动回滚；幂等（等价条目一个字节不动）、不覆盖用户已有的 `lcsc` 条目（`--force` 才覆盖）。
- Codex 的 `config.toml` 只在末尾追加表头并校验原内容逐字节未变，**不解析重写 TOML**。
- 格式没核对过的客户端（Gemini CLI / Windsurf）默认跳过，`--include-unverified` 才处理。
- 新增 `--key-mode env`：Cursor 写 `${env:LCSC_API_KEY}`、Codex 写 `bearer_token_env_var`，
  key 不进配置文件；写法未核对的客户端直接跳过，**不会悄悄退化成把 key 写进去**。
  另有 `--placeholder`（只留占位符）、`--dry-run`、`--client a,b`。
- 输出白名单：终端与 `--json` 里不出现 key，也不回显用户配置里**别人**的 MCP 凭据。
- `bootstrap.js` 新增 `--register-mcp`（默认仍不动别人配置，只提示命令）。
- 装配器自测 22 → 35 例（备份 / 幂等 / 冲突 / 坏文件 / 回滚 / TOML 追加 / env 模式 / 输出不漏 key）。
- README 简介重写：把"非电气约束""可执行判据"这类词换成"装得下、插得进、盖得上"，
  中英同步。

## 0.4.2 — 2026-12-08

改名为 `easyeda-agent-wishpcb`，迁到同名新仓库。

名字里三段各管一件事：`easyeda` 说明适用范围（S3 与几何解析确实只对 EasyEDA Pro 有效），
`agent` 说明装给谁用，`wishpcb` 说明干什么——你许愿一块板，门禁保证愿望在物理上成立。

- 仓库 `pcb-agent-skill` → `easyeda-agent-wishpcb`：21 处文本引用（URL / 路径 / 标题 / 徽章）全量更新，
  另有 2 处目录改名；老地址在 GitHub 侧是 301 重定向到新仓库，历史 star 与 issue 自动跟随
- 四个 skill 的目录名与 `SKILL.md` 的 `name` 字段**不含旧项目名**，已装到各 Agent 的那套无需重装
- README 开头补适用范围一句（当前实现针对 EasyEDA Pro），并说明 `wish` 与 `gate` 的分工——
  名字里 `wish` 看着轻，`gate` 才是承诺，两者不对立
- 英文版同步

## 0.4.1 — 2026-12-08

英文 README 配的是中文图 —— 看图的人读不懂，等于没有图。

- 新增 `docs/pipeline.en.svg`：同结构英文版，六阶段标题、卡片正文、图例、三条底注全部英文化；
  `README.en.md` 改指它，中文 README 仍用 `pipeline.svg`
- 英文比中文占宽，卡片内容区只有 144px：`Schematic & layout` 收成 `Schematic/layout`、
  `fabrication: your call` 收成 `fab: your call`（22 字符 monospace 会顶到边框）
- 两张图画布高度 348 → 360：第三条底注原来贴着下沿，缩放后像被裁掉

## 0.4.0 — 2026-12-08

立创商城不再当「可选依赖」放着让用户自己装 —— 它变成装配第 7 步，一条命令装齐。
README 出英文版。

### 立创 skill 进装配流程

之前 `bootstrap.js` 只装 4 个 pcb-* skill 与官方 easyeda-* skill，立创那套要用户自己去市场点。
但 S2 选型的事实来源全在它身上：不装就只能靠猜型号参数，那不叫「降级可用」。

```bash
node tools/bootstrap.js --lcsc-key <key>   # 装 skill + 落凭据 + 连通自检
```

- `tools/lcsc.js`：下载官方 zip → 解压到每个 skills 根 → 写凭据 → `tools/list` 自检 13 个工具
- `tools/zip.js`：最小 zip 解压（store + deflate），不调 `unzip` / `tar` / PowerShell，
  Windows 上不依赖 Git Bash；拒绝 `../` 与绝对路径
- 凭据按官方 1.4 规范落 `<skill>/.credentials/lcsc_apikey`（600），
  **不进环境变量、不进对话、不进 git**；`--scope project` 时不写凭据（工程会被提交/分享）
- 自检只跑 `initialize → initialized → tools/list`，**只读**，不产生任何业务数据
- 装不上或 401 都计入结论的 `✗`，不再悄悄降级

### MCP 注册仍不代改

各家客户端 MCP 配置的格式与作用域都不同（`~/.cursor/mcp.json` / `~/.codex/config.toml` /
`.mcp.json` / WorkBuddy 连接器市场）。自动改用户的配置文件，出错代价远大于省那一次粘贴。
改为 `node tools/lcsc.js snippets` 打印可直接使用的片段。

### 凭证只认显式来源

`fetch-price.js` 的 key 原来只读 `LCSC_API_KEY`。现在多一个 `LCSC_KEY_FILE`（指到具体文件）。
**没有做目录扫描**——工具自己到处翻凭据文件，行为上和窃取没有区别，也不该由脚本替用户决定读哪个文件。

### 文档

- 新增 `README.en.md`，与中文版同结构；两边顶部互链
- 中文 README：立创从「可选」改「必需（随装配装）」，补 `--lcsc-key`、装配第 5 步、目录结构
- `AGENT.md`：第 1 步加入立创，写清「没有 key 就问用户一次、不要编、不要打进日志」；
  排查表补两条（下载失败 / 401）
- 用例数 109 → 110（新增 `LCSC_KEY_FILE` 用例），装配器 17 → 22（zip 与凭据 5 例）

## 0.3.3 — 2026-12-08

README 重写。原文把「为什么存在」写成了长段自述（12-04 返工 8 轮那套），
读者要先读完经历才知道这东西干什么——开源项目不该这样开头。改成先给结论、再给图和表。

- 开头压到 4 行：电气有 ERC/DRC 兜、非电气没人兜、所以前置成门禁
- 新增 `docs/pipeline.svg`：六阶段流水线图，一张图说清「谁在执行、交什么、卡在哪」
  （蓝色=脚本门禁 / 绿色=官方 skill / 橙色虚线=人工签字），底部三条硬约束直接画在图上
- 「六阶段」那张 7 列的入口/出口/人工确认点大表删掉，由图上信息承接；
  完整契约仍指向 `handoff-contract.md`
- 「不可协商的十条」改为两列表：约束 + 违反的后果（原版只有口号，没有代价）
- 「已知坑」由 6 条项目符号改为两列表，扫一眼能定位
- 立创 MCP 的三个客户端配置收进 `<details>`，不占正文
- 全文 386 行 → 252 行

## 0.3.2 — 2026-12-08

`fetch-price.js --live` 用真 key 跑通了 —— 0.3.1 只验到 401 那一层，这次是完整响应。

实测（C2906290 / TYPE-C 16P CB1.6 073）：

```
J1 ← C2906290
  price ← ¥0.2641 / MOQ 5 / 充足 / 1 档
  brand ← SHOU HAN(首韩)
  数据表 2 项，Datasheet 已记录
全部写入成功。
```

握手四步全通：`initialize` → `notifications/initialized` → `tools/call`（带 `Mcp-Session-Id`）→ SSE 解析。
`normalize()` 对真实返回的字段映射也对得上，价格、库存状态、品牌、参数表、Datasheet 都落了。

### 变更

- `--live` 分支补一行 `数据表 N 项`，与 `--from-json` 分支日志对齐
  （之前两条路输出条数不同，看不出到底取到参数没有）；mock 用例加了对应断言
- README 删掉「真端点只用假 key 验到 401」的说明，换成实测输出

## 0.3.1 — 2026-12-08

修 `fetch-price.js --live` 的鉴权头。**带着正确 key 也会 401**，而且报错只说 `invalid_token`，
看着像 key 有问题 —— 最容易把人引到错方向的那种 bug。

### 修复

- **鉴权头默认值写错**：`apikey: <key>` → `Authorization: Bearer <key>`。
  官方契约见 lcsc-mcp 自带 `lcsc-agent/SKILL.md`（凭据来源一节），之前那段代码是照「apikey 参数」
  的旧印象写的，从没对着端点验过。`LCSC_AUTH_HEADER` 保留，换头名时不加 `Bearer` 前缀
- **key 带了 `Bearer ` 前缀会被拼成 `Bearer Bearer xxx`**：现在先检测，已有前缀不重复加
- **401/403 报错补下一步**：直接指向重新生成 key 的页面，不再只甩 `invalid_token`
- `httpsPost` 支持 `http://` 与自定义端口 —— 只为本机 mock 服务端能跑端到端回归，生产端点仍是 https

### 测试（105 → 109）

- 鉴权头 3 个用例：自动补 `Bearer`、不重复加、换头名不加
- **`--live` 端到端 2 个用例**：本机 mock 服务端复刻真端点行为（非 `Authorization: Bearer` 一律 401），
  跑完整三步握手 `initialize` → `notifications/initialized`（202）→ `tools/call`（SSE + `Mcp-Session-Id`），
  断言价格真的落进锁、锁退回未冻结、会话头回带、key 错了给的是换 key 的指引
- 变异验证：把默认头改回 `apikey`，上面 2 个用例立刻报红（`HTTP 401 invalid_token`），修完复绿

**边界照旧**：真端点只用假 key 验到 401 那一层，真 key 的完整响应仍未跑过。

## 0.3.0 — 2026-12-08

从「WorkBuddy 专用」变成「任何读 SKILL.md 的 Agent 都能装」。之前只往 `~/.workbuddy/skills` 写，
换个宿主就不认，这套东西开源出来就没意义。

### 新增

- **`tools/targets.js`** — 目标 Agent 探测与 skills 目录解析。15 个候选（WorkBuddy / Claude Code /
  Codex / Cursor / 通用 `.agents` / Gemini / OpenCode / OpenClaw / Cline / Roo / Windsurf / Trae / Kiro /
  Continue / Goose），每个标 `verified` 区分「已核对官方文档」与「社区整理」。
  - **靠实证探测**：Agent 自己的配置根（`~/.claude` 这种）在，才判为已装；`detect()` 绝不建目录
  - **显式指定独占**：`PCB_SKILLS_DIR` → `--target` → 自动探测，前一级给了就只认它，不静默回退
  - 一个都没探测到就报错并列出候选，不猜路径
- **多目标安装**：`install.js` / `bootstrap.js` 默认装到**所有探测到的 Agent**，
  支持 `--target claude,workbuddy` / `--target all` / `--scope project --root <工程>` / `--list-targets`
- **官方 skill 按主目标分发**：主目标 = 已装官方 skill 最多的那个（说明是你在用的目录）；
  缺的 clone 进去，其余目标从主目标 `cpSync` 补齐。因为四个 pcb-* skill 是按同级目录找
  `easyeda-eprj3` 的，官方 skill 缺一份，那边 `mech.js` 就报「几何解析不可用」
- **`tools/tests/run.js`** — 17 个装配器用例：探测只认配置根、默认不写盘、`--dry-run` 不落地、
  已存在不覆盖、`--force` 才覆盖、`PCB_SKILLS_DIR` 指哪装哪、`--check` 不写盘、
  以及「装在任意 skills 根下都能找到同级上游脚本」
- README 新增「装在哪个目录」目录对照表 + 「立创商城 MCP」各客户端配置

### 变更

- **四个脚本不再写死 `~/.workbuddy/skills` 兜底**：`flow.js` / `mech.js` / `review.js` / `req.js`
  的依赖解析改为「同级目录优先 → 再扫各家 Agent 的用户级目录」。
  装到 `~/.claude/skills` 下实测 105 用例全绿，`mech.js` 单独 32 用例全绿。
- `flow.js` 的目录排除表补上各家 Agent 配置目录（`.claude` / `.cursor` / `.codex` …），
  防止把 `SKILL.md` 当成交付文档扫进去。
- `--check` 的就绪判据只看**主目标**：其他目标缺官方 skill 会在装配时补齐，
  不该因为它们还没复制到就把整台机器判成「未就绪」（否则首次装配永远 `--check` 不过）。
- 本套件测试数 105 → 105 领域 + 17 装配器，`bootstrap` 第 7 步两套都跑。

### 澄清

- **`lcsc-mcp` 从来没有绑定 WorkBuddy。** 它是立创自己的远程 MCP
  （`https://agent.szlcsc.com/mcp`，streamable-http + `Authorization: Bearer <key>`），
  无 token 实测 `401 invalid_token`；key 在 szlcsc.com/lc_agent.html 用立创账号生成。
  WorkBuddy 只是把它包成市场里的连接器并代存 key。
  **推论**：在别的 Agent 下你手里有 key，`fetch-price.js --live` 反而是主路径；
  WorkBuddy 里 key 被宿主托管读不到，才退回 `--from-json` 零凭证路线。

### 已验证

- 真实机器探测到 9 个 Agent（`~/.workbuddy` `.claude` `.codex` `.cursor` `.agents` `.gemini`
  `.config/opencode` `.openclaw` `.cline`），全部判为已装，路径逐条核对存在
- `node tools/bootstrap.js --target workbuddy,claude` 端到端：官方 skill 从主目标（WorkBuddy）
  复制到 `~/.claude/skills`，4 个 pcb-* 装上，105 + 17 全绿
- 在 `~/.claude/skills` 下直接跑 `pcb-flow/tests/all.js` → 105 通过 / 0 失败

---

## 0.2.0 — 2026-12-08

目标从「能装」变成「一句话装齐，用户不用判断还要装什么」。

### 新增

- **`tools/bootstrap.js` 一格装配入口**：环境检测 → 官方 skill → 本套件 → 回归测试，一条命令走完。
  - `--check` 只报告不写、`--dry-run` 只说要做什么、`--no-official` / `--no-tests` / `--force` 分别关掉对应步骤
  - EDA Pro 探测**调 `easyeda-cli` 自带的 `detect-easyeda-cli`**，不自己实现第二套路径猜测；校验版本 ≥ `4.1.70`
  - 缺哪个官方 skill 才 clone 哪个，已有的**一律不覆盖**；目录名以 `SKILL.md` 的 `name` 为准
  - clone 失败分两类补救：TLS 报错换 openssl 后端重试，网关瞬断（502/空回复）退避重试 3 次
  - 落 `assembly.json`（已 gitignore），记录客户端版本、各 skill 的 git commit、测试结果
- **`examples/one-shot-prompt.md`**：从装配到许愿的可复制提示词，附「每句挡住什么」对照表
- README 增加「和嘉立创 EDA 官方 skill 的关系」：逐项对照职责、什么时候该装什么、依赖单向且零侵入

### 修复

- **装配顺序错**：探测器由 `easyeda-cli` 提供，第 3 步跑时它可能还没装，于是把「当时没探测器」
  误报成「客户端不可用」，让人白去重装 EDA。改为官方 skill 装完后按 `no-detector` 原因重探一次。
- **clone 失败信息没信息量**：只截 git 输出最后一行，拿到的是 `and the repository exists.`。
  改为优先取 `fatal:` / `error:` 那行。
- **`PCB_OFFICIAL_GIT_BASE` 支持内网镜像**（`file://` 或本地目录），同时让装配路径能离线自测。

### 已验证

- 空环境 + 本地镜像：一条命令装齐，装完 105 用例全绿，退出码 0
- 必需 skill 全部 clone 失败：退出码 1，逐项报红，不粉饰
- 本机真实环境：`--check` 识别 `lceda-pro 4.1.126`（mainland，在 PATH 上，`cliCapable:true`）

---

## 0.1.0 — 2026-12-08

首个版本。四个 skill + 薄编排层，105 个回归用例全绿。

### 新增

- **`pcb-requirements`** — S1 需求采集 + S2 选型冻结
  - `req.js`：8 项必填（含对象型 `mechanical.max_size_mm`）+ 建议问 + 已套用默认；复用 `easyeda-eprj3` 的电气档 `intake.check()`
  - `select.js`：关键件强制 `body_mm` / `height_mm` / `mount` / `source`；插拔件强制 `overhang_mm` / `plug_direction`；`check` / `freeze` 纯离线
  - `fetch-price.js`：吃 `lcsc-mcp` 原始返回写锁，零凭证；料号不符拒绝写入（`--force` 也拦）；不碰尺寸字段
- **`pcb-layout-rules`** — S4 机械门禁，M001–M012
  - 复用 `easyeda-eprj3` 的 `drc.pcbGeometry()`，只补 `hasThru`、焊盘 thru 层、统一 copper
  - 支持 `.eprj3` 与 `pcb/*.epcb2`
- **`pcb-design-review`** — S5 交付评审，R001–R016，只读
  - 产出自包含事实包 `pkg.json` 给无继承上下文的评审者
- **`pcb-flow`** — 薄编排层，F001–F016，零领域规则
  - 6 阶段判定、交接物完整性、时序倒挂、跳阶段、脚本不可用按未通过
- **回归测试** — `pcb-flow/tests/all.js` 统一入口，105 用例 / 4 套件
  - 全部合成 fixture 写系统临时目录，绝不读写真实工程
- **`tools/install.js`** — 安装到 `~/.workbuddy/skills`，默认不覆盖
- **`docs/skill-stack.html`** — 能力与关系总览页，单文件离线可看
- **`AGENT.md`** — 给 AI Agent 的自包含安装与使用入口

### 修复（真实运行与回归测试抓出）

| # | 问题 | 后果 | 抓出方式 |
|---|---|---|---|
| 1 | `review.js` R015 按数组判 `.length`，实际 `mech.check()` 返回对象 | 机械门禁带阻断项时评审层不报警 = **带错评审被放行** | 回归测试 |
| 2 | `flow.js` 忽略 `--deliver`，同深度按字母序选中归档件 | F008 假阳性，骗你去重建一块没问题的板 | 真实工程运行 |
| 3 | `flow.js` 门禁入口只看 `frozen` | 假锁即可放行 S4/S5，报告自相矛盾 | 构造工程 |
| 4 | `req.js` 的 `empty()` 对 `{w:null,h:null}` 返回 false | 板框上限门禁失效（M001 依赖此值） | 回归测试 |
| 5 | `flow.js` `scriptPath` env 不存在时静默回退默认路径 | 指定的实现被悄悄换掉，F013 永不触发 | F013 用例 |
| 6 | 合成 `.epcb2` 文档顺序错（FOOTPRINT 紧跟 ATTR） | 10 条「额外器件违规」断言静默为空 | 32 条里 10 条失败 |
| 7 | `req.js check` 文件不存在时抛未捕获异常 | exit 1 + 堆栈，不是友好用法错误 | 回归测试 |
| 8 | `review.js` `loadMech()` 硬编码了某个 Windows 用户名的绝对路径，且 env 不存在时静默回退 | 仓库带别人用户名；指定的 mech 实现被悄悄换掉 | 仓库规范化时发现 |

### 已知边界

- 3D 几何（真实 courtyard、3D 干涉、外壳配合）拿不到，只能供应商图纸或 STEP
- 不能自动布线 / 铺铜（叠层配置缺失）
- 官方 `lcsc-mcp` 已服务端裁剪库存数量与完整阶梯价（lcsc-agent SKILL.md 3.11，2026-12-08 实测）
- `fetch-price.js --live` 的 MCP 握手未实测（无凭证没法验）；推荐用 `--from-json`
- S6 纸样与人工签字永远只能人工，本层结构上给不出「可以打样」
