# 美观规则（A001–A008）

美观门禁区分硬错误与风格建议：文本重叠、裁切、丝印压焊盘、越界和实测板边不足是 `error`；网格/朝向偏差是 `warn`。不用加权美观分掩盖硬错误。

| 代码 | 级别 | 判据 | 证据 |
|---|---|---|---|
| A001 | error | 原理图功能分区存在且每个器件归属唯一分区 | `design.json#schematic.zones` |
| A002 | warn | 符号朝向与信号流一致；例外必须在 `constraints.aesthetics.orientationExceptions` 登记 | `design.json#schematic.parts` |
| A003 | error | 文本 bbox 不重叠、不超出图页；bbox 必须来自客户端权威值，缺 bbox / 图页边界 / 页面覆盖不全时一律「无法判定」并阻断，不得猜测 | `exec/sch-texts.json`（schema `pcb-exec/sch-texts/1`） |
| A004 | warn | PCB 器件对齐到网格且旋转角为正交角 | `exec/copper.json` / `exec/pcb-dump.json` |
| A005 | error | 铜对象**真实外形边界**到板框四边的最小距离 >= `edgeClearanceMil`（默认 20mil）；外形或板框不可解析即「无法判定」并阻断；板框证据必须自证可用 | `exec/board-outline.json`（优先）、`exec/pcb-dump.json#outline`、`exec/copper.json#boardOutline`、`exec/copper.json`（pads/vias/lines 几何） |
| A006 | error | 丝印归属有效位号，不压焊盘、不越界、不重叠；焊盘外形必须可解析，不可解析即「无法判定」并阻断；**丝印有条目却缺铜证据（`copper.json` 缺失或 `pads` 不是数组）同样阻断**，不得静默跳过压焊盘判定 | `exec/silkscreen.json`、`exec/copper.json`（`pads[].bbox` 优先）、`exec/board-outline.json` |
| A007 | error | 丝印字高/线宽达到配置阈值，且镜像与层匹配；`heightMil`/`lineWidthMil` 为 null 或带 `getError` 时按「未获取」阻断，不得当达标；`layer` 既不是 `top` 也不是 `bottom`（层号未获取）时按「无法判定镜像匹配」阻断，**不得默认当顶层放行** | `exec/silkscreen.json`（`heightMil`=`getState_FontSize`、`lineWidthMil`=`getState_LineWidth`） |
| A008 | error | 接口件具备位号、引脚编号/极性/1 脚标识。**客户端没有 pin1/极性的权威字段**（证据里 `pin1`/`polarity` 恒为 null），故继续消费 `design.json` 的连接器清单 + 丝印文本匹配，finding 里注明「丝印侧 pin1 证据未获取」 | `design.json`、`exec/silkscreen.json` |

## A003 原理图文本证据（P3.10 起消费真实客户端证据）

`exec/sch-texts.json`（schema `pcb-exec/sch-texts/1`）由 `pcb-exec` 的
`sch.exportEvidence --groups schTexts` 从客户端只读导出。关键事实（真机实测）：
原理图自由文本只能走 **canvas 系 `SCH_PrimitiveText.getAll()`**（`SCH_SourcePrimitiveText`
只有 add/remove，读不到）；文本图元**自己没有任何尺寸 getter**，逐条 bbox 只能靠
`SCH_Primitive.getPrimitivesBBox([单个 id])`（多 id 是并集）；**单位是 0.01inch（1 单位 = 10mil），
不是 PCB 的 mil**；页面边界的权威来源是 `componentType='sheet'` 图框图元的真实 bbox
（实测 A4 = 0,0–1170,825，与 `titleBlockData.Width/Height` 一致）。
字段契约、采样原文与六个坑见 `pcb-exec/references/sch-texts-evidence.md`。

消费规则：

1. 文件存在就**必须自证可用**：`available===true`、`units==='0.01inch'`、`items` 是数组、
   schema 是 `pcb-exec/sch-texts/1`。损坏 / `available=false` / 单位不对 / 未知 schema
   → A003 阻断，**不退回旧结构、不猜**。
2. 文件不存在 → 保持原「缺原理图文本包围盒证据」阻断语义。
3. 没有 `schema` 字段的旧 `sch-texts.json` 仍按旧结构消费（`page` + `items[].bbox`，行为不变）。
4. **重叠**用真实 bbox 两两判定，按最大 bbox 边长建**空间网格**（同 `electrical.js` 的 E005 做法）
   避免 O(n²)；结果去重并排序，与朴素两两判定等价（有逐对比对用例）。
   finding 带 `pair` / `a` / `b` / `overlap`（真实相交矩形）。
