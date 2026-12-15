# 交接契约

本 skill 是三段式 PCB 流水线的**第一段**。拆分的前提是交接工件格式稳定——没有稳定工件，
拆了也接不上，只是把信息丢失点从 skill 内部挪到 skill 之间。

## 流水线位置

```
pcb-requirements  →  pcb-layout-rules  →  pcb-design-review
   (本 skill)          (布局+机械门禁)        (独立评审)
        │                     │                      │
    req.json            design.json            评审报告
    selection.lock.json  (+机械字段)           1:1 纸样清单
        │                     │
        └──────→ easyeda-eprj3 (构建+电气门禁) ←──┘
```

## 产出物一：`req.json`

**交给 `easyeda-eprj3` 的 `intake.js resolve`。**

电气字段与 eprj3 的 `intake.js` **完全同源**（`req.js` 直接复用 `intake.check()`，不重写一份），
外加四组非电气字段。eprj3 不认识非电气字段会忽略，所以这份文件对它是**超集**，安全。

### 电气字段（eprj3 管）

`name` / `function` / `power.{input,rails,current_mA}` / `interfaces` / `mcu` /
`board.{width,height,layers}` / `package` / `constraints.{differential,crystal}` /
`cost.*` / `environment.*` / `output.schematic_only` / `recipes`

### 非电气字段（本 skill 新增）

#### `usage` — 使用场景

| 字段 | 档 | 说明 |
|---|---|---|
| `scenario` | **必填** | 插面包板 / 装外壳 / 裸板手持 / 嵌入设备 |
| `breadboard_pitch_mil` | 条件必填 | 插面包板时追问。行业惯例 1000mil 跨中槽 |
| `operator` | 建议问 | 手指可达性要求 |
| `cable_exit` | 建议问 | 线缆出线方向 |

#### `enclosure` — 外壳

| 字段 | 档 | 说明 |
|---|---|---|
| `has_enclosure` | **必填** | 装不装壳 |
| `openings[]` | 条件必填 | 每个接口的开孔位置/尺寸。**装壳时缺了无法判断接口能否露出** |
| `wall_thickness_mm` | 建议问 | 影响沉板/贴板连接器唇口能否穿出 |
| `board_edge_exposed` | 建议问 | 板边贴壁还是留缝。贴壁 → 板边禁布器件 |

#### `assembly` — 装配

| 字段 | 档 | 说明 |
|---|---|---|
| `who` | **必填** | 自己手焊 / 工厂 SMT / 混合 |
| `reflow_sides` | **必填** | 单面 / 双面 / 全手焊。**单面 → 背面禁件（硬约束）** |
| `order_constraints[]` | 建议问 | 装配顺序要求 |
| `fixation` | 建议问 | 螺丝孔 / 卡扣 / 悬空 / 导轨 |

#### `mechanical` — 机械边界

| 字段 | 档 | 说明 |
|---|---|---|
| `max_size_mm.{w,h}` | **必填** | 板框**硬上限**，不是目标值 |
| `max_height_mm.{front,back}` | 建议问 | 正/背面限高 |
| `board_thickness_mm` | 默认 1.6 | **沉板连接器型号必须匹配**（CB1.6↔1.6 / CB0.8↔0.8） |
| `mounting_holes[]` | 建议问 | 固定孔位置孔径 |
| `keepouts[]` | 建议问 | 禁布区（天线区/结构凸台/散热片） |

#### `interfaces_detail[]` — 接口机械属性

**逐个接口列。** 这组缺了无法排布局。

| 子字段 | 档 | 说明 |
|---|---|---|
| `name` | **必填** | 接口名 |
| `kind` | **必填** | connector / socket / switch / ... |
| `plug_direction` | **必填** | 插拔方向 |
| `pluggable` | **必填** | 是否插拔件 |
| `overhang_mm` | **插拔件必填** | 插拔后外伸长度。唇口外伸、卡体插入外伸都算 |
| `finger_space_mm` | 建议问 | 手指捏取空间 |
| `edge` | 建议问 | 所在板边 |
| `cable_exit` | 建议问 | 线缆出线方向 |

#### `electrical_rules` — 显式电气规则（可选）

**四个字段默认全 `null`，不是必填。** 存在的意义是把制造厂/用户明确给出的电气阈值
从需求层带到电气门禁，而不是让下游去猜。

| 子字段 | 档 | 说明 |
|---|---|---|
| `via_annular_min_mil` | 可选 | 过孔最小环距（mil）。必须是正有限数值；**`null` ≠ `0`** |
| `via_annular_source` | 填了阈值就必填 | 只允许 `user` / `frozen` |
| `via_annular_evidence` | 填了阈值就必填 | 出处：用户原话 / 制造厂规格 / 冻结记录 |
| `pad_annular_min_mil` | 可选 | 通孔焊盘最小环距（mil）。规则与 via 完全同构 |
| `pad_annular_source` | 填了阈值就必填 | 只允许 `user` / `frozen` |
| `pad_annular_evidence` | 填了阈值就必填 | 出处：用户原话 / 制造厂规格 / 冻结记录 |
| `confirmed_by` | 填了任一阈值就必填 | 人确认（名字+日期），**两组阈值共用**。Agent 不许自己确认 |

