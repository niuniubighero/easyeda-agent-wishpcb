# 美观规则（A001–A008）

美观门禁区分硬错误与风格建议：文本重叠、裁切、丝印压焊盘、越界和实测板边不足是 `error`；网格/朝向偏差是 `warn`。不用加权美观分掩盖硬错误。

| 代码 | 级别 | 判据 | 证据 |
|---|---|---|---|
| A001 | error | 原理图功能分区存在且每个器件归属唯一分区 | `design.json#schematic.zones` |
| A002 | warn | 符号朝向与信号流一致；例外必须在 `constraints.aesthetics.orientationExceptions` 登记 | `design.json#schematic.parts` |
| A003 | error | 文本 bbox 不重叠、不超出图页；缺 bbox 时不得猜测 | `exec/sch-texts.json` |
| A004 | warn | PCB 器件对齐到网格且旋转角为正交角 | `exec/copper.json` / `exec/pcb-dump.json` |
| A005 | error | 铜对象实测板边间距 >= `edgeClearanceMil`（默认 20mil）；板框证据必须自证可用 | `exec/board-outline.json`（优先）、`exec/pcb-dump.json#outline`、`exec/copper.json#boardOutline` |
| A006 | error | 丝印归属有效位号，不压焊盘、不越界、不重叠 | `exec/silkscreen.json`、`exec/copper.json` |
| A007 | error | 丝印字高/线宽达到配置阈值，且镜像与层匹配 | `exec/silkscreen.json` |
| A008 | error | 接口件具备位号、引脚编号/极性/1 脚标识 | `design.json`、`exec/silkscreen.json` |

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
