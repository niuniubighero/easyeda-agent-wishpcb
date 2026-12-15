# dump 输入格式契约（legacy 与 pcb-exec native）

`placement.js` 的 `--dump` 有两种合法输入。`lib/model.js` 的 `loadModel` 先判 schema：
认得出 `pcb-exec/*` 就走 native 适配，否则按 legacy 解析。**两条路都不许静默降级** ——
历史上 native 证据被当 legacy 解析时得到 `comps=2, pads=0`，score 全 0 却显示"通过"，
这是最危险的假绿，现在一律硬失败。

## 1. legacy dump

来源：`easyeda-eprj3` 的 dump 脚本 / 早期客户端导出（实测自 air-quality-monitor）。

```jsonc
{
  "units": "mil",
  "components": [
    { "ref": "R1", "layer": 1, "x": 150, "y": 175, "rot": 0,
      "footprint": { "name": "R0603" }, "pads": ["<padId>", "..."] }
  ],
  "pads": {
    "<padId>": { "id": "...", "net": "NET_A", "layer": 1, "number": "1",
                 "x": 120.3, "y": 175, "rot": 0,
                 "pad": ["RECT", 31.8, 34, 0], "hole": null }
  }
}
```

要点：`pads` 是**以 ID 为键的对象表**；`hole` 是**数值**（钻孔直径，mil）或 null；
通孔判定就是 `hole` 非空。P3.8b 起，如果 `pads` 是**数组**却没有可识别的 `schema`，
`loadModel` 直接抛错并说明原因，不再当 legacy 表去查。

## 2. native dump（`pcb-exec` 的 `exec/pcb-dump.json`）

来源：`pcb-exec` 的 `pcb.dump` 或 `pcb.exportEvidence --groups copper[,boardOutline]`，
schema `pcb-exec/pcb-dump/1`（`pcb-exec/copper/1` 字段布局一致，同样接受）。
`pcb-flow` 在 native-v2 下会把 `.wishpcb/runs/<run>/exec/pcb-dump.json` 提升为 S3.5 的 `--dump`。

```jsonc
{
  "schema": "pcb-exec/pcb-dump/1",
  "units": "mil",
  "pcb": { "uuid": "5c69d7581b633d31", "name": "PCB1" },
  "outline": { "x1": 0, "y1": 0, "x2": 500, "y2": 350 },   // 仅当同时导出 boardOutline
  "counts": { "lines": 0, "arcs": 0, "vias": 0, "pads": 4, "components": 2, "pours": 0, "poured": 0 },
  "components": [
    { "id": "c5d4b546d84ad7ae", "designator": "R1", "layer": 1, "x": 150, "y": 175, "rotation": 0,
      "footprintName": "R0603", "footprintUuid": "6fc3a9e2015d7e9d",
      "ref": "R1", "rot": 0,
      "padIds": ["c5d4b546d84ad7aee7", "c5d4b546d84ad7aee8"] },
    { "id": "e035846db67c0959", "designator": "J1", "layer": 1, "x": 300, "y": 175, "rotation": 0,
      "footprintName": "TH2", "footprintUuid": "729083bfff0d6a4c",
      "ref": "J1", "rot": 0,
      "padIds": ["e035846db67c0959e1", "e035846db67c0959e2"] }
  ],
  "pads": [
    { "id": "e035846db67c0959e1", "net": "NET_A", "layer": 12, "number": "1",
      "x": 300, "y": 175, "rotation": 0,
      "padShape": ["ELLIPSE", 60, 60], "shapeKind": "ELLIPSE",
      "shapeWidth": 60, "shapeHeight": 60, "shapeRound": null, "shapeSupported": true,
      "hole": ["ROUND", 30], "mount": "through-hole", "holeType": "ROUND", "holeDiameter": 30,
      "holeOffsetX": 0, "holeOffsetY": 0, "holeRotation": 90,
      "metallization": true, "padType": 0, "specialPad": [], "locked": false,
      "bbox": { "left": 270, "right": 330, "top": 205, "bottom": 145,
                "source": "findPrimitives:ComponentPad" },
      "designator": "J1", "componentId": "e035846db67c0959", "getError": null }
  ],
  "padGeometry": { "normalized": true, "padCount": 4, "summaryCount": 4, "padsThroughHole": 2,
                   "padsSmd": 2, "padsMountUnknown": 0, "padsWithGetError": 0,
                   "componentCount": 2, "componentsWithoutPads": 0, "padsWithoutComponent": 0 }
}
```

