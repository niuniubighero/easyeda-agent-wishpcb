# 原理图文本证据契约（exec/sch-texts.json）

**结论先说：** 原理图自由文本是 **`SCH_PrimitiveText`（canvas 系）**，`SCH_SourcePrimitiveText`
只有 `add` / `remove`，**Source 系读不到文本**。文本图元自己**没有任何尺寸 getter**
（只有 x/y/content/fontSize/rotation/alignMode），逐条 bbox 只能靠
`SCH_Primitive.getPrimitivesBBox([单个 id])`；而且 **canvas 系只读当前激活图页**，
激活的不是原理图页时 `getAll()` **静默返回 `[]`**（不报错）。
页面边界的权威来源是 **`componentType === 'sheet'` 的图框图元真实 bbox**（含原点），
`titleBlockData.Width/Height` 只有宽高没有原点，只作交叉校验。
**单位是 0.01inch（1 单位 = 10mil），不是 PCB 的 mil。**

## 权威接口（安装版 `lceda-pro 4.1.128.eafc08c8` 的 `doc api` / `doc format` 查询结果，2026-12-16）

```text
SCH_PrimitiveText（callPath: sch_PrimitiveText，visibility: beta）
  getAll() → Array<ISCH_PrimitiveText>      // 无入参、无分页
  getAllPrimitiveId() → Array<string>
  get(primitiveIds) → ISCH_PrimitiveText | Array
  create / delete / modify                  // 写操作，本证据链不使用
ISCH_PrimitiveText 的 getter（doc 列出的全部 typeFields）：
  getState_PrimitiveType（实测 'Text'）/ getState_PrimitiveId / getState_X / getState_Y /
  getState_Content / getState_Rotation / getState_TextColor / getState_FontName /
  getState_FontSize / getState_Bold / getState_Italic / getState_UnderLine / getState_AlignMode
  —— 没有 bbox / width / height / layer / 父图元 / 可见性 getter

SCH_Primitive.getPrimitivesBBox(primitiveIds: Array<string|ISCH_Primitive>) → ISCH_PrimitiveBBox
  { minX, minY, maxX, maxY }
  doc 原文：坐标系为笛卡尔坐标系（右上角为 XY 正方向），坐标单位为 **0.01inch**（即 10mil，
  与原理图图元坐标一致）；与 ISCH_DocumentBBox 结构相同但语义不同，两者不可混用
  ⚠️ 多个 id 返回的是**并集**，不是逐条

SCH_PrimitiveComponent.getAll() → 图框图元的 getState_ComponentType() === 'sheet'
  （普通器件是 'part'）；getState_OtherProperty() 里有 Size/Width/Height/Border（字符串）

DMT_Schematic.getSchematicPageInfo(schematicPageUuid) → IDMT_SchematicPageItem
  { itemType:'Schematic Page', uuid, name, parentSchematicUuid, showTitleBlock, titleBlockData }
  titleBlockData.Size/Width/Height → 'A4' / 1170 / 825（数值型；图框 otherProperty 里是字符串 '1170'）
DMT_Schematic.getAllSchematicPagesInfo() → 工程内**所有**图页（页面数量的权威来源）

SCH_SourcePrimitiveText：只有 add / remove（doc 原文），**没有读取接口**
SCH_SourceDocument：getFunctionGroups / transformFunctionGroup / removeFunctionGroup /
  getPersistState / waitForPersistReady —— 也不提供文本读取
```

`doc api --search 图框 / 图纸 / SheetSize / paper` 都返回 **total 0**；
`IDMT_SchematicPageItem` 本身**没有**宽高字段（宽高藏在 `titleBlockData` 里）。
`ISCH_DocumentBBox` 这个接口存在，但 `doc api --search ISCH_DocumentBBox` 只命中接口自身，
**没有任何方法下发它** —— 所以"图页整体 bbox"这条路在本版本不可用，别指望它。

## 真实采样（系统临时目录合成工程 `p310-schtexts`，只读）

工程内容：A4 图页（1170×825 单位）+ 两只 0603（R1/R2，LINK/RETURN 全布线）+ 5 条自由文本，
其中 MID/OVERLAP 故意相交、EDGE 故意靠边出页、ROT90 旋转 90°、CENTERED 居中对齐。
文本用 `easyeda-eprj3/scripts/add-text.js` 写盘（**不是客户端写操作**），客户端全程只读。

