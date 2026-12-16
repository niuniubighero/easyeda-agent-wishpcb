# 丝印证据契约（exec/silkscreen.json）

**结论先说：** 位号丝印在客户端是 **Attribute 图元**（`key='Designator'`、`valueVisible=true`），
不是 `String` 图元。只查 `pcb_PrimitiveString.getAll()` 会得到 0 条，看起来像"这块板没有丝印"。
归属有两条权威路径（`getState_ParentPrimitiveId()` 与 findPrimitives 摘要的 `componentId`/`designator`），
**不用坐标邻近猜**；`String` 图元没有父图元字段，归属只能写 `null`。

## 权威接口（安装版 `lceda-pro 4.1.128.eafc08c8` 的 `doc api` 查询结果，2026-12-16）

```text
EPCB_LayerId.TOP_SILKSCREEN = 3      // 顶层丝印
EPCB_LayerId.BOTTOM_SILKSCREEN = 4   // 底层丝印

PCB_PrimitiveAttribute.getAll() / get(id) → IPCB_PrimitiveAttribute
  getState_PrimitiveId / getState_PrimitiveType / getState_ParentPrimitiveId（关联的父图元 ID）
  getState_Layer / getState_X / getState_Y / getState_Key / getState_Value
  getState_KeyVisible / getState_ValueVisible
  getState_FontFamily / getState_FontSize（"字号"）/ getState_LineWidth（"线宽"）
  getState_AlignMode / getState_Rotation / getState_Reverse（是否反相）
  getState_Mirror（是否镜像）/ getState_Expansion / getState_PrimitiveLock

PCB_PrimitiveString.getAll() / get(id) → IPCB_PrimitiveString
  同上，但没有 ParentPrimitiveId / Key / Value；文本本体是 getState_Text

PCB_Primitive.findPrimitives({ types:['String','Attribute'], layers:[3,4], limit:1..1000 })
  → { items:[{primitiveId, type, layerId, net, bbox{left,right,top,bottom}, locked,
              componentId?, designator?}], hasMore, nextCursor?, total? }
PCB_Primitive.getPrimitivesBBox([id]) → { minX, minY, maxX, maxY }（bbox 回退）
```

`doc api --search 丝印` 与 `--search silkscreen` 都返回 **total 0** —— 客户端 API 里没有
"silkscreen"这个概念，只有"丝印层上的文本/属性图元"。所以本证据的名字是业务概念，
接口必须按层号 + 图元类型去取。

## 真实采样（系统临时目录合成工程 `p39-silkscreen`，只读）

工程内容：R1 = 系统库 0603 贴片，J1 = 内联两脚通孔封装，板框 500×350mil，全部器件在顶层。

```jsonc
pcb_PrimitiveString.getAll()      → 0 条
pcb_PrimitiveAttribute.getAll()   → 6 条，全部 layer=3
findPrimitives({types:['String']})              → total 0
findPrimitives({types:['Attribute']})           → total 6，typeLayer = ['Attribute:3']
findPrimitives({types:['String','Attribute']})  → total 6
findPrimitives({layers:[3]})                    → total 12（Attribute:3 ×6 + Polyline:3 ×6 = 封装丝印轮廓）
findPrimitives({layers:[4]})                    → total 0（本工程没有底层器件）
```

每只器件有 **3 条属性**：`Footprint` / `Designator` / `Device`。只有 Designator 是真丝印：

```jsonc
// 可见（真丝印）—— R1 的位号
{ "primitiveId":"9c355d9254f3db89e16", "primitiveType":"Attribute", "parentPrimitiveId":"9c355d9254f3db89",
  "layer":3, "key":"Designator", "value":"R1", "keyVisible":false, "valueVisible":true,
  "fontFamily":"default", "fontSize":45, "lineWidth":6, "alignMode":3,
  "rotation":90, "reverse":false, "mirror":false, "expansion":0, "locked":false,
  "x":150, "y":175 }

// 不可见（存在但不打印）—— 同一器件的 Footprint / Device
{ "primitiveId":"9c355d9254f3db89e15", "key":"Footprint", "value":"R0603", "valueVisible":false,
  "x":0, "y":0, "fontSize":45, "lineWidth":6, "rotation":90, "layer":3 }
// 其 findPrimitives 摘要 bbox = {left:0, right:0, top:0, bottom:0}   ← 退化 bbox

// findPrimitives 摘要（bbox + 权威归属）
{ "primitiveId":"9c355d9254f3db89e16", "type":"Attribute", "layerId":3, "net":"",
  "bbox":{ "left":105, "right":150, "top":216, "bottom":175 }, "locked":false,
  "componentId":"9c355d9254f3db89", "designator":"R1" }

// getPrimitivesBBox 同一条 → { minX:105, minY:175, maxX:150, maxY:216 }（与摘要一致）
```

