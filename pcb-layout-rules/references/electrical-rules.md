# 电气验收规则（E001–E010）

电气门禁只消费 `pcb-exec` 写入 `.wishpcb/runs/<run-id>/exec/` 的原始证据。它不启动客户端、不访问网络、不修改工程，也不把未知当通过。

| 代码 | 判据 | 证据 |
|---|---|---|
| E001 | SCH DRC error 为 0；显式 `--warning-policy error`/`--strict-warnings` 时 warning 也必须为 0。P3.12 起 `exec/sch-drc.json` result 为 verbose 归一形状 `{violations,warnings,complete,raw}`（readback 用 `SCH_Drc.check(true,false,true)`）；**布尔 true/false 一律判「格式无法解析」fail-closed，不得把布尔 true 当通过**；缺文件/INCOMPLETE_RESULT 同样阻断 | `exec/sch-drc.json` |
| E002 | PCB DRC 完整且违规为 0；`INCOMPLETE_RESULT` / `complete=false` 一律失败 | `exec/pcb-drc.json` |
| E003 | 布线终态为 `completed` 且 `unroutedCount=0`；`manual-required` / `unknown` 都不是完成。2026-12-15 起要求真实飞线证据：`ratlineCalculatingStatus` 必须为 `active`、`ratlineTruncated` 不得为 true、`unroutedCountSource` 必须存在（`total` 或完整翻页的 `items`）；`unroutedCount` 必须可解析为数值，缺失/`null` 一律阻断。**空 `items` 不等于 0 飞线**（实测 `getRatlines({cursor:'99'})` 返回 `items:[]` 而 `total:2`） | `exec/route-result.json` |
| E004 | 原理图/PCB 网表差异数组长度为 0。P3.13 起 readback 先激活 sch 页取 sch 网表、再激活 pcb 取 pcb 网表，两侧都非空才解析 Protel2 网块比较；**任一侧空 → diff=null + sideEmpty=true，E004 判格式非法/缺证据 fail-closed，不得伪造 diff=0** | `exec/netlist-diff.json` |
| E005 | 真实铜拓扑无空网络浮铜、无不同网络坐标接触、焊盘按网络连通；有真实覆铜填充时允许由覆铜连通 | `exec/copper.json`、`exec/pour.json` |
| E006 | 仅覆盖 via 环距，不覆盖 through-hole pad annular（后者由 E010 负责）。判定链：① `design-rules.json` 损坏 → 阻断；② PCB DRC 明确报环距相关违规 → 阻断，即使 `copper.vias=[]`；③ 缺 `copper.json` 或缺 `copper.vias` 数组 → 阻断，不能假设无过孔；④ `copper.vias.length=0` → `not-applicable` note，不作为 error；⑤ 有过孔且取得显式 `viaAnnularMinMil`（client-rule-configuration / user / frozen）→ 按 `(外径 - 孔径)/2` 做几何检查并记录 source；⑥ 有过孔、无显式阈值但完整 `PCB_Drc.checkDetailed` 结果 `failedItems=0`、包含 groups、且 groups/违规明细能证明覆盖 `annular / Pad Hole Ring / Hole Ring / Via Ring / 环距 / 孔环` 且无相关违规 → 按 `pcbDrc` 证据通过，并在 notes 说明独立阈值未获取；⑦ 有过孔但无法证明覆盖且无显式阈值 → 按“未获取”阻断。不得把 `Physical Error` 猜成环距组，不得从默认过孔尺寸推算，也不得猜制造厂阈值 | `exec/design-rules.json`、`exec/pcb-drc.json`、`exec/copper.json`、可选 `selection.lock.json` / `constraints.json` |
| E007 | 每个覆铜边框都有对应 `PCB_PrimitivePoured` 填充且 `fillCount > 0` | `exec/pour.json`、`exec/copper.json` |
| E008 | `counts` 与实际数组长度一致，且没有 `truncated` 标记 | `exec/copper.json` |
| E009 | `design.json` 声明的关键电源回路网络必须出现在真实铜中并具备回流路径；未声明时记 warn/not-applicable | `design.json`、`exec/copper.json`、`exec/netlist-diff.json` |
| E010 | 金属化通孔焊盘环距 ≥ 显式阈值；阈值缺失或几何不足以判定时 fail-closed 阻断（判定链见下） | `exec/copper.json`、`constraints.json`（`electrical.padAnnularMin`）、`exec/pcb-drc.json` |