以上数值抄自 2026-12-15/16 的真机只读采样（`lceda-pro 4.1.128.eafc08c8`，系统临时目录合成工程
`p38b-native-dump`：R1 = 系统库 0603 贴片，J1 = 内联两脚封装、钻孔 ROUND 30mil）。

### 字段映射（native → 本层内部模型）

| 内部字段 | native 来源 | 说明 |
|---|---|---|
| `comp.ref` | `components[].ref`，缺失回退 `designator` | 两者都没有 → 硬失败 |
| `comp.rot` | `components[].rot`，缺失回退 `rotation` | 非有限数 → 硬失败 |
| `comp.side` | `sideOfLayer(components[].layer)` | layer 2 → bottom，其余 top |
| `comp.footprint` | `footprint.name` 或 `footprintName` | 缺失记 null（不阻断） |
| `comp.pads` | `components[].padIds` 优先，否则按 `pads[].componentId` 反查 | 两条都空 → 硬失败 |
| `pad.w` / `pad.h` | `shapeWidth` / `shapeHeight` ×单位系数 | 缺失或非正数 → 硬失败 |
| `pad.hole` | `mount='through-hole'` 时取 `holeDiameter`；`smd` 时为 null | 通孔缺有效孔径 → 硬失败 |
| `pad.sides` | `mount='through-hole'` → `[top, bottom]`；否则按 pad 的 layer | **只看 mount，不看 layer** |
| `pad.shape` | `padShape`，回退 `pad` | 都不是数组 → 硬失败 |
| `pad.bbox` | `pads[].bbox`（含 `source`） | 缺失不阻断布局建模 |

单位：`units:'mm'` → 系数 1；否则按 mil（`0.0254`）。`units` 缺失时按 mil 处理并在模型上标
`unitsAssumed:true`（P3.8b 之前的 native dump 没有该字段）。

### 归属为什么不能用 getState_Pads()

真机实测（同一工程、同一会话）三条路径对比：

```text
IPCB_PrimitiveComponent.getState_Pads()          → [{primitiveId:"e7"}, {primitiveId:"e8"}]      ← 截断短 ID，对不回焊盘
PCB_PrimitiveComponent.getAllPinsByPrimitiveId() → ["c5d4b546d84ad7aee7","c5d4b546d84ad7aee8"]   ← 完整 ID
PCB_Primitive.findPrimitives({types:['ComponentPad']})
                                                 → 每个焊盘带 componentId:"c5d4b546d84ad7ae" + designator:"R1"
```

后两条完全一致，`pcb-exec` 采用 `findPrimitives` 的 `componentId`（一次分页查询就能拿全板），
并在 `normalizeCopper` 里按 `componentId` 反查出 `components[].padIds`。
`getState_Pads()` 的短 ID 陷阱与 0.5.1 版本记录过的 dump 归属丢失是同一个问题，不要再踩。

## 3. 硬失败清单（`loadModel` 抛错 → 调用方非零退出 → flow 报 F018）

- `pads` 是数组但 schema 不被识别；`schema` 是未知的 `pcb-exec/*`
- `pads` / `components` 不是数组；`pads` 里有非对象元素；`pad.id` 缺失或重复
- `components` 非空但转换后 `pads` 为 0
- 器件缺 `designator`/`ref`、缺 `x`/`y`、缺 `rotation`/`rot`
- 器件没有任何归属焊盘；`padIds` 指向的焊盘不存在；同一焊盘归属两个器件
- 焊盘缺 `componentId`，或 `componentId` 不在 `components` 列表里，或没被任何 `padIds` 引用
- `mount` 不是 `smd`/`through-hole`（含 `unknown`、缺失）
- `shapeSupported === false`；缺 `padShape`/`pad`
- 存在影响几何的 `getError`：`getState_Pad` / `getState_Hole` / `getState_X` / `getState_Y` /
  `getState_Rotation` / `getState_Layer` / `getState_PadNumber` / `getState_PrimitiveId`
- 缺 `shapeWidth`/`shapeHeight`（或非正数）、缺 `x`/`y`/`rotation`/`number`
- 通孔焊盘缺有效 `holeDiameter`（`null` / `0` / 负数 / 非数值）

非几何类 `getError`（如 `getState_Metallization`、`getState_PadType`）不阻断。

## 4. 输出格式不变

`toDump(model)` 仍然只输出 **legacy 格式**（`units:'mil'`、`components[].pads` 为 ID 数组、
`pads` 为 id→对象表、`pad:['RECT',w,h,0]`、`hole` 为数值或 null），因为
`route.py` / `drc_full.py` 的真布线验证按这个结构解析。native dump 进来、legacy dump 出去，
中间模型是唯一的桥。
