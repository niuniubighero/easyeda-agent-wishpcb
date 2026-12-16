# 机械实测证据契约（exec/mech-measurements.json）

**结论先说：** 器件**本体轮廓**的权威来源是 **元件外形层 `EPCB_LayerId.COMPONENT_SHAPE = 48`**，
不是 `findPrimitives({types:['Component']})` 的摘要 bbox —— 后者是**封装全部绘制图元（含丝印）的并集**。
实测 R0603：外形层 bbox `267.504..332.496`（真实 0603 本体 62.992×31.496mil ≈ 1.6×0.8mm），
而 Component 摘要 bbox 是 `242.469..357.531`（把丝印算进去了）。**两者不可混用。**
外形层 bbox = 轮廓几何 **外扩 lineWidth/2**（实测 lineWidth=2 → 每边 +1mil）。
`PCB_Net.getNetLength(net)` 是**该 net 全部铜段总长**，有分支时是源→汇路径的**上界，非实测**。
**回路面积没有接口**，M016 回路面积不可行；M013 的 Z 向本体高度也拿不到。

## 三项可行性结论（P3.11，安装版 lceda-pro 4.1.128.eafc08c8）

| 规则 | 子项 | 结论 | 权威依据 |
|---|---|---|---|
| **M013** | 本体 XY 包络 / 外伸量 / 板边间距 | **可行（已接入）** | `findPrimitives({types:['Polyline'],layers:[48]})` 每条带 `componentId`+`designator`+`bbox`；`PCB_PrimitivePolyline.get(id).getState_LineWidth()` / `getState_Polygon().getSource()`；板框来自同一 run 的 `exec/board-outline.json` |
| **M013** | 本体高度（Z 向） | **不可行** | `IPCB_PrimitiveComponent` 无任何尺寸 getter；`getState_Model3D` 只给库 uuid；`LIB_3DModel.get` → `ILIB_3DModelItem` 只有 `libraryType/uuid/libraryUuid/name/classification/description`，**零几何字段** |
| **M014** | 路径长度 | **只能上界** | `PCB_Net.getNetLength(net)` 实测 CLK = 220.68mil = 三段铜 35.34+35.34+150 之和，而 R1→R2 实际路径只有 70.68mil。源→汇权威长度需 `PCB_Drc.getPadPairGroupMinWireLength(组名)`，但 `getAllPadPairGroups()` 实测为 `[]`，**建组是写操作，本证据链不做** |
| **M014** | 参考层 | **部分可行（未接入判定）** | `PCB_Layer.getStackup()` 权威给出层序 / `kind:'copper'\|'dielectric'\|'other'` / 厚度 / 材料 / 介电常数，可推出相邻铜层；但"相邻层是否为完整地平面、走线正下方是否被完整覆盖"需要覆铜 net + 几何求交，本阶段未实现 |
| **M014** | 参考地焊盘连接 | **可行但未实现** | 需要真实铜拓扑连通图（`electrical.js` 的 E005 已有同类能力），本阶段未接入 M014 |
| **M016** | 回路面积 | **不可行** | `doc api --search 回路` **total 0**；回路面积需要真实电流回路拓扑（去/回路径配对），无法从 net 长度或焊盘坐标权威推出 |
| **M016** | 反馈路径长度 | **只能上界** | 同 M014 长度 |
| **M016** | 去耦距离 | **只能参考（不接入判定）** | 焊盘中心欧氏距可从权威坐标算出，但它 **≤ 实际走线长度**、也 ≠ 边缘距；**接受它当达标就是放宽**，故只作参考、不参与放行 |

## 权威接口（`doc api` / `doc format` 查询结果，2026-12-16）

