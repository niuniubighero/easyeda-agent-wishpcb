# 电气验收规则（E001–E009）

电气门禁只消费 `pcb-exec` 写入 `.wishpcb/runs/<run-id>/exec/` 的原始证据。它不启动客户端、不访问网络、不修改工程，也不把未知当通过。

| 代码 | 判据 | 证据 |
|---|---|---|
| E001 | SCH DRC error 为 0；显式 `--warning-policy error` 时 warning 也必须为 0 | `exec/sch-drc.json` |
| E002 | PCB DRC 完整且违规为 0；`INCOMPLETE_RESULT` / `complete=false` 一律失败 | `exec/pcb-drc.json` |
| E003 | 布线终态为 `completed` 且 `unroutedCount=0`；`manual-required` 不是完成 | `exec/route-result.json` |
| E004 | 原理图/PCB 网表差异数组长度为 0 | `exec/netlist-diff.json` |
| E005 | 真实铜拓扑无空网络浮铜、无不同网络坐标接触、焊盘按网络连通；有真实覆铜填充时允许由覆铜连通 | `exec/copper.json`、`exec/pour.json` |
| E006 | `(过孔外径 - 孔径) / 2 >= viaAnnularMinMil`；规则缺失时阻断 | `exec/copper.json`、`exec/design-rules.json` |
| E007 | 每个覆铜边框都有对应 `PCB_PrimitivePoured` 填充且 `fillCount > 0` | `exec/pour.json`、`exec/copper.json` |
| E008 | `counts` 与实际数组长度一致，且没有 `truncated` 标记 | `exec/copper.json` |
| E009 | `design.json` 声明的关键电源回路网络必须出现在真实铜中并具备回流路径；未声明时记 warn/not-applicable | `design.json`、`exec/copper.json`、`exec/netlist-diff.json` |

## 用法

```bash
node electrical.js check --project <工程> [--evidence <runDir>] [--design design.json] [--stage S3] [--warning-policy error] [--json]
```

`--stage S3` 只检查原理图 DRC，用于 S3 出口；完整电气验收在 S4.5 执行。