## 用法

```bash
node electrical.js check --project <工程> [--evidence <runDir>] [--design design.json] [--stage S3] [--warning-policy error] [--json]
```

`--stage S3` 只检查原理图 DRC，用于 S3 出口；完整电气验收在 S4.5 执行。

E006 的显式阈值只能来自：

```json
{
  "electrical": {
    "viaAnnularMinMil": 5,
    "viaAnnularMinSource": "user | frozen"
  }
}
```

或：

```json
{
  "viaAnnularMin": { "value": 5, "source": "user | frozen" }
}
```

可放在 `constraints.json` / `selection.lock.json`，也可通过 CLI `--via-annular-min-mil 5 --via-annular-source frozen` 显式传入。Agent 不得自行推断或填写该阈值。

**上游来源（2026-12-15 起接通）：** 阈值应当从需求层长出来，而不是在电气门禁现场临时塞。
`req.json` 的 `electrical_rules`（`via_annular_min_mil` / `via_annular_source` / `via_annular_evidence` / `confirmed_by`）
由 `pcb-requirements` 的 `req.js check` 把守三件套完整性，再由 `pcb-placement` 的
`constraints derive` 传播成 `constraints.electrical.viaAnnularMin = { value, unit:"mil", source, evidence, confirmed_by }`，
`constraints check` 以 C033/C034 复核，最后由 `pcb-flow` 在 S4.5 用 `--constraints` 传进本脚本。
优先级仍是 CLI > constraints > lock > design-rules；四条来源都拿不到 `user`/`frozen` 阈值时，
E006 按第 ⑥/⑦ 条走 DRC 覆盖证明或 fail-closed，绝不因为"链路接上了"就放宽。

### 2026-12-15 真实只读 DRC group 采样

在系统临时目录的最小合成 `.eprj3` 工程中，使用当前安装版 `lceda-pro 4.1.128.eafc08c8` 只读执行 `PCB_Drc.checkDetailed({ includeGroups: true })`，默认规则配置为 `JLCPCB Capability(Two Layers Board)`，实际返回：

```text
state: passed
totalCount: 0
failedItems: 0
violations: []
groups:
  Clearance Error
  Clearance Error in the same footprint
  Physical Error
  Differential Pair Error
  Connection Error
  Netlist Error
  Panel Interference
  Creepage Error
```

实际 groups 中没有 `annular`、`Pad Hole Ring`、`Hole Ring`、`Via Ring`、`环距` 或 `孔环` 相关名称。因此当前配置下不能用 PCB DRC group 证明环距规则已覆盖；E006 在存在过孔且无显式阈值时保持 fail-closed。不得把 `Physical Error` 猜测为环距检查组。

**E010 前置证据已具备（2026-12-15，P3.8a）：** `exec/copper.json` 的 `pads[]` 现在带真实焊盘几何
（`padShape` / `shapeKind` / `shapeWidth` / `shapeHeight` / `hole` / `holeType` / `holeDiameter` /
`holeLength` / `metallization` / `mount` / `bbox`），`mount` 由 `getState_Hole()` 是否为 null 判定
（**不看 layer**：实测 through-hole 焊盘 layer=12、SMD 是 layer=1，但 layer 只是层归属）。
through-hole pad annular 所需的输入齐了，但 **E010 本阶段未启用**，E006 的覆盖边界不变。
将来实现 E010 时必须把 `mount='unknown'`（旧证据没有 hole 字段）当"未获取"阻断，不得当成 SMD 跳过。
字段契约见 `pcb-exec/references/pad-geometry-evidence.md`。

**覆盖边界：** E006 当前仅覆盖 via 环距，不覆盖 through-hole pad annular；缺 `exec/copper.json`、缺 `copper.vias` 数组、缺过孔几何字段或缺规则/DRC 覆盖证据时，不得假装通过。`copper.vias=[]` 只能证明当前 via 环距检查不适用，不能证明 through-hole pad annular 合格。