```jsonc
// readback 原文（schTexts 分组）
{ "activated": true, "pageUuid": "d32538a3eadedf41", "pageName": "Schematic1",
  "texts": [ { "id":"fa317fc9a0fc245a", "primitiveType":"Text", "content":"P310 MID TEXT",
               "x":400, "y":500, "rotation":0, "fontSize":20, "fontName":null, "textColor":null,
               "bold":null, "italic":null, "underLine":null, "alignMode":3 } ],
  "bboxes": [ { "id":"fa317fc9a0fc245a",
                "bbox":{ "minX":400, "maxX":527.4689788818359, "minY":500, "maxY":520 },
                "undefinedResult":false } ],
  "sheetFrames": [ { "id":"ba4c29f3ab175a86", "componentType":"sheet", "name":"",
                     "symbolName":"Drawing-Symbol_A4", "x":0, "y":0,
                     "otherProperty":{ "Size":"A4", "Width":"1170", "Height":"825", "Border":"1" },
                     "bbox":{ "minX":0, "minY":0, "maxX":1170, "maxY":825 } } ] }
```

五条文本的真实数字（`fontSize` 都是 20，单位 0.01inch）：

| 文本 | x,y | rotation | alignMode | bbox（minX,minY,maxX,maxY） |
|---|---|---|---|---|
| P310 MID TEXT | 400,500 | 0 | 3 | 400, 500, 527.4689788818359, 520 |
| P310 OVERLAP | 405,502 | 0 | 3 | 405, 502, 533.4778594970703, 522 |
| P310 EDGE TEXT | 1150,800 | 0 | 3 | 1150, 800, **1294.996078491211**, 820 |
| P310 ROT90 | 700,300 | 90 | 3 | **680**, 300, **700**, 402.1957550048828 |
| P310 CENTERED | 700,600 | 0 | **5** | 628.9639739990234, 590, 771.0360260009766, 610 |

单位与语义交叉验证（都是实测，不是推断）：

- rotation=0 时 bbox 高度 = `520-500 = 20` **正好等于 fontSize**；rotation=90 时 bbox 宽度
  = `700-680 = 20` 也等于 fontSize → **bbox 已含旋转**，不需要消费侧再算。
- CENTERED（alignMode=5）的 bbox 以 x=700 为中心（628.964…771.036，中点 700）、
  以 y=600 为中心（590…610）→ **bbox 已含对齐**，锚点 x/y 不是 bbox 左下角。
- MID 与 OVERLAP 的 bbox 真实相交（交集 405,502–527.469,520）→ 真实重叠样本。
- EDGE 的 `maxX=1294.996 > 页面 1170` → 真实裁切样本（y 方向 800…820 仍在 0…825 内）。
- 图框 bbox `0,0–1170,825` 与 `titleBlockData.Width/Height = 1170/825`、`Size='A4'` 一致；
  1170 单位 = 11.7 inch = 297mm、825 单位 = 8.25 inch ≈ 210mm → **A4 横向**，
  据此确认单位是 0.01inch（`ISCH_PrimitiveBBox` 与 `TSchBase` 的 doc 说明也这么写）。

## 六个必须记住的坑

1. **Source 系读不到文本。** `SCH_SourcePrimitiveText` 只有 `add`/`remove`。
   想用"不依赖当前页"的 Source 路径读文本是行不通的，只能走 canvas 系 + 显式激活图页。
2. **canvas 系只读当前激活图页，且非原理图页时静默返回 `[]`。**
   实测：激活 PCB1 后 `sch_PrimitiveText.getAll()` 返回 **0 条**（不报错），
   `getPrimitivesBBox` 返回 **undefined**。这与 P3.8a 那个 `types:['Pad']` 静默返回空集的坑同类：
   **错了不会报错，只会给你空集**。
   **P3.14（2026-12-16 试点实测）**：op 级 `document.activate` **不跨 invoke 保持 canvas 激活**——
   即使 op 层激活成功、即使 schTexts 排在 netlist 之前，readback invoke 内
   `sch_PrimitiveComponent.getAll` 仍报 `DOCUMENT_NOT_ACTIVE`、`page.rect` 拿不到。
   修复：schTexts 分组在**本 invoke 内**先 `openDocument+waitForDocumentReady+activateDocument`
   激活目标 sch 页（同 netlist 组做法）再 `getAll`。证据里 `activated` 取自**本次 invoke 内自激活成功**
   的事实（另存 `opActivated`/`targetPageUuid`/`activateError` 供诊断）；规范化层对 `activated !== true`
   一律判 `available:false`，绝不把 0 条写成"这页没有文本"。激活失败 → fail-closed，不继续 `getAll`。
3. **`getPrimitivesBBox` 多 id 是并集。** 实测 `[MID, EDGE]` → `{400..1294.996, 500..820}`。
   逐条 bbox 必须一次传一个 id（N 条文本 = N 次调用）。
