# 电气验收规则（E001–E009）

电气门禁只消费 `pcb-exec` 写入 `.wishpcb/runs/<run-id>/exec/` 的原始证据。它不启动客户端、不访问网络、不修改工程，也不把未知当通过。

| 代码 | 判据 | 证据 |
|---|---|---|
| E001 | SCH DRC error 为 0；显式 `--warning-policy error` 时 warning 也必须为 0 | `exec/sch-drc.json` |
| E002 | PCB DRC 完整且违规为 0；`INCOMPLETE_RESULT` / `complete=false` 一律失败 | `exec/pcb-drc.json` |
| E003 | 布线终态为 `completed` 且 `unroutedCount=0`；`manual-required` / `unknown` 都不是完成。2026-12-15 起要求真实飞线证据：`ratlineCalculatingStatus` 必须为 `active`、`ratlineTruncated` 不得为 true、`unroutedCountSource` 必须存在（`total` 或完整翻页的 `items`）；`unroutedCount` 必须可解析为数值，缺失/`null` 一律阻断。**空 `items` 不等于 0 飞线**（实测 `getRatlines({cursor:'99'})` 返回 `items:[]` 而 `total:2`） | `exec/route-result.json` |
| E004 | 原理图/PCB 网表差异数组长度为 0 | `exec/netlist-diff.json` |
| E005 | 真实铜拓扑无空网络浮铜、无不同网络坐标接触、焊盘按网络连通；有真实覆铜填充时允许由覆铜连通 | `exec/copper.json`、`exec/pour.json` |
| E006 | 当前仅覆盖 via 环距，不覆盖 through-hole pad annular。判定链：① `design-rules.json` 损坏 → 阻断；② PCB DRC 明确报环距相关违规 → 阻断，即使 `copper.vias=[]`；③ 缺 `copper.json` 或缺 `copper.vias` 数组 → 阻断，不能假设无过孔；④ `copper.vias.length=0` → `not-applicable` note，不作为 error；⑤ 有过孔且取得显式 `viaAnnularMinMil`（client-rule-configuration / user / frozen）→ 按 `(外径 - 孔径)/2` 做几何检查并记录 source；⑥ 有过孔、无显式阈值但完整 `PCB_Drc.checkDetailed` 结果 `failedItems=0`、包含 groups、且 groups/违规明细能证明覆盖 `annular / Pad Hole Ring / Hole Ring / Via Ring / 环距 / 孔环` 且无相关违规 → 按 `pcbDrc` 证据通过，并在 notes 说明独立阈值未获取；⑦ 有过孔但无法证明覆盖且无显式阈值 → 按“未获取”阻断。不得把 `Physical Error` 猜成环距组，不得从默认过孔尺寸推算，也不得猜制造厂阈值 | `exec/design-rules.json`、`exec/pcb-drc.json`、`exec/copper.json`、可选 `selection.lock.json` / `constraints.json` |
| E007 | 每个覆铜边框都有对应 `PCB_PrimitivePoured` 填充且 `fillCount > 0` | `exec/pour.json`、`exec/copper.json` |
| E008 | `counts` 与实际数组长度一致，且没有 `truncated` 标记 | `exec/copper.json` |
| E009 | `design.json` 声明的关键电源回路网络必须出现在真实铜中并具备回流路径；未声明时记 warn/not-applicable | `design.json`、`exec/copper.json`、`exec/netlist-diff.json` |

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