单位交叉验证：`fontSize=45`、`rotation=90`，bbox 在 X 方向正好宽 45mil（105→150）、
Y 方向 41mil（175→216，文本长度），据此确认 `fontSize`/`lineWidth` 单位是 **mil**
（doc 只写"字号""线宽"，没写单位）。

## 五个必须记住的坑

1. **位号丝印是 Attribute，不是 String。** 只查 String 会静默得到 0 条（不是报错），
   与 P3.8a 那个 `types:['Pad']` 返回空集的坑同类：**类型名错了不会报错，只会给你空集**。
2. **不可见属性必须剔除。** `Footprint`/`Device` 属性 `valueVisible=false`、`x=y=0`、
   bbox 全 0。把它们当丝印参与重叠判定，会在原点凭空制造一堆假重叠。
   规范化层按 `valueVisible===true || keyVisible===true` 过滤，并统计 `hiddenAttributeCount`。
3. **退化 bbox（0,0,0,0）不算可用 bbox。** 消费侧（A006）对 `x2<=x1 || y2<=y1` 的 bbox
   一律判"缺可用 bbox"，不用它做越界/重叠判定。
4. **归属不猜。** Attribute 用摘要的 `designator`（其次 `parentPrimitiveId`，
   或 `key==='Designator'` 时属性自身的 `value`）；String 没有父图元字段 → `ref=null`、
   `componentId=null`，绝不用坐标邻近或文本包含关系冒充归属。
5. **层号读不出来 ≠ 不是丝印。**（P3.9b 修正）`getState_Layer` 报错或字段缺失时，
   旧实现会把该条目计入 `offSilkLayerCount` 后**静默丢弃** —— 丢了就等于假装这块板没有那条丝印。
   现在只有"层号确实是数值且不在 3/4"才当非丝印剔除；层号未知时**保留为 item**，
   `layerId`/`layer` 写 `null` + `getError.layer`，并计入 `summary.itemsWithLayerUnknown`
   与 `itemsMissingLayer`。消费侧 A007 对 `layer` 未知的项报"层未获取，无法判定镜像匹配"
   并阻断，**不得默认当顶层放行**。

## `exec/silkscreen.json`（schema `pcb-exec/silkscreen/1`）

```jsonc
{
  "schema": "pcb-exec/silkscreen/1",
  "source": "PCB_PrimitiveAttribute.getAll + PCB_PrimitiveString.getAll + PCB_Primitive.findPrimitives",
  "units": "mil",
  "coordinateSystem": "cartesian-y-up",
  "available": true,
  "notAvailable": null,              // 不可用时为 "silkscreen"
  "truncated": false,                // 摘要分页被截断时为 true，同时 available=false
  "reason": null,
  "summary": {
    "itemCount": 2, "attributeCount": 6, "stringCount": 0,
    "hiddenAttributeCount": 4,       // valueVisible/keyVisible 均 false，已剔除
    "offSilkLayerCount": 0,          // 层号是数值但不在 3/4，确认非丝印后剔除
    "topItemCount": 2, "bottomItemCount": 0,
    "itemsMissingBBox": 0, "itemsMissingText": 0, "itemsMissingRef": 0,
    "itemsMissingLayer": 0,          // layer 为 null 的条目数（保留在 items 里）
    "itemsWithLayerUnknown": 0,      // 层号读取失败/缺失的条目数，绝不静默剔除
    "itemsWithGetError": 0,
    "summaryCount": 6, "summaryError": null, "summaryTruncated": false
  },
  "items": [
    {
      "id": "9c355d9254f3db89e16",
      "kind": "attribute",           // attribute | string
      "text": "R1",                  // Attribute 取 value（或 key），String 取 getState_Text
      "ref": "R1",                   // 权威归属；String 无父图元时为 null
      "componentId": "9c355d9254f3db89",
      "layerId": 3, "layer": "top",  // 3→top、4→bottom
      "mirror": false, "mirrored": false,   // mirrored 是 A007 沿用的旧字段名，同值
      "reverse": false,
      "heightMil": 45,               // getState_FontSize
      "lineWidthMil": 6,             // getState_LineWidth
      "rotation": 90, "alignMode": 3, "x": 150, "y": 175,
      "bbox": { "x1": 105, "y1": 175, "x2": 150, "y2": 216, "source": "findPrimitives" },
      "pin1": null,                  // 客户端没有权威字段，如实 null
      "polarity": null,              // 同上
      "key": "Designator", "valueVisible": true,
      "getError": null               // { getter: 原因 } —— 哪个 getter 失败/不支持
    }
  ],
  "exportedAt": "2026-12-15T18:14:52.353Z"
}
```