### 2026-12-15 真实飞线采样（E003 的证据来源）

在系统临时目录的两个合成 `.eprj3` 工程里，用当前安装版 `lceda-pro 4.1.128.eafc08c8` 只读调用
`PCB_Document.getRatlines` / `getCalculatingRatlineStatus`，实测：

| 场景 | 调用 | 真实返回 |
|---|---|---|
| 未布通（两只 0603 已摆放、零铜） | `getRatlines({})` | `{items:[2 条 IPCB_Ratline], hasMore:false, total:2}` |
| 同上，分页 | `getRatlines({limit:1})` | `{items:[1], hasMore:true, nextCursor:"1", total:2}` |
| 同上，第二页 | `getRatlines({limit:1, cursor:"1"})` | `{items:[1], hasMore:false, total:2}` |
| **游标越界** | `getRatlines({limit:1, cursor:"99"})` | `{items:[], hasMore:false, total:2}` ← 空 items ≠ 0 飞线 |
| 网络过滤 | `getRatlines({net:"LINK"})` | `{items:[1], hasMore:false, total:1}`（total 只算该网络） |
| 已布通（LINK/RETURN 全连） | `getRatlines({})` | `{items:[], hasMore:false, total:0}` |
| 飞线计算状态 | `getCalculatingRatlineStatus()` | `"active"` |
| 画布未激活 | `getRatlines({})` | `{ok:false, error:{code:"UNSUPPORTED", message:"扩展 API 不可用（extensionApi.PCB_Document.getRatlines）：Error: 指定的主题消息在对应的画布内没有相关订阅"}}` |
| 画布未激活 | `getCalculatingRatlineStatus()` | `TypeError: Cannot read properties of null (reading 'status')` |

参数约束（实测报错）：`limit` 必须是 1..1000 的整数，`cursor` 必须是非负整数，否则 `INVALID_PARAM`。
`IPCB_Ratline` 字段全部 required：`primitiveId / net / startId / endId / start{x,y} / end{x,y} / length / locked`。

因此 E003 只认三件事同时成立的 `completed`：飞线计算 `active`、翻页未被截断、权威计数
（优先 `total`，无 `total` 才用完整翻页的累计条数）为 0。任何 `null` / `undefined` / `UNSUPPORTED` /
`inactive` / 截断 / 结构解析不了都是 `unknown`，一律阻断。完整契约见
`pcb-exec/references/ratline-evidence.md`。

## E010 通孔焊盘环距（through-hole pad annular）

E006 只管 via 环距；E010 管**金属化通孔焊盘**的环距。两者互不替代：`copper.vias=[]`
不能证明焊盘环距合格，全 SMD 板也不会触发 E010。

### 阈值来源（唯一）

`constraints.electrical.padAnnularMin = { value, unit:"mil", source, evidence, confirmed_by }`，
由 `req.json` 的 `electrical_rules.pad_annular_min_mil / pad_annular_source / pad_annular_evidence`
加上共用的 `confirmed_by` 经 `constraints derive` 传播而来（`constraints check` 用 C035/C036 把守）。
四件套缺一即视为"没有阈值" → 走 fail-closed 分支。**不读 lock、不读 design-rules、不用 CLI 传参、
不用默认值** —— 客户端规则配置里没有独立的 pad annular 字段（P3.2 已实测），猜一个等于给假绿背书。

### 判定链（顺序执行，保守 fail-closed）