4. **`undefined` 不是报错，也不是 0 尺寸。** 激活文档非原理图页 / id 不存在 / 空数组
   三种情况都实测返回 `undefined`。必须记成"bbox 未获取"（`bbox:null` + `getError.bbox`），
   由消费侧阻断；当成 0 尺寸会让重叠/裁切判定凭空失真。
5. **文本图元没有尺寸 getter，不得估算。** 只有 x/y/fontSize/rotation/alignMode。
   宽高只能来自 `getPrimitivesBBox`；拿不到就 null + getError，
   **不许按"字数 × 字号"估文本宽度**（字体、中英文混排、字距都会让它错）。
6. **单位是 0.01inch，不是 mil。** PCB 证据是 mil，原理图证据是 0.01inch（1 单位 = 10mil）。
   schema 写死 `units:'0.01inch'` + `milPerUnit:10`，原样保留客户端数字、不做换算；
   消费侧 A003 只做同单位内的重叠/裁切比较，**不得把两套单位的证据混用**。

另外两条工程事实：

- **一次导出只覆盖一页。** `getAll()` 没有页参数，op 层激活哪页就读哪页。
  证据里如实写 `page.pageCount`（来自 `getAllSchematicPagesInfo`）与 `coveredPageCount:1`；
  A003 在 `pageCount > coveredPageCount` 时报"只覆盖 1/N 页，其余页无法判定"并阻断 ——
  只判一页就给整份原理图发绿是假绿。多页需要按页分别导出（`args.pageUuid` 指定页）。
- **图页名以 DMT 图页属性为准。** op 层 `selectDocument` 在"按原理图 uuid 激活首页"时
  返回的 `name` 其实是**原理图名**（实测 `pageName:'Schematic1'`，真实图页名是 `'P1'`）。
  规范化层优先用 `getSchematicPageInfo().name`，避免把原理图名写成图页名。

## `exec/sch-texts.json`（schema `pcb-exec/sch-texts/1`）

```jsonc
{
  "schema": "pcb-exec/sch-texts/1",
  "source": "SCH_PrimitiveText.getAll + SCH_Primitive.getPrimitivesBBox + SCH_PrimitiveComponent.getAll(componentType=sheet) + DMT_Schematic.getSchematicPageInfo/getAllSchematicPagesInfo",
  "units": "0.01inch",
  "milPerUnit": 10,
  "coordinateSystem": "cartesian-y-up",
  "available": true,
  "notAvailable": null,              // 不可用时为 "schTexts"
  "truncated": false,                // getAll 无分页；保留字段以便将来分页时按硬规则标记
  "reason": null,
  "page": {
    "uuid": "d32538a3eadedf41", "name": "P1", "schematicUuid": "f9f18cc34c4a8bc1",
    "rect": { "x1": 0, "y1": 0, "x2": 1170, "y2": 825, "source": "SCH_Primitive.getPrimitivesBBox" },
    "rectSource": "SCH_PrimitiveComponent.getAll(componentType='sheet') + SCH_Primitive.getPrimitivesBBox",
    "reason": null,                  // rect 为 null 时写明原因（缺图框 / bbox undefined / 多个图框不唯一）
    "titleBlock": { "size": "A4", "width": 1170, "height": 825, "border": "1" },
    "titleBlockSizeMismatch": false, // 标题栏宽高与图框 bbox 不一致时如实标 true（判定仍用图框 bbox）
    "pageInfoError": null, "pagesInfoError": null, "sheetError": null,
    "sheetFrameCount": 1,
    "pageCount": 1, "coveredPageCount": 1
  },
  "summary": {
    "itemCount": 5, "itemsMissingText": 0, "itemsMissingBBox": 0, "itemsMissingCoord": 0,
    "itemsWithGetError": 0, "bboxUndefinedCount": 0, "sheetFrameCount": 1,
    "pageRectAvailable": true, "pageCount": 1, "coveredPageCount": 1,
    "bboxError": null, "textUndefined": false
  },
  "items": [
    {
      "id": "fa317fc9a0fc245a",
      "text": "P310 MID TEXT",       // getState_Content
      "pageUuid": "d32538a3eadedf41",
      "x": 400, "y": 500,            // 锚点（不是 bbox 左下角，受 alignMode 影响）
      "heightUnits": 20,             // getState_FontSize，单位 0.01inch
      "rotation": 0, "alignMode": 3, "fontName": null,
      "bbox": { "x1": 400, "y1": 500, "x2": 527.4689788818359, "y2": 520,
                "source": "SCH_Primitive.getPrimitivesBBox" },
      "clipped": null,               // 客户端没有"被裁切"的权威字段，如实 null，由 A003 用页面边界判
      "getError": null               // { getter: 原因 }
    }
  ],
  "exportedAt": "2026-12-16T09:22:35.000Z"
}
```

