# 电气验收规则（E001–E009）

电气门禁只消费 `pcb-exec` 写入 `.wishpcb/runs/<run-id>/exec/` 的原始证据。它不启动客户端、不访问网络、不修改工程，也不把未知当通过。

| 代码 | 判据 | 证据 |
|---|---|---|
| E001 | SCH DRC error 为 0；显式 `--warning-policy error` 时 warning 也必须为 0 | `exec/sch-drc.json` |
| E002 | PCB DRC 完整且违规为 0；`INCOMPLETE_RESULT` / `complete=false` 一律失败 | `exec/pcb-drc.json` |
| E003 | 布线终态为 `completed` 且 `unroutedCount=0`；`manual-required` 不是完成 | `exec/route-result.json` |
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

**覆盖边界：** E006 当前仅覆盖 via 环距，不覆盖 through-hole pad annular；缺 `exec/copper.json`、缺 `copper.vias` 数组、缺过孔几何字段或缺规则/DRC 覆盖证据时，不得假装通过。`copper.vias=[]` 只能证明当前 via 环距检查不适用，不能证明 through-hole pad annular 合格。