判不可用（`available:false` + `reason`）的情形：客户端未返回结果、
`pcb_PrimitiveAttribute.getAll` 失败、`pcb_PrimitiveString.getAll` 失败、
摘要分页被截断（撞 50 页上限仍 `hasMore=true`、`hasMore=true` 却无 `nextCursor`、游标不前进）。
**不可用时 `items` 为空数组，绝不伪造条目**；消费侧（A006/A007/A008）按缺证据阻断。

单个字段拿不到时不判整份不可用，而是该字段 `null` + `getError` 记明原因
（如 `fontSize`/`lineWidth`/`rotation` getter 报错、bbox 退化或缺失）。

## 导出方式与能力协商

```bash
node pcb-exec/scripts/exec.js run --plan <plan> --project <工程> --session <cli-session>
# plan.operations: [{ "opId":"silk", "op":"pcb.exportEvidence", "args":{ "groups":["silkscreen"] } }]
```

- `silkscreen` 是 `pcb.exportEvidence` 的一个 readback group，沿用 group-aware capability：
  `REQUIRED.silkscreen = [PCB_PrimitiveAttribute.getAll, PCB_PrimitiveString.getAll]`。
  `findPrimitives` / `getPrimitivesBBox` 是**可选增强**（提供 bbox 与归属摘要），
  缺了写 `null` + `summaryError`，不影响导出本身；只请求 `copper` 的导出也不会被丝印能力误拦。
- 摘要分页上限 50 页 ×1000 条；撞上限或游标异常一律显式 `truncated`。
- 本操作只读，不需要 `--allow-write`，也不产生备份。

## fallback 政策

如果将来某个客户端版本连 `PCB_PrimitiveAttribute` 都没有，允许解析工程内 `.epcb2` 的丝印记录，
但**必须**把 `source` 标成 `eprj3-geometry`，不得伪装成客户端原生读回。
本阶段未实现该 fallback，只记录可行性。

## 下游消费（A006 / A007 / A008）

- **A006**：丝印 `bbox` 与焊盘真实外形求交。焊盘外形三级来源：
  `copper.pads[].bbox`（findPrimitives 摘要，权威）→ `shapeWidth/shapeHeight + x/y/rotation`
  自行算旋转后 AABB（0/90/180/270 精确，任意角度是外接上界，偏保守）→ 旧字段 `width/height`
  （必须是真实数值）。三者都拿不到 → 对该焊盘报"外形不可用，无法判定"并阻断，
  **不再用 `p.width || 20` 这种假默认值**。丝印越界判定继续走 board-outline 优先级链。
- **A007**：字高/线宽必须来自真实 `heightMil`/`lineWidthMil`；`null`、非数值或带
  `getError.fontSize`/`getError.lineWidth` 一律按"未获取"阻断，不得当达标。
  `mirrored` 与 `layer` 不匹配仍按原规则报。
- **A008**：客户端**没有** pin1 / 极性的权威字段（`pin1`/`polarity` 恒为 `null`），
  所以继续消费 `design.json` 的连接器清单 + 丝印文本匹配；finding 里明确写
  "丝印侧 pin1 证据未获取，当前只能靠丝印文本判断"，**不伪造 pin1 证据**。

无 schema 字段的旧 `silkscreen.json` 仍按旧结构消费（向后兼容）；
带 schema 但不是 `pcb-exec/silkscreen/1` 的一律判"不认识"并阻断。
