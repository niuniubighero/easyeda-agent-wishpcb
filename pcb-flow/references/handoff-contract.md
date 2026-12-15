# 交接契约

本层不判定领域正确性，只判定**交接物在不在、是不是比上游旧、有没有跳阶段**。
下面是每个阶段的产出者、消费者，以及缺失时的具体后果。

## S1 需求采集

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-requirements` 的 `req.js template` + 用户填写；启用布局层时 `pcb-placement` 的 `constraints derive` + 用户确认 |
| 消费者 | S2 选型（`select.js init --req`）、S3.5 布局候选（`constraints.json`）、`easyeda-eprj3` 的 `intake.js resolve` |
| 交接物 | `req.json`；启用布局层时另有 `constraints.json`（L0 冻结约束，`confirmed_by` 非空） |
| 出口判据 | `req.js check --req req.json` exit 0；启用布局层时 `placement.js constraints check` exit 0 |

**缺了会怎样：** 非电气需求（怎么用、装不装壳、谁焊、回流几面、板框上限、每个接口的插拔方向与外伸）
从未被采集。12-04 返工 8 轮的根因。选型没有约束，布局没有基准。

`constraints.json` 缺了会怎样：屏接口必须在正面、气体传感器必须在背面、按键在板边、Type-C 开口对外
这类约束只活在需求自然语言里，布局阶段判不了 —— 候选生成器不知道该冻谁、该让谁动。
12-10 空气质量检测仪的布局死磕，一半根因在这。

`req.json` 的 `electrical_rules`（可选，默认全 `null`）是显式电气阈值的唯一合法入口：
填了 `via_annular_min_mil` 就必须同时给 `via_annular_source`（`user`/`frozen`）、
`via_annular_evidence`、`confirmed_by`，`constraints derive` 才会把它传播成
`constraints.electrical.viaAnnularMin`，S4.5 的 E006 才有几何判据。
不填时 E006 保持 fail-closed —— 这是设计意图，本层不代为放宽。

**人工确认点：** 需求摘要 + L0 冻结约束清单必须由用户回"可以"。**这是全流程唯一的前置人工参与。**

**本层不判：** 必填到底缺哪几项 —— 那是 `req.js` 的 `missing` 清单；约束合不合理 —— 那是 `constraints.js` 的 C 系列。本层只读 exit code。

## S2 选型冻结

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-requirements` 的 `select.js`（数据源：`lcsc-mcp` + 供应商图纸/STEP） |
| 消费者 | S4 机械门禁（`mech.js --lock`）、S5 评审（R004 料号、R009 标注、R014 高度来源） |
| 交接物 | `selection.lock.json`（`frozen=true`） |
| 出口判据 | `select.js check` exit 0 **且** `frozen === true` |

**缺了会怎样：** 没有 `body_mm` / `height_mm` / `overhang_mm` / `plug_direction`，
机械门禁的 Z 向、插拔包络、沉板结构全部无法判定。`mech.js` 会直接拒绝未冻结的锁。

**本层额外查的时序：** `req.json` 是否比锁新（F005）。冻结之后又改需求 = 锁里的尺寸可能已失效。

**人工确认点：** 无。库存/价格/尺寸来源由 `select.js` 门禁自动判，异常才上报。关键件尺寸必须来自
图纸/STEP，缺了 `select.js` 直接报阻断 —— 不是"问用户"，是脚本判不了就卡住。

## S3 原理图生成与盲审

| 项 | 内容 |
|---|---|
| 产出者 | 生成后端 + `pcb-exec`（native-v2） |
| 消费者 | S3.5 PCB 导入与布局候选、S5 最终评审 |
| 交接物 | legacy：`design.json`；native-v2：`design.json`、原理图源文件、`exec/sch-drc.json`、`review/sch-review.json` |
| 出口判据 | legacy：`design.json` 存在；native-v2：`electrical.js --stage S3` exit 0 且 `review-state.js --stage S3` exit 0 |

**legacy 只看存在性，且必须明确报告它不能证明电气正确。** native-v2 不再把文件存在当电气通过：SCH DRC 必须来自 `pcb-exec` 原始证据，原理图盲审必须是 fresh reviewer 的文件化 verdict。