```text
EPCB_LayerId.COMPONENT_SHAPE   = 48   // 元件外形层 ← 本体轮廓权威来源
EPCB_LayerId.COMPONENT_MARKING = 49   // 元件标识层
EPCB_LayerId.SHELL_3D_OUTLINE  = 53   // 3D 外壳边框层（本工程为空）
EPCB_LayerId.TOP_ASSEMBLY = 9 / BOTTOM_ASSEMBLY = 10  // 装配层（本工程为空）
EPCB_LayerId.BOARD_OUTLINE = 11、MULTI = 12、TOP_SILKSCREEN = 3

PCB_Primitive.findPrimitives({ types:['Polyline'], layers:[48], limit:1..1000, cursor? })
  → { items:[{primitiveId, type, layerId, net, bbox{left,right,top,bottom}, locked,
              componentId, designator}], hasMore, nextCursor?, total? }
PCB_PrimitivePolyline.get(id) → getState_LineWidth() / getState_Polygon().getSource()
PCB_PrimitiveComponent.getAll() → getState_PrimitiveId / Designator / X / Y / Rotation /
  Layer / Footprint / Model3D / Pads / OtherProperty …（**没有本体宽高/高度 getter**）
PCB_Net.getNetLength(net) → number | undefined
  doc 原文：undefined 为不存在该网络，0 为网络无长度；示例注释"获取该网络的布线总长"
PCB_Layer.getStackup() → IPCB_Stackup{ layers:IPCB_StackupLayer[], totalThickness, unit }
  IPCB_StackupLayer{ layerId, layerName, layerType, kind:'copper'|'dielectric'|'other',
                     material, thickness, permittivity, lossTangent, isKeepIsland, zIndex }
PCB_Drc.getAllPadPairGroups() → Array<IPCB_PadPairGroupItem>
PCB_Drc.getPadPairGroupMinWireLength(padPairGroupName) → Array<{padPair:[string,string], minWireLength:number}>
LIB_3DModel.get(modelUuid, libraryUuid?) → ILIB_3DModelItem（**零几何字段**）
```

查不到的路（都是 total 0 或只有无关命中，别指望）：
`doc api --search courtyard / 本体 / 外伸 / 回路`、`doc format --search courtyard / 占位`。
`IPCB_PrimitiveComponent` 没有 `getState_Width/Height/Body/Courtyard`；
`getAllPropertyNames()` 实测只返回 `['Footprint','Description','Reuse Block','Group ID','Channel ID']`。

## 真实采样（系统临时目录合成工程 `p311-mech-probe`，只读）

工程：500×350mil 板框；**J1 = 内联两脚通孔连接器**，封装 `outline [-60,-40,160,40]`，
摆在 `(40,175)` → 本体轮廓几何 `-20..200 / 135..215`，**左侧已出板 20mil**；
R1/R2 = 0603（R1 在 300,100、R2 在 430,100），C1 = 0603 电容（394.66,250）；
CLK 网三段铜 `35.34 + 35.34 + 150 = 220.68mil`，带 T 形分支（R1→R2 实际路径只有 70.68mil）。
工程用 `easyeda-eprj3/scripts/build.js` 写盘生成（`--allow-drc/--allow-erc/--allow-lint`：
J1.1 焊盘距板边 10mil < 12 是**故意保留的真实出板样本**），客户端全程只读。

```jsonc
// readback 原文（mech 分组）
{ "shapeLayerId": 48, "shapePagesRead": 1, "shapeTruncated": false, "shapeError": null,
  "shapes": [
    { "primitiveId":"bafe6a14386934e7e0", "componentId":"bafe6a14386934e7", "designator":"J1",
      "layerId":48, "bbox":{"left":-21,"right":201,"top":216,"bottom":134}, "lineWidth":2,
      "polygonSource":[-20,135,"L",-20,215,200,215,200,135,-20,135] },
    { "primitiveId":"83c9276e937a0884e4", "componentId":"83c9276e937a0884", "designator":"R1",
      "layerId":48, "bbox":{"left":267.504,"right":332.496,"top":116.74799999999999,"bottom":83.25200000000001},
      "lineWidth":2,
      "polygonSource":[268.504,84.252,"L",268.504,115.748,331.496,115.748,331.496,84.252,268.504,84.252] } ],
  "components": [ { "id":"bafe6a14386934e7","designator":"J1","x":40,"y":175,"rotation":0,"layer":1,
                    "footprint":{"libraryUuid":"5b46ecea…","uuid":"9e442f348a3baffc","name":"CONN2_BODY"} } ],
  "componentSummaries": [
    { "primitiveId":"83c9276e937a0884","type":"Component","layerId":1,
      "bbox":{"left":242.469,"right":357.53100000000006,"top":129.008,"bottom":70.99199999999999} } ],
  "netsRequested": ["CLK","GND"],
  "netLengths": [ {"net":"CLK","lengthMil":220.68,"undefinedResult":false},
                  {"net":"GND","lengthMil":800,"undefinedResult":false} ],
  "padPairGroups": [],
  "stackup": { "totalThickness":62.994, "unit":"mil", "layers":[ … ] } }
```