判不可用（`available:false` + `reason`）的情形：客户端未返回结果、
`activated !== true`（无法确认读的是目标图页，0 条不可信）、`sch_PrimitiveText.getAll` 失败
（含返回 `undefined`）。**不可用时 `items` 为空数组，绝不伪造条目**；消费侧 A003 按缺证据阻断。

单个字段拿不到时不判整份不可用，而是该字段 `null` + `getError` 记明原因
（bbox undefined / 报错 / 退化，content/x/y/fontSize/rotation getter 报错）。
页面边界拿不到时 `page.rect:null` + `page.reason`，**整份仍 available**（文本 bbox 仍可用），
由 A003 对"裁切"子项报"无法判定"并阻断。

## 导出方式与能力协商

```bash
node pcb-exec/scripts/exec.js run --plan <plan> --project <工程> --session <cli-session>
# plan.operations: [{ "opId":"sch", "op":"sch.exportEvidence",
#                     "args":{ "groups":["schDrc","netlist","schTexts"], "pageUuid":"<图页 uuid>" } }]
```

- `schTexts` 是 `sch.exportEvidence` 的一个 readback group，沿用 group-aware capability：
  `REQUIRED.schTexts = [SCH_PrimitiveText.getAll, SCH_Primitive.getPrimitivesBBox, SCH_PrimitiveComponent.getAll]`。
  `DMT_Schematic.getSchematicPageInfo` / `getAllSchematicPagesInfo` 是**可选增强**
  （页面数量 + 标题栏宽高交叉校验），登记在 `OPTIONAL`，缺了写 null，不阻断导出；
  只请求 `schDrc`/`netlist` 的导出也不会被文本能力误拦。
- `SCH_PrimitiveText.getAll()` 无分页，本阶段没有截断路径；`truncated` 字段保留，
  将来若出现分页必须沿用硬规则（撞页上限 / `hasMore` 无游标 / 游标不前进 → 显式 `truncated` + `available:false`）。
- 本操作只读，不需要 `--allow-write`，也不产生备份。
- 导出前 op 层会 `document.activate` 目标图页；P3.14 起 readback 的 schTexts 分组还会在**本 invoke 内**
  自激活目标图页（op 级激活不跨 invoke 保持 canvas 激活）；**自激活失败 → fail-closed，不继续 getAll**。

## fallback 政策

如果将来某个客户端版本连 `SCH_PrimitiveText` 都没有，允许解析工程内 `.esch2` 的 `TEXT` 记录
（`doc format --class-name TSchText`：`x/y/rotation/fontSize/align/value`，坐标同为 0.01inch、
`yAxisDirection:'up'`），但**必须**把 `source` 标成 `eprj3-geometry`，不得伪装成客户端原生读回；
而且盘上 `TEXT` 记录**同样没有宽高**，bbox 仍然拿不到 —— 那种情况下 A003 依旧按"bbox 未获取"阻断，
不会因为换了来源就变成可判。页面边界同理：盘上没有权威的图页矩形字段，
`titleBlockData` 的宽高不含原点，不得据此拼矩形。
**本阶段未实现该 fallback，只记录可行性。**

## 下游消费（A003）

- 文件存在就**必须自证可用**：`schema==='pcb-exec/sch-texts/1'`、`available===true`、
  `units==='0.01inch'`、`items` 是数组。损坏 / 不可用 / 单位不对 / 未知 schema → A003 阻断，
  **不退回旧结构、不猜**。没有 `schema` 字段的旧 `sch-texts.json` 仍按旧结构消费（向后兼容）。
- 重叠：用真实 bbox 两两判定，按最大 bbox 边长建**空间网格**（同 `electrical.js` 的 E005 做法）
  避免 O(n²)；结果去重并排序，与朴素两两判定等价（有专门用例逐对比对）。
- 裁切：用 `page.rect`（图框真实 bbox）。`page.rect` 为 null → 报"图页边界未获取，无法判定
  文本是否被裁切"并阻断，**不静默跳过**；单项 bbox 缺失/退化/getError → 对该项报"包围盒未获取"
  并阻断，**不按字数×字号估算**。
- 覆盖完整性：`pageCount > coveredPageCount` → 报"只覆盖 1/N 页"并阻断。
- 客户端没有 `clipped` / 层级 / 可见性权威字段（恒 null），A003 不伪造这些证据。
