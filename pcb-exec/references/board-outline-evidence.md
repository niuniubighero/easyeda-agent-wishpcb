# 板框几何证据契约（exec/board-outline.json）

**结论先说：** 板框能从客户端原生读回，但**不是**通过名字看起来最像的那个 API。
真正可用的组合是 `PCB_Primitive.findPrimitives({layers:[11]})` 定位图元 +
`PCB_PrimitivePolyline.get(id).getState_Polygon().getSource()` 取几何。
拿不到就判不可用，绝不拿 `design.json` 的宽高或图元 bbox 冒充板框。

## 权威接口（安装版 `lceda-pro 4.1.128.eafc08c8` 的 `doc api` 查询结果，2026-12-15）

```text
doc api --search outline        → ESYS_ImportProjectBoardOutlineSource、PCB_Document.zoomToBoardOutline
doc api --search board          → DMT_Board（createBoard/getBoardInfo/...）、PCB_Primitive.getPrimitiveBoardLine 等
doc api --search "board outline"→ total 0（没有叫这个名字的接口）

EPCB_LayerId.BOARD_OUTLINE = 11        // 板框层
PCB_Primitive.findPrimitives(options)  // beta, isAsync, ADD since v4.1.93
  remarks: 纯只读；不写入选区、不触发界面事件、不受界面过滤器影响
  options: { bbox?, layers?: number[], types?, net?, locked?, cursor?, limit? }
           至少给一个过滤条件，否则 INVALID_PARAM；limit 取 1..1000（默认 200）
  returns: { items: IPCB_PrimitiveSummary[], nextCursor?: string, hasMore: boolean, total?: number }

IPCB_PrimitiveSummary: primitiveId, type, layerId, net, bbox{left,right,top,bottom}, locked,
                       componentId?, designator?      // bbox 单位 mil
PCB_PrimitivePolyline.get(id) → IPCB_PrimitivePolyline
  getState_PrimitiveType() / getState_Layer() / getState_LineWidth() / getState_Polygon()
IPCB_Polygon.getSource() → TPCB_PolygonSourceArray
  模式：L 直线 / ARC / CARC 圆弧 / C 三阶贝塞尔 / R 矩形 / CIRCLE 圆
  R = `R x y width height rot round`（x,y 为左上点）；CIRCLE = `CIRCLE cx cy radius`
```

## 真实采样（系统临时目录合成工程 `p37-f023-routed`，500×350mil 矩形板，只读）

```jsonc
// findPrimitives({layers:[11], limit:1000})
{ "items": [ { "primitiveId": "06bf6d5071462681", "type": "Region", "layerId": 11,
               "net": "", "bbox": { "left": -5, "right": 505, "top": 355, "bottom": -5 },
               "locked": false } ],
  "hasMore": false, "total": 1 }

// pcb_PrimitivePolyline.get("06bf6d5071462681")
getState_PrimitiveType()  // "Polyline"
getState_Layer()          // 11
getState_LineWidth()      // 10
getState_Net()            // null
getState_PrimitiveLock()  // false
getState_Polygon().getSource()  // ["R", 0, 350, 500, 350, 0, 0]

// pcb_Primitive.getPrimitivesBBox([id])
{ "minX": -5, "minY": -5, "maxX": 505, "maxY": 355 }

// 同一工程里的参照物（Cartesian Y-up，mil）
pad  R1.2 → x 179.7, y 150      line LINK → (179.66,150)-(320.34,150)
```

推导：`R x=0 y=350 w=500 h=350 rot=0 round=0` → 板框矩形 **x 0..500、y 0..350**；
原生 bbox 比它各大 5mil，正好是 `lineWidth/2`，两者交叉校验一致。

## 四个必须记住的坑（都是实测踩出来的）

1. **摘要 type 报 `Region`，但 Region 的 API 取不到板框。**
   `pcb_PrimitiveRegion.get(id)` 返回**空数组** `[]`，`getAll()` 也是 `[]`；
   对板框图元调 `getState_Layer()` 直接 `TypeError: reg.getState_Layer is not a function`。
   能取到几何的是 **Polyline** 的 getter（`getState_PrimitiveType()` 自证为 `"Polyline"`）。
2. **`IPCB_Polygon.discretize()` 在本版本返回 `Not implemented`，`getCenter()` 抛 TypeError。**
   所以拿不到离散点，只能读 `polygonSource` 原样，不要指望客户端帮你把圆弧打散。
3. **坐标系声明与实测不一致的风险。** `TPCB_PolygonSourceArray` 文档声明用 SVG 坐标系（Y 向下），
   而图元位置与 bbox 用 Cartesian（Y 向上）。本模块只在「单个 R 模式 + rot=0 + round=0」时推导矩形，
   并**强制**与「bbox 内缩 lineWidth/2」交叉校验；对不上就判不可用并写明矛盾，绝不猜。