**本层额外查的时序：** `design.json` 是否比 PCB 新（F008）、选型锁是否比 PCB 新（F009）。

## S3.5 布局候选与评分

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-placement` 的 `placement.js candidates` / `score` / `propose` / `verify`；native-v2 的 PCB 导入与 `pcb.dump` 由 `pcb-exec` 执行 |
| 消费者 | S4 机械门禁（只在 S3.5 通过后跑）、布线器（消费选优后的布局）、下一轮 `propose`（消费布线失败） |
| 交接物 | `pcb/*.epcb2`、`constraints.json`（输入）、`pcb-dump.json`、`layout/score.json`、`layout/layout_vNN/`；布线后另有 `proposals.json` |
| 出口判据 | PCB 几何存在；`placement.js score` exit 0 **且** ranking 非空；native-v2 的 `pcb-dump.json` 必须来自当前 run |

**为什么这一层存在：** 12-10 空气质量检测仪跑了 7 轮全量重布，失败网络 13/8/11/8/10/9/13 震荡，
CLEAR / VIA_COST / 排序方向全调过，**布局一次没动**。最后靠转角惩罚、逃逸走廊、平面过孔保留区
三个结构性修复降到 2，定稿仍接受 7 网络人工补线。那 7 个网络全是 0.4mm 连接器引脚：唯一合法出口是
长轴尖端，贴脸铜 5.2mil，布线要 9.2mil —— 差 0.1mm。连接器转 90°、平移 0.3mm、或布局期留禁布环，
这 7 个失败根本不存在。

可布性主要由布局决定，布线器只能在剩余空间里协商。**搜索预算必须投在布局空间，不是布线器参数空间。**

**闭环规则：** 有 `fails*.txt/log` 而没有 `proposals.json` → F019。布线失败必须先经 `propose`
翻译成布局提案（旋转/内移/禁布环/改层），才允许调布线器参数。`propose` 也可能结论是
"归因不在布局"（P000/P002/P003）—— 那也是结论，不是没跑。

**人工确认点：** 无。L0 违反的候选由 `placement.js` 直接作废并报告，不许为过门禁放宽 L0。
选优用字典序（L0 → L2 → L3），不用加权求和 —— 烂权重会把硬失败平均掉。

## S4 机械门禁

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-layout-rules` 的 `mech.js check` |
| 消费者 | S5 评审（R015 要求 `mechFindings` 清零） |
| 交接物 | findings（0 条 error） |
| 出口判据 | `mech.js check --pcb <pcb> --lock <lock>` exit 0；native-v2 追加 `--native`，启用 M013–M016 实测证据规则 |

**入口条件：** PCB 几何存在 **且** 选型锁已冻结 **且** 布局候选层通过（启用时）；native-v2 还要求 S3 原理图盲审通过。不满足时本层**不跑**机械门禁 ——
没有尺寸基准、或坐标从未经过 L0 检验与评分选优的机械检查是空转，跑出来的"通过"比不跑更危险。

**修法：** 改布局回 `pcb-placement` 重新生成候选并评分（不是手工拖坐标）。**不许为了过门禁放宽约束** ——
L0 违反就是候选作废；确实要改产品定义（板框上限/限高/回流面）才回 S1 重走人确认。

**人工确认点：** 无。

## S4.5 布线、铺铜与电气/美观门禁（native-v2）

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-exec` 的 `route.apply` / `pcb.rebuildPour` / `pcb.exportEvidence`；`pcb-layout-rules` 的 `electrical.js` 与 `aesthetics.js` |
| 消费者 | S5 交付评审 |
| 交接物 | `exec/route-result.json`、`exec/pcb-drc.json`、`exec/netlist-diff.json`、`exec/copper.json`、`exec/pour.json`、电气/美观 findings |
| 出口判据 | 布线终态 `completed` 且 `unroutedCount=0`；`electrical.js check` exit 0；`aesthetics.js check` 无 error |

legacy 模式没有 S4.5 原生证据，不得把 S4 通过伪装成电气/美观通过。默认布线策略是 `manual-assisted`；`auto` 必须显式指定，且自动布线的终态、失败网络和日志都要落盘。

`route.apply` 的 effect 由策略决定：`manual-assisted` 是**只读飞线证据导出**（没有 `exec/backup.json` 是正常的，F023 不得因此阻断）；`auto` 是**写操作**，必须有备份、保存、读回与磁盘哈希证据。判定权威是 `manifest.plan.operations[].effect`（由 `planner.effectOf` 写入），flow 不按操作名再猜一套。

## S5 交付评审

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-design-review` 的 `review.js verify` / `report` / `collect`；native-v2 另有 `review-state.js` 与 `docs-sync.js` |
| 消费者 | 无继承上下文的独立评审者（读 `pkg.json`）、用户 |
| 交接物 | `review.md`、`pkg.json`；native-v2 另有 `review/final-review.json`、`review/ledger.json`、三文档同步结果、`exec/project-export.json` |
| 出口判据 | `review.js verify` exit 0；native-v2 还要求 final verdict fresh、P0 ledger verified、DESIGN/BOM/CHECKLIST 同步、最终导出存在 |

**入口条件：** legacy 为 S4 通过；native-v2 为 S4.5 通过。带错评审等于给错误背书。

**本层不判：** R 规则任何一条。那是 `review.js` / `review-state.js` / `docs-sync.js` 的事，本层只读 exit code 和 findings 的 code 列表。

## S6 纸样与打样决定

| 项 | 内容 |
|---|---|
| 产出者 | **人工** |
| 消费者 | 用户 |
| 交接物 | 1:1 纸样（真打印）+ "本地无证据"清单的人工签字 |
| 出口判据 | 本层**判不了** |

**文件存在不等于做过。** 有 `1to1.svg` 不等于打印过、比对过。
本层只能看文件在不在（F014），签字只能由人做。

**本层永远不说"可以打样"。** 结构上给不出这个结论：真实 courtyard、3D 干涉、外壳开孔、
沉板卡槽深度、装配顺序、电气 DRC、射频性能都在"本地无证据"清单里。

## 交付包

`--deliver <目录>` 指向交付包时，`review.js verify` 会额外查 R002（交付包比工程根目录旧）。
本层不给 `--deliver` 就报 F015 —— 12-04 的错图正是活在交付包里的。

## 跳阶段（F012）

下游产物（`design.json` / `pcb/*.epcb2`）已经存在，但上游门禁从未通过：

| 组合 | 判定 |
|---|---|
| 有 PCB，无 `req.json` | 跳 S1。需求从未采集 |
| 有 PCB，`req.js check` 从未 exit 0 | 跳 S1。必填从未齐 |
| 有 PCB，无 `selection.lock.json` | 跳 S2。没有尺寸基准 |
| 有 PCB，锁存在但 `frozen=false` | 跳 S2。尺寸从未冻结 |
| 有 PCB，锁 `check` 未过 | 跳 S2。阻断项从未清零 |

**这不是"做完了"，是跳过了。** 补齐上游再继续，否则后面的"通过"没有基准。

## 本层与上游的边界（不许越界）

| 主题 | 唯一判定者 | 本层做什么 |
|---|---|---|
| 需求必填字段 | `req.js` | 读 exit code |
| 选型阻断项（尺寸/板厚/回流面/限高） | `select.js` | 读 exit code + `frozen` |
| L0 冻结约束、布局候选、评分、提案 C 系列 | `placement.js` | 读 exit code + code 列表 |
| 机械干涉 M001–M016 | `mech.js` | 读 exit code + code 列表 |
| 电气验收 E001–E010 | `electrical.js` | 读 exit code + code 列表 |
| 美观硬错误 A001–A008 | `aesthetics.js` | 读 exit code + code 列表 |
| 跨交付物一致性 R001–R023 | `review.js` / `review-state.js` / `docs-sync.js` | 读 exit code + code 列表 |
| 原生执行、备份、读回 X001–X009 | `pcb-exec` | 只读 current/manifest 与证据状态 |
| 电气 DRC / 布线 / 铺铜（legacy） | 生成后端 / 客户端 | 只看产物存在性，并明确说明不能证明电气通过 |
| 能不能打样 | **用户** | 什么都不做 |
