# 焊盘几何证据契约（copper.json 的 pads）

**结论先说：** through-hole 与 SMD 只能由 `IPCB_PrimitivePad.getState_Hole()` 是否为 `null` 判定，
**不能看 layer**；焊盘 bbox 与位号要用 `PCB_Primitive.findPrimitives({types:['ComponentPad']})`，
**类型名不是 `'Pad'`**（实测 `types:['Pad']` 返回 `total:0`）。拿不到的字段写 `null` + `getError`，
不猜、不填默认值、不把 `null` 当 `0`。

## 权威接口（安装版 `lceda-pro 4.1.128.eafc08c8` 的 `doc api` 查询结果，2026-12-15）

```text
PCB_PrimitivePad.getAll() / get(id) → IPCB_PrimitivePad
  getState_PrimitiveId / getState_PrimitiveType / getState_Layer / getState_PadNumber
  getState_X / getState_Y / getState_Rotation / getState_Net
  getState_Pad()   → TPCB_PrimitivePadShape
      ['ELLIPSE'|'OVAL'|'NGON', w, h] | ['RECT', w, h, round] | ['POLYGON', polygonSource]
      RECT 的 round 是圆角比例：实际半径 = round × min(w,h) / 200
  getState_Hole()  → TPCB_PrimitivePadHole | null   // null = 没有钻孔 = SMD
      ['ROUND', diameter] | ['RECT', 边长] | ['SLOT', 槽宽, 槽长] | ['ROUND_RECT', 宽, 长, 圆角半径]
      remarks 明确：孔径与槽长单位 = mil，与 getState_X 等坐标接口一致
  getState_HoleOffsetX / getState_HoleOffsetY / getState_HoleRotation
  getState_Metallization() → boolean（是否金属化孔壁）
  getState_PadType()       → 0 NORMAL / 1 TEST / 2 MARK_POINT
  getState_SpecialPad() / getState_SolderMaskAndPasteMaskExpansion() / getState_PrimitiveLock()

PCB_Primitive.findPrimitives({ types:['ComponentPad'], limit:1..1000 })
  → { items:[{primitiveId,type:'ComponentPad',layerId,net,bbox{left,right,top,bottom},locked,
              componentId?,designator?}], hasMore, nextCursor?, total? }
PCB_Primitive.getPrimitivesBBox([id]) → { minX, minY, maxX, maxY }（mil；可作 bbox 回退/交叉校验）
```

## 真实采样（系统临时目录合成工程 `p38-pad-geometry`，只读）

工程内容：R1 = 0603 贴片电阻（2 个 SMD 焊盘），J1 = 自定义两脚封装（2 个 through-hole 焊盘，钻孔 30mil）。

```jsonc
// SMD 焊盘（R1.2）
{ "primitiveId": "7d9b2f925fd4b0d4e7", "layer": 1, "padNumber": "2", "net": "NET_B",
  "x": 179.7, "y": 175, "rotation": 0,
  "pad": ["RECT", 31.8, 34, 0], "hole": null,
  "holeOffsetX": 0, "holeOffsetY": 0, "holeRotation": 0,
  "metallization": true, "padType": 0, "specialPad": [], "primitiveLock": false }

// through-hole 焊盘（J1.1）
{ "primitiveId": "395b1cdf6640e99be1", "layer": 12, "padNumber": "1", "net": "NET_A",
  "x": 300, "y": 175, "rotation": 0,
  "pad": ["ELLIPSE", 60, 60], "hole": ["ROUND", 30],
  "holeOffsetX": 0, "holeOffsetY": 0, "holeRotation": 90,
  "metallization": true, "padType": 0, "specialPad": [], "primitiveLock": false }

// findPrimitives({types:['ComponentPad']}) → total 4，其中 J1.1 的摘要
{ "primitiveId": "395b1cdf6640e99be1", "type": "ComponentPad", "layerId": 12, "net": "NET_A",
  "bbox": { "left": 270, "right": 330, "top": 205, "bottom": 145 },
  "locked": false, "componentId": "395b1cdf6640e99b", "designator": "J1" }

// getPrimitivesBBox(['395b1cdf6640e99be1']) → { minX:270, minY:145, maxX:330, maxY:205 }（与摘要一致）
```

## 四个必须记住的坑（都是实测踩出来的）

1. **layer 不能判安装方式。** 实测 through-hole 焊盘 `layer=12`（`EPCB_LayerId.MULTI`）、SMD 是 `layer=1`，
   但 layer 表达的是层归属：双面板背面的 SMD 会是 `layer=2`。唯一权威判据是 `getState_Hole()` 是否为 `null`。
2. **findPrimitives 的焊盘类型名是 `ComponentPad`。** `types:['Pad']`、`types:['Pad'] + bbox` 实测都返回
   `total:0 / items:[]`（工程里明明有 4 个焊盘）；`types:['Line']` 同样返回 0。用错类型名会静默拿到空集，
   比报错更危险。
3. **孔径 0 / 负数 / 非数值不是"没孔"。** 这类值判为几何非法：`holeDiameter=null` + `getError`，
   `mount` 仍是 `through-hole`（有孔元组存在）。绝不把非法孔径当 0，也不当无孔。