关键交叉验证（都是实测数字，不是推断）：

- J1 外形线几何 `-20..200 / 135..215`，`lineWidth=2` → bbox `-21..201 / 134..216`
  = **几何每边外扩 lineWidth/2 = 1mil**。
- R1 外形层 bbox 宽 `332.496-267.504 = 64.992mil`、高 `116.748-83.252 = 33.496mil`；
  内缩 1mil 后是 `62.992 × 31.496mil` = **1.6 × 0.8mm，正是 0603 本体**。
- **R1 的 Component 摘要 bbox 是 `242.469..357.531 / 70.992..129.008`** —— 比本体大得多，
  因为它是封装全部绘制图元（含丝印层 3 的多段折线，实测丝印折线延伸到 242.469 与 357.531）的并集。
  J1 恰好丝印落在本体内，所以两者看起来一样 —— **必须用 R1 这类样本才能区分**。
- `getNetLength('CLK') = 220.68` = 三段铜之和；`getNetLength('NO_SUCH_NET') = undefined`。
- `getStackup()`：Top Layer(copper, zIndex 1000, 1.379mil) / Dielectric1(FR4, 59.449mil) /
  Bottom Layer(copper, zIndex 9000)，`totalThickness 62.994`、`unit 'mil'`。
- `getAllPadPairGroups() = []`、`getAllEqualLengthNetGroups() = []`。

规范化后的判定量（`exec/mech-measurements.json`，单位 mm）：

| ref | overhang_mm | board_edge_clearance_mm | 本体 bbox(mil) | 几何矩形(mil) |
|---|---|---|---|---|
| J1 | **0.5334**（21mil） | **−0.5334**（已出板） | −21,134 – 201,216 | −20,135 – 200,215 |
| R1 | 0 | 2.114601（83.252mil） | 267.504,83.252 – 332.496,116.748 | 268.504,84.252 – 331.496,115.748 |
| R2 | 0 | 0.952602（37.504mil） | 397.504,83.252 – 462.496,116.748 | 398.504,84.252 – 461.496,115.748 |
| C1 | 0 | 1.850238（72.844mil） | 362.164,233.252 – 427.156,266.748 | 363.164,234.252 – 426.156,265.748 |

## 六个必须记住的坑

1. **Component 摘要 bbox ≠ 本体 bbox。** 它是封装全部绘制图元（含丝印）的并集。
   本体只认 **48 层 COMPONENT_SHAPE**；用 Component bbox 当本体会把丝印算进外伸量。
2. **外形层 bbox 含线宽外扩。** 判定用**含线宽的保守外包络**（外伸量偏大、板边间距偏小），
   同时记录 `lineWidthMil` 与内缩后的 `geometryRect` 供人核对。线宽读不到时 `geometryRect=null`，
   **不猜内缩量**，但外包络仍可用。
3. **getNetLength 是铜段总长，不是源→汇路径。** 实测 220.68 vs 70.68。
   **上界超上限可阻断，上界达标不得放行**（mech.js 有专门守卫与用例）。
4. **`undefined` 不是 0。** `getNetLength` 对不存在的网络返回 `undefined`；
   记 `length_mil:null` + reason，绝不当 0 长度。
5. **没有本体高度 / 3D 尺寸 / 回路面积接口。** Z 向限高仍靠选型锁冻结值与供应商图纸；
   回路面积必须人工验证。`notMeasured[]` 把这些如实列出来，不伪造。