4. **`findPrimitives` 至少要一个过滤条件**，`findPrimitives({limit:1000})` 会报
   `INVALID_PARAM: 至少需要一个过滤条件：bbox/layers/types/net/locked`。

## `exec/board-outline.json`（schema `pcb-exec/board-outline/1`）

```jsonc
{
  "schema": "pcb-exec/board-outline/1",
  "source": "PCB_Primitive.findPrimitives + PCB_PrimitivePolyline.getState_Polygon",
  "units": "mil",
  "coordinateSystem": "cartesian-y-up",
  "layerId": 11,
  "available": true,
  "notAvailable": null,                 // 不可用时为 "boardOutline"
  "outline": { "x1": 0, "y1": 0, "x2": 500, "y2": 350 },   // 不可用时 null
  "outlineDerivation": "R-mode-rect-crosschecked-with-bbox-inset-half-lineWidth",
  "bbox": { "left": -5, "right": 505, "top": 355, "bottom": -5 },  // 原生 bbox，含线宽
  "lineWidth": 10,
  "primitives": [ { "primitiveId": "...", "summaryType": "Region", "primitiveType": "Polyline",
                    "layerId": 11, "net": "", "locked": false, "lineWidth": 10,
                    "bbox": { ... }, "polygonSource": ["R",0,350,500,350,0,0], "getError": null } ],
  "reason": null,                       // 不可用时说明原因
  "exportedAt": "2026-12-15T10:41:17.343Z"
}
```

判不可用（`available:false` + `reason`）的情形：客户端没返回结果、`findPrimitives` 报错、
**分页被截断（`truncated:true`）**、**图元列表含非法元素（null/undefined/非对象）**、
板框层没有图元、板框层有多个图元（组合板框尚未支持）、getter 失败、没有 `polygonSource`、
多边形模式不是单个 R（rot=0/round=0）、bbox 缺失、推导矩形与 bbox 内缩结果不一致。
**原始几何（bbox / polygonSource / lineWidth）在不可用时也照样保留**，便于人工复核；
非法元素被安全记录成字段全 null，绝不因为读属性而崩溃，也绝不当作可用几何。

### 分页与截断（P3.7a 收紧）

客户端源码按 `nextCursor` 续取，页数上限 20（每页 limit=1000）。以下三种情况**必须**标
`truncated:true`，绝不静默当作读完：达到页数上限而最后一页仍 `hasMore=true`、
`hasMore=true` 却没有 `nextCursor`、游标不前进（与上一次相同）。
返回体同时带 `pagesRead` 与 `pageLimit`，`normalize` 见到 `truncated:true` 直接判
`available:false`，reason 里写明 `TRUNCATED` 与页数。

## 导出方式与能力协商

```bash
node pcb-exec/scripts/exec.js run --plan <plan> --project <工程> --session <cli-session>
# plan.operations: [{ "opId": "outline", "op": "pcb.exportEvidence", "args": { "groups": ["boardOutline"] } }]
```

- `boardOutline` 是 `pcb.exportEvidence` 的一个 **readback group**，沿用 group-aware capability：
  `REQUIRED.boardOutline = [PCB_Primitive.findPrimitives, PCB_PrimitivePolyline.get]`。
  只请求 `copper` 的导出**不会**因为缺板框 API 被误拦（已有回归用例）。
- 同时请求 `copper` + `boardOutline` 时，`exec/pcb-dump.json` 会带上 `outline` 字段。
- 本操作是只读，不需要 `--allow-write`，也不产生备份。

## fallback 政策

如果将来某个客户端版本拿不到原生板框，允许解析工程内 `.epcb2` 的板框记录
（实测该记录是 `{"type":"POLY",...}` 且 `polyType:"BOARD_OUTLINE"`、`layerId:11`、
`path:["R",0,350,500,350,0,0]`、`width:10`），但**必须**把 `source` 标成 `eprj3-geometry`，
不得伪装成客户端原生读回。本阶段未实现该 fallback，只记录可行性。

## 下游消费

`pcb-layout-rules` 的 `aesthetics.js`：A005（板边间距）与 A006（丝印越界）按
`exec/board-outline.json` → `exec/pcb-dump.json#outline` → `exec/copper.json#boardOutline`
的优先级取板框；`board-outline.json` 一旦存在就必须自证可用（available/units/source/outline），
损坏或缺字段直接阻断，不许悄悄退到旧来源，更不许用 `design.json` 尺寸猜原点。