消费链：`req.js check`（三件套齐全才放行）→ `placement.js constraints derive`
（传播成 `constraints.electrical.viaAnnularMin` / `padAnnularMin`）→ `constraints check`
（via：C033/C034；pad：C035/C036）→ `electrical.js` E006（过孔环距）/ E010（通孔焊盘环距）
做几何判定，note 里写明 source。阈值缺失时 E006 保持 fail-closed（除非有完整 PCB DRC
环距覆盖证明），E010 则**一律** fail-closed —— 客户端规则配置里没有 pad annular 字段，
DRC 通过也不能冒充环距合格。

## 产出物二：`selection.lock.json`

**交给 `pcb-layout-rules`。** 这是"选型先于布局"的落地载体。

```json
{
  "schema": "pcb-requirements/selection.lock/v1",
  "created": "2026-12-08 14:39:19 +08:00",
  "frozen": true,
  "frozenAt": "2026-12-08 14:39:19 +08:00",
  "frozenWarnings": [],
  "board_thickness_mm": 1.6,
  "reflow_sides": "单面回流",
  "max_size_mm": { "w": 45, "h": 38 },
  "max_height_mm": { "front": null, "back": null },
  "items": [ ... ],
  "openQuestions": [],
  "notes": []
}
```

### 顶层约束字段（从 req.json 带过来）

| 字段 | 布局层怎么用 |
|---|---|
| `board_thickness_mm` | 沉板连接器卡槽深度校验 |
| `reflow_sides` | **单面 → 背面禁件**，插拔件投影区与焊头区同样单面 |
| `max_size_mm` | 板框硬上限，超出即违规 |
| `max_height_mm` | Z 向干涉检查（正面/背面分别算） |

### `items[]` 每个器件

| 字段 | 关键件 | 说明 |
|---|---|---|
| `ref` | 必填 | 位号 |
| `lcsc` | 必填 | 立创 C 号 |
| `role` | 必填 | connector / switch / socket / regulator / module / inductor / crystal / display / 被动件角色 |
| `critical` | 自动 | 是否关键件（由 role 决定） |
| `mpn` | 必填 | 厂家型号 |
| `brand` | 建议 | 品牌 |
| `package` | 必填 | 封装名 |
| `mount` | 必填 | 贴板 / 沉板 / 立贴 / 卧贴 / 插装 |
| `body_mm.{l,w}` | 必填 | **本体 XY，不含焊盘** |
| `height_mm` | 必填 | 本体高度 Z。**API 拿不到，必须图纸或 STEP** |
| `pluggable` | — | 是否插拔件 |
| `overhang_mm` | 插拔件必填 | 插拔后外伸长度 |
| `plug_direction` | 插拔件必填 | 插拔方向 |
| `side` | — | front / back。**单面回流时 back 违规** |
| `price` | 建议 | `{lowest, moq, tiers[], stock, smtLabel, snapshot}` |
| `source` | 必填 | datasheet / 3d-step / measured / lcsc-mcp / eda-lib |
| `source_url` | 建议 | 证据链接 |
| `snapshot` | 必填 | 快照时间（北京时间） |
| `notes` | — | 风险、待核验项 |

### `frozenWarnings[]`

带病冻结的警告会记在这里，**评审层必须强制展示**，不许吞掉。

## 交接检查清单

交给下一段之前，逐条确认：

- [ ] `req.js check` exit 0（必填齐）
- [ ] 用户已确认需求摘要（人机确认点）
- [ ] `select.js check` exit 0（阻断项清零）
- [ ] `select.js freeze` 成功（`frozen: true`）
- [ ] 关键件 `height_mm` 全部有来源，**没有一个是猜的**
- [ ] 插拔件 `overhang_mm` 全部有值
- [ ] 沉板连接器型号与 `board_thickness_mm` 匹配
- [ ] 单面回流时没有 `side: back` 的件
- [ ] `frozenWarnings` 里的每一条都已理解并接受
- [ ] `openQuestions` 里的未决问题已告知用户

## 布局层（`pcb-layout-rules`）必须接住的约束

本 skill 只负责把约束**说清楚**，执行在布局层。交接时明确告知：

1. **单面回流 → 背面禁件**，插拔件投影区与其焊头区同样单面
2. **板框上限是硬上限**，不允许"稍微超一点"
3. **插拔包络必须画进评审图**：卡体外伸、线缆出线方向、手指捏取空间、外壳开孔位置
4. **沉板连接器三条硬检**：板边在唇口内侧不许有板料挡嘴口 / 全部焊盘在板上（距板边 ≥20 mil）/ 连接器 XY 区域内两面都不许有件
5. **Z 向干涉必须真检查**（12-04 的 `height()` 是死代码，Z 向零覆盖）
6. **接口件板边间距按焊盘算，不是 bbox**（12-04 检查器跳过了 J1/J2）
7. **装配顺序推演**：任何"先装 A 才能焊 B"的组合即违规
8. **1:1 纸样比对**是唯一真正独立的验证，不许省

## 不属于本 skill 的事

| 事 | 归属 |
|---|---|
| 画原理图、写 `design.json` | `easyeda-eprj3` |
| 排布局、定坐标、算板框 | `pcb-layout-rules` |
| 布线、铺铜、DRC | `easyeda-eprj3` / 客户端 |
| 交付前独立评审 | `pcb-design-review` |
| ERP 库存、采购单、出入库 | `jlc-erp` |
| 决定最终选型 | **用户** |