6. **归属只认 `componentId`。** 外形线摘要自带 `componentId` + `designator`，
   绝不用坐标邻近或位号包含关系猜归属；没有 `componentId` 的外形线计入
   `shapesWithoutComponent` 并排除，不硬塞给某个器件。

## `exec/mech-measurements.json`（schema `pcb-exec/mech-measurements/1`）

```jsonc
{
  "schema": "pcb-exec/mech-measurements/1",
  "source": "PCB_Primitive.findPrimitives(Polyline@COMPONENT_SHAPE=48) + …",
  "units": "mm",              // 判定量单位
  "sourceUnits": "mil",       // 客户端原始几何单位
  "milToMm": 0.0254,          // 精确换算，写明
  "coordinateSystem": "cartesian-y-up",
  "shapeLayerId": 48,
  "available": true, "notAvailable": null, "truncated": false, "reason": null,
  "board": { "rect": {"x1":0,"y1":0,"x2":500,"y2":350}, "units":"mil",
             "source":"exec/board-outline.json", "reason":null },
  "summary": { "componentCount":4, "shapeCount":4, "shapesWithoutComponent":0,
               "componentsWithoutShape":0, "componentsWithoutRef":0, "componentsWithGetError":0,
               "plugEnvelopeCount":4, "measuredEnvelopeCount":4, "boardRectAvailable":true,
               "clockPathCount":2, "upperBoundCount":2, "padPairGroupCount":0,
               "stackupAvailable":true, "componentSummaryError":null, "padPairError":null,
               "stackupError":null, "netsRequested":["CLK","GND"] },
  "components": [ { "ref":"R1", "componentId":"…", "x":300, "y":100, "rotation":0, "layer":1,
                    "footprintName":"R0603", "shapeCount":1,
                    "bodyBBox":{…}, "bodyBBoxMm":{…}, "geometryRect":{…}, "lineWidthMil":2,
                    "componentBBox":{…},              // 含丝印的并集，**只作对照**
                    "componentBBoxIsBodyUnion":false, // 明确标注它不是本体
                    "getError":null } ],
  "plug_envelopes": [ { "ref":"J1", "componentId":"…",
      "semantics":"measured",                         // measured | not-measured
      "method":"PCB_Primitive.findPrimitives(types:['Polyline'],layers:[48 COMPONENT_SHAPE]) + …",
      "source":"findPrimitives:Polyline@48",          // 消费侧守卫据此识别权威来源
      "overhang_mm":0.5334, "overhang_mil":21,
      "board_edge_clearance_mm":-0.5334, "board_edge_clearance_mil":-21,
      "bbox":{…}, "bboxMm":{…}, "geometryRect":{…}, "lineWidthMil":2,
      "boardRect":{…}, "boardRectSource":"exec/board-outline.json",
      "shapeCount":1, "reason":null } ],
  "clock_paths": [ { "net":"CLK", "semantics":"upper-bound", "method":"PCB_Net.getNetLength",
                     "length_mil":220.68, "length_mm":5.605272,
                     "note":"…有分支时是源→汇路径的上界，非实测。上界超上限可阻断，上界达标不得放行。",
                     "reason":null } ],
  "stackup": { "layers":[…], "totalThickness":62.994, "unit":"mil",
               "source":"PCB_Layer.getStackup", "error":null },
  "notMeasured": [ { "rule":"M016", "item":"loop_area_mm2", "status":"not-available",
                     "reason":"…", "authority":"无 —— 本地无证据，必须人工验证" }, … ],
  "exportedAt": "2026-12-16T10:08:50.000Z"
}
```

`plug_envelopes[]` 对**每个器件**都给出（导出层不知道选型锁），消费侧按
`lock.items[].pluggable` 挑选。外伸量 = 四边最大出板量（板内为 0）；
板边间距 = 四边最小间距（负值 = 已出板）。

判不可用（`available:false` + `reason`）：客户端未返回结果、外形层分页截断
（撞 50 页上限仍 `hasMore`、`hasMore` 无游标、游标不前进 → `truncated:true` + reason 带 `TRUNCATED`）、
外形层读回失败、`pcb_PrimitiveComponent.getAll` 失败。**不可用时 `plug_envelopes` 为空数组，绝不伪造。**

