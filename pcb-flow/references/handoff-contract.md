# 交接契约

本层不判定领域正确性，只判定**交接物在不在、是不是比上游旧、有没有跳阶段**。
下面是每个阶段的产出者、消费者，以及缺失时的具体后果。

## S1 需求采集

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-requirements` 的 `req.js template` + 用户填写 |
| 消费者 | S2 选型（`select.js init --req`）、`easyeda-eprj3` 的 `intake.js resolve` |
| 交接物 | `req.json` |
| 出口判据 | `req.js check --req req.json` exit 0 |

**缺了会怎样：** 非电气需求（怎么用、装不装壳、谁焊、回流几面、板框上限、每个接口的插拔方向与外伸）
从未被采集。12-04 返工 8 轮的根因。选型没有约束，布局没有基准。

**本层不判：** 必填到底缺哪几项 —— 那是 `req.js` 的 `missing` 清单，本层只读 exit code。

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

## S3 原理图与布局

| 项 | 内容 |
|---|---|
| 产出者 | `easyeda-eprj3` |
| 消费者 | S4 机械门禁（读 `pcb/*.epcb2`）、S5 评审（读 `design.json`） |
| 交接物 | `design.json` + `pcb/*.epcb2` |
| 出口判据 | 两个文件都存在 |

**本层只看存在性。** 电气 DRC、铜间距、线宽、未布线、布线质量全部由 `easyeda-eprj3` 自己的门禁判。
本层越界判了就会和它给出两套结论。

**本层额外查的时序：** `design.json` 是否比 PCB 新（F008）、选型锁是否比 PCB 新（F009）。

## S4 机械门禁

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-layout-rules` 的 `mech.js check` |
| 消费者 | S5 评审（R015 要求 `mechFindings` 清零） |
| 交接物 | findings（0 条 error） |
| 出口判据 | `mech.js check --pcb <pcb> --lock <lock>` exit 0 |

**入口条件：** PCB 几何存在 **且** 选型锁已冻结。不满足时本层**不跑**机械门禁 ——
没有尺寸基准的机械检查是空转，跑出来的"通过"比不跑更危险。

**修法分两类：** 改布局回 `easyeda-eprj3`；改约束（板框上限/限高/回流面）回 `pcb-requirements`
并经用户确认。**不许为了过门禁放宽约束。**

## S5 交付评审

| 项 | 内容 |
|---|---|
| 产出者 | `pcb-design-review` 的 `review.js verify` / `report` / `collect` |
| 消费者 | 无继承上下文的独立评审者（读 `pkg.json`）、用户 |
| 交接物 | `review.md`（报告）+ `pkg.json`（自包含事实包） |
| 出口判据 | `review.js verify` exit 0 |

**入口条件：** S4 通过。带错评审等于给错误背书。

**本层不判：** 16 条 R 规则任何一条。那是 `review.js` 的事，本层只读 exit code 和 `findings` 的 code 列表。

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
| 机械干涉 M001–M012 | `mech.js` | 读 exit code + code 列表 |
| 跨交付物一致性 R001–R016 | `review.js` | 读 exit code + code 列表 |
| 电气 DRC / 布线 / 铺铜 | `easyeda-eprj3` / 客户端 | 只看产物存在性 |
| 能不能打样 | **用户** | 什么都不做 |