5. **裁切**用 `page.rect`（图框真实 bbox）。`page.rect` 为 null → 报「图页边界未获取，
   无法判定文本是否被裁切」并阻断，**不静默跳过**；finding 带 `pageReason` / `overflow`（四边超出量）
   / `pageRectSource`。`titleBlockData` 只有宽高没有原点，**不得用 (0,0,W,H) 拼矩形**。
6. 单项 bbox 缺失 / 退化 / 带 `getError.bbox`（含客户端返回 `undefined`）→ 对该项报
   「包围盒未获取，无法判定重叠与裁切」并阻断，**不按字数×字号估算文本宽高**。
7. **覆盖完整性**：`SCH_PrimitiveText.getAll()` 没有页参数，一次导出只覆盖被激活的那一页。
   `pageCount > coveredPageCount` → 报「只覆盖 1/N 页，其余图页无法判定」并阻断；
   页数拿不到时如实写 null，不猜 1。多页需按页分别导出（`args.pageUuid` 指定页）。
8. 客户端没有「被裁切」/层级/可见性的权威字段（证据里 `clipped` 恒 null），A003 不伪造这些证据。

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

## A005 外形边界判据（P3.9b 起，取代中心点判据）

旧判据用铜对象的**中心点**算板边距，会漏掉"中心达标但外形越界/贴边"的大焊盘、粗铜线和大过孔。
现在一律按**真实外形边界**判：外形矩形四边到板框四边的最小距离 < `edgeClearanceMil` 即阻断
（负值表示已经出板）。

| 对象 | 外形来源 | 无法判定时 |
|---|---|---|
| pad | ① `copper.pads[].bbox`（findPrimitives 摘要，权威）② `shapeWidth`/`shapeHeight` + `x`/`y`/`rotation` 算旋转后 AABB ③ 旧字段 `width`/`height`（必须真实数值） | 三级全拿不到 → 该焊盘报「外形不可用，无法判定」并阻断，**不退回中心点** |
| via | `diameter/2` 外扩：`x±d/2`、`y±d/2` | `diameter` 缺失 / 非正数 / 非数值 → 阻断，**不得把 null 当 0** |
| line | `width/2` 外扩两端点包围盒（AABB） | `width` 缺失或非正数、端点坐标缺失 → 阻断，不得按中心线判 |
| arc | **不判** | `copper.arcs` 只有 `id`/`net`/`layer`，圆弧几何证据未获取；在 `notes` 里如实记录 `status:'not-covered'` 与条数，**不假装覆盖** |

旋转焊盘的 AABB：0/90/180/270 时是精确值，任意角度是外接上界（偏保守，可能多报）。
finding 附带 `kind`、`id`、`net`、`designator`、`clearanceMil`、`rectSource`、`rect`、`outlineSource`，
便于定位是哪一个对象、用了哪一级外形来源、差多少。

**旧证据的保守语义（有意为之）**：P3.8a 之前导出的 `copper.json` 里 pads 只有
`id/net/layer/number/x/y/rotation`，没有 `bbox`/`shapeWidth`/`width`；vias 缺 `diameter`、
lines 缺 `width` 也一样。这类证据在新判据下**一律阻断**，要求重新导出，而不是用中心点凑一个
"看着达标"的结论。宁可要求重跑，也不给假绿。

**真机只读采样（2026-12-16，lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程
`p39b-a005-geometry`，500×350mil 板框、两只 0603、LINK/RETURN 全布线）**：
`pcb.exportEvidence --groups copper,boardOutline,silkscreen` 一次读回，
`copper.lines[].width = 10`、`copper.vias[].diameter = 26` / `holeDiameter = 12`
**在真实证据里都有值**（不是 null），所以新判据在正常导出的证据上不会误阻断；
`copper.arcs` 为 0 条（本工程无圆弧）。同一份证据跑 `aesthetics.js`：A005 无 finding
（全部铜件离板边 ≥ 100mil），A006 如实报出两条真实压焊盘
（R1/R2 位号丝印 bbox 与 `fef7e016f5c70804e8` / `d49db24970b044bbe8` 相交，
`padRectSource = findPrimitives:ComponentPad`），A007 通过（`heightMil=45`、
`lineWidthMil=6`、`layer=top`、`mirrored=false`），丝印摘要
`itemsWithLayerUnknown=0` / `itemsMissingLayer=0`。会话已 close + abort，
`session list` 为空，临时目录已删除。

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
6. A006 越界判定继续用板框三级优先级链（见上节），A005 从 P3.9b 起按外形边界判，
   与 A006 的焊盘外形三级来源是同一套 `padOutlineRect` 实现。
7. 丝印有项但缺铜证据（`exec/copper.json` 不存在，或 `pads` 不是数组）→ A006 报
   「缺铜证据，无法判定丝印是否压焊盘」并阻断。**不得因为读不到焊盘就当作没压。**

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