单个器件/字段拿不到时不判整份不可用：该器件 `bodyBBox:null` + `getError.shape`、
包络 `semantics:'not-measured'` + `reason`；缺实测板框时所有包络的
`overhang_mm`/`board_edge_clearance_mm` 写 `null` + `board.reason`，**不用 design.json 的板尺寸猜原点**。

## 导出方式与能力协商

```bash
node pcb-exec/scripts/exec.js run --plan <plan> --project <工程> --session <cli-session>
# plan.operations: [{ "opId":"mech", "op":"pcb.exportEvidence",
#                     "args":{ "groups":["boardOutline","mech"], "nets":["CLK"] } }]
```

- `mech` 是 `pcb.exportEvidence` 的一个 readback group，沿用 group-aware capability：
  `REQUIRED.mech = [PCB_Primitive.findPrimitives, PCB_PrimitivePolyline.get, PCB_PrimitiveComponent.getAll]`。
  `PCB_Net.getNetLength` / `PCB_Layer.getStackup` / `PCB_Drc.getAllPadPairGroups` 是**可选增强**
  （登记在 `OPTIONAL`），缺了写 null + error，不阻断本体包络导出；
  只请求 `copper` 的导出也不会被 mech 能力误拦。
- **`nets` 必须显式给出**：只对计划指定的 net 调 `getNetLength`，避免无界遍历；
  不给就 `clock_paths: []`（如实为空，不猜哪些是时钟）。
- **建议与 `boardOutline` 同组请求**：外伸量/板边间距需要实测板框；只请求 `mech` 时
  本体 bbox 仍导出，但两个判定量写 null + reason，由 mech.js 阻断。
- 外形层分页上限 50 页 ×1000 条；撞上限或游标异常一律显式 `truncated`。
- 本操作只读，不需要 `--allow-write`，也不产生备份。

## fallback 政策

若将来某个版本没有 `findPrimitives`，允许解析工程内 `.epcb2` 的封装外形记录，
但**必须**把 `source` 标成 `eprj3-geometry`，不得伪装成客户端原生读回；
而且盘上记录同样没有本体高度与回路面积，M013 的 Z 向与 M016 依旧不可行。
**本阶段未实现该 fallback，只记录可行性。**

## 下游消费（mech.js，P3.11）

- `mech.js check --native --evidence <runDir>` 读 `exec/mech-measurements.json`。
  文件存在即必须自证可用（`schema`/`available`/`units==='mm'`/`plug_envelopes` 是数组），
  损坏或不可用 → M013 阻断，**不退回旧结构、不用 Component 摘要 bbox 冒充本体**。
- **M013**：`layout.measurements.plug_envelopes` 优先（legacy 行为一字未改）；
  没有该 ref 时才用 native 证据，且必须通过守卫 —— `semantics==='measured'`、
  `source` 匹配 `findPrimitives:Polyline@48`、`bbox` 非退化。任一不满足 →
  报「本体包络证据不合格…不得当实测放行」，**不进入数值比较**（否则等于采信伪造值）。
  通过守卫后沿用既有判据：外伸量与冻结值差 > 0.05mm 阻断、板边间距 < `min_edge_clearance_mm` 阻断。
- **M014**：legacy `layout.measurements.clock_paths` 语义不变。native 证据里的长度是
  `semantics:'upper-bound'`，**一律不得当实测放行**：报「只有上界证据…不是源→汇实测路径长度，
  不得据此放行」，finding 带 `upperBoundMil`/`semantics`/`maxLengthMil`/`upperBoundExceedsMax`。
  上界超上限时消息里额外点明"已超上限"。
- **M016**：判定语义未改，仍 fail-closed。回路面积/反馈长度/去耦距离的可行性结论写进
  证据的 `notMeasured[]` 与「本地无证据、必须人工验证」清单，**不因证据文件存在而放行**。
- 非 native（legacy）模式**完全不读**该证据，行为一字未改。
