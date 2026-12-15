# 美观规则（A001–A008）

美观门禁区分硬错误与风格建议：文本重叠、裁切、丝印压焊盘、越界和实测板边不足是 `error`；网格/朝向偏差是 `warn`。不用加权美观分掩盖硬错误。

| 代码 | 级别 | 判据 | 证据 |
|---|---|---|---|
| A001 | error | 原理图功能分区存在且每个器件归属唯一分区 | `design.json#schematic.zones` |
| A002 | warn | 符号朝向与信号流一致；例外必须在 `constraints.aesthetics.orientationExceptions` 登记 | `design.json#schematic.parts` |
| A003 | error | 文本 bbox 不重叠、不超出图页；缺 bbox 时不得猜测 | `exec/sch-texts.json` |
| A004 | warn | PCB 器件对齐到网格且旋转角为正交角 | `exec/copper.json` / `exec/pcb-dump.json` |
| A005 | error | 铜对象实测板边间距 >= `edgeClearanceMil`（默认 20mil）；板框证据必须自证可用 | `exec/board-outline.json`（优先）、`exec/pcb-dump.json#outline`、`exec/copper.json#boardOutline` |
| A006 | error | 丝印归属有效位号，不压焊盘、不越界、不重叠；焊盘外形必须可解析，不可解析即「无法判定」并阻断 | `exec/silkscreen.json`、`exec/copper.json`（`pads[].bbox` 优先）、`exec/board-outline.json` |
| A007 | error | 丝印字高/线宽达到配置阈值，且镜像与层匹配；`heightMil`/`lineWidthMil` 为 null 或带 `getError` 时按「未获取」阻断，不得当达标 | `exec/silkscreen.json`（`heightMil`=`getState_FontSize`、`lineWidthMil`=`getState_LineWidth`） |
| A008 | error | 接口件具备位号、引脚编号/极性/1 脚标识。**客户端没有 pin1/极性的权威字段**（证据里 `pin1`/`polarity` 恒为 null），故继续消费 `design.json` 的连接器清单 + 丝印文本匹配，finding 里注明「丝印侧 pin1 证据未获取」 | `design.json`、`exec/silkscreen.json` |

## 板框证据优先级（A005 / A006 共用）

1. **`exec/board-outline.json`** —— 由 `pcb-exec` 的 `pcb.exportEvidence --groups boardOutline`
   从客户端板框层（`EPCB_LayerId.BOARD_OUTLINE = 11`）真实读回。文件一旦存在就必须自证可用：
   `available === true`、`units === "mil"`、`source` 非空、`outline` 是四个有限数构成的非退化矩形。
   **损坏、字段缺失、available=false 一律判 A005 阻断，不许悄悄退到旧来源。**
2. `exec/pcb-dump.json#outline` —— 旧路径回退（`pcb.dump` / 同时请求 copper+boardOutline 的导出会写入）。
3. `exec/copper.json#boardOutline` —— 最后一级回退。

三级都拿不到就按“未获取”阻断。**不得用 `design.json` 的 `board.width/height` 猜原点或坐标** ——
设计尺寸不是实测几何，原点也不一定是 (0,0)。

A005 的 finding 带 `outlineSource` 字段，标明这次判定用的是哪一级证据。
真实采样、坐标系陷阱与 schema 见 `pcb-exec/references/board-outline-evidence.md`。

## 丝印证据（A006 / A007 / A008 共用）

`exec/silkscreen.json`（schema `pcb-exec/silkscreen/1`）由 `pcb-exec` 的
`pcb.exportEvidence --groups silkscreen` 从客户端只读导出。关键事实（真机实测）：
位号丝印是 **Attribute 图元**（`key='Designator'`、`valueVisible=true`），不是 String；
每只器件还有 `Footprint`/`Device` 两条 `valueVisible=false` 的属性，坐标与 bbox 全 0，
已在导出层剔除（否则会在原点制造假重叠）。字段契约、采样原文与坑见
`pcb-exec/references/silkscreen-evidence.md`。

消费规则：

1. 文件存在就**必须自证可用**：`available===true`、`units==='mil'`、`items` 是数组、
   schema 是 `pcb-exec/silkscreen/1`。损坏 / `available=false` / 字段非法 / 未知 schema
   → A006+A007+A008 全部按"缺证据"阻断，**不退回旧结构、不猜**。
2. 文件不存在 → 同样是 A006+A007+A008 阻断（语义与升级前一致）。
3. 没有 `schema` 字段的旧 `silkscreen.json` 仍按旧结构消费（向后兼容，行为不变）。
4. 丝印项 bbox 退化（`x2<=x1` 或 `y2<=y1`，典型是 0,0,0,0）视为"缺可用 bbox"，
   不参与越界/重叠判定，逐项报 A006。
5. A006 压焊盘判定的焊盘外形三级来源：`copper.pads[].bbox`（findPrimitives 摘要，权威）
   → `shapeWidth/shapeHeight + x/y/rotation` 自行算旋转后 AABB（0/90/180/270 精确，
   任意角度是外接上界，偏保守）→ 旧字段 `width/height`（必须真实数值）。
   三者都拿不到 → 对该焊盘报"外形不可用，无法判定"并阻断。**不再用 `p.width || 20` 假默认值** ——
   假默认会让压焊盘漏判。finding 带 `padRectSource` 标明用了哪一级来源。
6. A006 越界判定继续用板框三级优先级链（见上节），本阶段未改 A005 的中心点判据。

## 配置

```json
{
  "aesthetics": {
    "gridMil": 25,
    "edgeClearanceMil": 20,
    "silkMinHeightMil": 32,
    "silkMinLineWidthMil": 5,
    "orientationExceptions": ["J1"]
  }
}
```

## 用法

```bash
node aesthetics.js check --project <工程> [--evidence <runDir>] [--design design.json] [--constraints constraints.json] [--json]
```