| 步 | 条件 | 结果 |
|---|---|---|
| a | 缺 `exec/copper.json`，或 `copper.pads` 不是数组 | **阻断**：无法确认是否存在通孔焊盘，不得假设没有 |
| b | 任一焊盘 `mount='unknown'` 或缺 `mount` 字段 | **阻断**：旧证据/getter 失败不得默认当 SMD 跳过 |
| c | 没有 `mount='through-hole'` 且 `metallization=true` 的焊盘 | `not-applicable` note（**不是 error**），msg 说明本项不覆盖 via 环距 |
| d | 通孔焊盘 `metallization=false` | 逐个 `not-applicable` note，不阻断（非金属化孔无环距要求；**无真实样本**） |
| d | 通孔焊盘 `metallization` 为 null/缺失 | **阻断**：未获取不得当作非金属化而跳过 |
| e | 有合法显式阈值 | 对每个金属化通孔焊盘做几何判定（见下），不足则 error |
| f | 无显式阈值，但 PCB DRC 明确报出 pad annular / ring 类违规 | **阻断**，并引用 DRC 违规条数 |
| f | 无显式阈值且 DRC 无相关违规 | **阻断**（fail-closed）：P3.2 实测默认 JLCPCB 两层板配置的 DRC groups 里没有环距组，"DRC 通过"不等于环距合格 |

### 环距公式（保守下界）

```text
环距(mil) = ( min(shapeWidth, shapeHeight) − holeMaxDim ) / 2

holeMaxDim：ROUND      → holeDiameter（直径）
            RECT       → holeDiameter（方孔边长）
            SLOT       → max(holeDiameter 槽宽, holeLength 槽长)
            ROUND_RECT → max(holeDiameter 宽, holeLength 长)
```

用"最小外形边 × 最大孔维度"是**保守下界**：真实环距只会更大，不会更小，所以判过就不会漏判。
代价是异形焊盘（长条 SLOT、圆角矩形）可能比真实情况更严格 —— 这是有意的，放宽需要用户改规则。

**只有满足全部前提才做几何判定**，否则一律阻断并写明"无法判定"，不估算：
`shapeSupported === true`、`holeType ∈ {ROUND, RECT, SLOT, ROUND_RECT}`、`holeDiameter` 为正数、
`holeOffsetX === 0 && holeOffsetY === 0`（孔必须居中）、无影响几何的 `getError`。
偏心孔之所以阻断：`(min边 − 孔)/2` 只在孔居中时才是环距，偏心时最小环距出现在偏移方向，
本层不做偏心肌何计算，也不拿居中公式凑一个数。

### padType 与 metallization 语义

- `padType`：0 NORMAL / 1 TEST（测试点）/ 2 MARK_POINT（标识点）。**1 与 2 不豁免**，照常判定，
  只在 note（达标）或 finding（不足）里记录 `padType`。豁免只能由用户将来改规则，代码不默认放行。
- `metallization`：是否金属化孔壁。只有 `true` 参与判定；`false` 记 note 不阻断；
  `null`/缺失视为未获取 → 阻断。

### finding / note 字段

error finding 附带 `pad`（图元 ID）、`designator`、`net`、`padType`、`ringMil`、`thresholdMil`、
`thresholdSource`、`holeType`；`geometric-check` note 附带 `source`、`thresholdMil`、`evidence`、
`confirmedBy`、`platedThroughHolePads`、`nonPlatedPads` 与公式说明。

### 无真实样本、只有 fixture 覆盖的分支

以下分支的字段结构来自 P3.8a/P3.8b 真机采样，但**取值组合没有真机样本**，全部按保守方向处理：

- `metallization=false`（非金属化孔）—— 真机样本全是 `true`
- `padType=1 / 2`（测试点、标识点）—— 真机样本全是 `0`
- `SLOT` / `ROUND_RECT` / `RECT`（方孔）孔 —— 真机样本只有 `ROUND 30mil`
- `POLYGON` 外形（`shapeSupported=false`）—— 真机样本只有 `RECT` 与 `ELLIPSE`
- 偏心孔（`holeOffsetX/Y ≠ 0`）—— 真机样本偏移均为 0
- 多页焊盘摘要（>1000 焊盘）导致的 `padSummaryTruncated`

### 上游链路

`req.json electrical_rules.pad_annular_*`（`req.js check` 把守三件套 + 人确认）
→ `placement.js constraints derive` 传播成 `constraints.electrical.padAnnularMin`
→ `constraints check`（C035 缺人确认 / C036 值·单位·来源·出处非法）
→ `flow.js` 在 S4.5 用 `--constraints` 传进本脚本 → E010。
flow 不复制判据，E010 的 error 通过既有电气门禁汇入 **F025**，阶段停在 S4.5。