4. **`getState_Hole()` 读取失败或字段缺失 → `mount='unknown'`，不得默认 SMD。**
   旧版 `copper.json`（P3.8a 之前导出的）没有 `hole` 字段，规范化后一律 `unknown` + `getError`，
   这样后续 through-hole 环距判定不会把旧证据误当贴片板放行。

## copper.json 里的 pads 记录（schema 仍是 `pcb-exec/copper/1`）

```jsonc
{
  // —— P3.8a 之前就有、名称与语义不变（向后兼容）——
  "id": "395b1cdf6640e99be1", "net": "NET_A", "layer": 12, "number": "1",
  "x": 300, "y": 175, "rotation": 0,

  // —— P3.8a 追加（全部来自上面的权威 getter；读不到就是 null + getError）——
  "padShape": ["ELLIPSE", 60, 60],     // getState_Pad 原样
  "shapeKind": "ELLIPSE",              // ELLIPSE|OVAL|NGON|RECT|POLYGON|null
  "shapeWidth": 60, "shapeHeight": 60, "shapeRound": null,
  "shapeSupported": true,              // POLYGON 等不做尺寸推导时为 false
  "hole": ["ROUND", 30],               // getState_Hole 原样（null = SMD）
  "mount": "through-hole",             // through-hole | smd | unknown
  "holeType": "ROUND",                 // ROUND|RECT|SLOT|ROUND_RECT|null
  "holeDiameter": 30,                  // ROUND/RECT=直径或边长，SLOT=槽宽，ROUND_RECT=宽
  "holeLength": null,                  // SLOT/ROUND_RECT 的第二维
  "holeCornerRadius": null,            // ROUND_RECT 的圆角半径
  "holeOffsetX": 0, "holeOffsetY": 0, "holeRotation": 90,
  "metallization": true,               // 是否金属化孔壁（plated）
  "padType": 0,                        // 0 NORMAL / 1 TEST / 2 MARK_POINT
  "specialPad": [], "locked": false,
  "bbox": { "left": 270, "right": 330, "top": 205, "bottom": 145,
            "source": "findPrimitives:ComponentPad" },   // 或 source: "getPrimitivesBBox"
  "designator": "J1", "componentId": "395b1cdf6640e99b",
  "getError": null                     // { getter: 原因 } —— 哪个 getter 失败/不支持
}
```

`copper.json` 顶层另有 `padGeometry` 汇总，便于门禁与人工快速核对：

```jsonc
"padGeometry": {
  "normalized": true, "padCount": 4, "summaryCount": 4,
  "summaryTruncated": false, "summaryError": null, "unmatchedSummaries": 0,
  "padsMissingBBox": 0, "padsThroughHole": 2, "padsSmd": 2,
  "padsMountUnknown": 0, "padsWithGetError": 0
}
```

## schema 兼容性判断（为什么仍是 `pcb-exec/copper/1`）

P3.8a 对 `pads` **只追加可选字段**，原有 `id/net/layer/number/x/y/rotation` 的名称与语义一字未改，
`counts` 的计算方式也没变。现有消费者（`electrical.js` 的 E005/E006/E008、`aesthetics.js` 的 A005/A006、
`mech.js`）读取的都是原有字段，因此**保持 `pcb-exec/copper/1`**，不 bump 到 `/2`。

两条配套的兼容性保证（都有回归用例）：

- **旧 `copper.json` 不会假绿**：旧证据没有 `hole` 字段，规范化后 `mount='unknown'` 且带 `getError`；
  将来 E010（through-hole 环距）必须把 `unknown` 当"未获取"阻断，不得当成 SMD 跳过。
- **旧证据仍按原语义判定**：`aesthetics.js` 的 A005 对只有 `x/y` 的旧 pads 照常算板边间距，
  `electrical.js` 的 E005/E006 结论不变。

若将来某个字段从"可选追加"变成"必需"，或语义改变（例如 `bbox` 从 mil 改成 mm），
必须 bump 到 `pcb-exec/copper/2` 并同步所有消费者。

## 能力协商

焊盘几何不引入新的必需能力：`getAll` / `get` 已在 `REQUIRED.copper` 内。
`findPrimitives` 属于 `REQUIRED.boardOutline`，**没有**加进 `copper` 组 —— 客户端没有它时
`bbox`/`designator` 写 `null` 并在 `padGeometry.summaryError` 里如实记录 `UNSUPPORTED`，
铜对象导出本身照常工作（只请求 `copper` 的旧客户端不会被新能力误拦）。
摘要分页上限 50 页 ×1000；撞上限或游标不前进会标 `padGeometry.summaryTruncated=true`。

## 尚未启用的下游

E010（through-hole pad annular）在 P3.8a **没有实现**。本阶段只把前置证据备齐：
`holeDiameter` + `shapeWidth/shapeHeight`（或 `bbox`）+ `metallization` + `mount`。
`electrical.js` 的 E006 边界不变 —— 仍然只覆盖 via 环距，不覆盖 through-hole pad annular。
