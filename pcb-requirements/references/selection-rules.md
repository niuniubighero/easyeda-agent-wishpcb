# 选型方法论

## 核心原则

**选型先于布局。选型错误的成本不能在布局阶段转嫁。**

12-04 的教训：按键选了 6×6 才发现要塞进 3×4 的位置；USB-C 选了贴板才发现要沉板。
这些在选型阶段就能发现，前提是**选型时就把尺寸锁死**，而不是"先选个型号，尺寸以后再说"。

**不替用户拍板。** Agent 的价值是把候选连同尺寸/安装方式/3D 有无/可下单性一起摆出来，
让用户在画原理图之前就决策。决策由人做。

## 关键件判据

**关键件 = 选错会导致布局返工的件。** 必须冻结尺寸。

| role | 说明 | 为什么关键 |
|---|---|---|
| `connector` | USB-C / 排针 / 端子 / 卡座 | 安装方式（贴板/沉板）决定板边结构；插拔包络决定出线方向 |
| `switch` | 按键 / 开关 | 尺寸决定手指空间；位置决定可达性 |
| `socket` | SD / SIM / 电池座 | 卡体插入外伸 + 手指捏取空间 |
| `regulator` | LDO / DC-DC | 封装决定散热与占位 |
| `module` | WiFi / 蓝牙 / 电源模块 | 尺寸大，且常有天线净空要求 |
| `inductor` | 电感 | 高度受限时的硬约束 |
| `crystal` | 晶振 | 封装高度 |
| `display` | 显示屏 / 指示窗 | 视窗位置与高度 |

被动件（`resistor`/`capacitor`/`diode`/`led`/`fuse`/`bead`/`transistor`/`other`）不强制尺寸，
但 `lcsc` 必填、`package` 建议给。

## 检索纪律

### 1. 不截 Top N

穷尽分页，或明确说明覆盖范围。以 **C 号为主键去重**。

理由：默认排序质量差。实测"LDO 3.3V"前三条是 MOSFET、稳压二极管、非 LDO。
"取前 N 条交给 AI 判断"必然漏掉正确候选。

### 2. 查询词要具体

| 查询词 | 伪编号率 | 建议 |
|---|---|---|
| `轻触开关` | 8% | ✅ 好 |
| `LDO` | 16% | ✅ 好 |
| `按键` | **60%** | ❌ 太泛，换"轻触开关 贴片" |

**本地必须过滤 `^C99`** —— 社区库伪编号，不能下单。

### 3. 大页拉取 + 本地强过滤

```
search_components(keyword="轻触开关 贴片", page_size=50, spot_only=true, sort="price_asc")
→ 本地按 body_mm / height / package / 价格 / 库存过滤
→ 出候选表
```

绝不能把原始搜索结果直接交给 AI 判断。

### 4. 优先用官方筛选参数

`search_components` 支持：`package`、`spot_only`、`on_sale_only`、`price_from`/`price_to`、
`brand_origin`(domestic/international)、`sort`、`demand_number`。

**这比 EDA 的 `searchByProperties` 强**——后者的多属性组合筛选主路径 404（见 data-sources.md）。

### 5. 交叉验证关键参数

`paramList` 里的中文参数（如"安装方式:沉板""体长:6.5mm""开关高度:2.5mm"）是重要补充，
但**大量缺失**。关键尺寸必须回到图纸或 STEP 确认。

## 价格与库存纪律

### 快照时间戳

**价格库存是易变数据。** 必须记为带北京时间戳的快照，不表述成长期承诺。

```
价格快照 @ 2026-12-08 14:39 +08:00
```

`select.js` 的 `add` 会自动写 `snapshot` 字段。

### 采购量计算

```
向上取整后采购量 = CEILING(MAX(目标量, MOQ), 购买增量)
```

涉及字段：`minOrderQuantity`（起订）、`minWholeNumber`（整包）、`convesionRatio` / `theRatio`（转换比/购买增量）。

### 上料费判据

`smtLabel` 字段：**"SMT基础库"** vs **"SMT扩展库"**。扩展库有上料费。

注意：EDA 模糊搜索结果里 **Basic Part 实测 0 条**（150 条全是 Extended 或无分类），
所以上料费判断只能靠 `lcsc-mcp` 的 `smtLabel`，不能靠搜索结果分类。

### 交期

自营库存看 `stockStatus`。自营外渠道用 `get_more_channels`，返回 `deliveryTimeWayDays`。

## 三分候选表

每轮选型输出三档，每项带理由：

| 档 | 含义 |
|---|---|
| **全量候选** | 通过硬约束的全部候选 |
| **待核验候选** | 缺关键参数（高度/封装/3D），需补证据才能定 |
| **排除项** | 被约束排除的，**必须写明排除理由** |

建议标注（不替用户拍板）：

- **优先验证** — 参数最贴合，但需确认某项未知
- **均衡备选** — 参数略逊但供应更稳
- **供应风险** — 库存少 / 交期长 / 仅单一渠道

## 候选表格式

| 列 | 说明 |
|---|---|
| C 号 | 立创编号（主键） |
| 型号 (MPN) | 厂家型号 |
| 品牌 | |
| 封装 | 封装名（可能含 L/W/P/LS 编码） |
| 安装方式 | 贴板 / 沉板 / 立贴 / 卧贴 / 插装 |
| 本体 L×W (mm) | **不含焊盘** |
| 高度 Z (mm) | 来源标注：图纸 / STEP / paramList / 未获取 |
| 是否插拔件 | 是 → 必须给外伸长度 |
| 插拔后外伸 (mm) | 唇口外伸 / 卡体插入外伸 |
| 最低价 | ¥，带快照时间 |
| 阶梯价 | 前 3 档 |
| MOQ / 整包 | |
| 库存 | |
| SMT 库 | 基础库 / 扩展库 |
| 交期 | 自营现货 / N 个工作日 |
| 3D 模型 | 有 / 无 |
| 规格书 | 直链 |
| 备注 | 风险、待核验项 |

## 冻结字段（`select.js` 强制）

关键件必填（缺一即阻断）：

```
lcsc / mpn / package / mount / body_mm{l,w} / height_mm / source / snapshot
```

插拔件额外必填：

```
overhang_mm / plug_direction
```

### 数据来源 `source` 取值

| 值 | 含义 | 可信度 |
|---|---|---|
| `datasheet` | 供应商机械图纸 | 高 |
| `3d-step` | 3D 模型 | 高 |
| `measured` | 实物实测 | 高 |
| `lcsc-mcp` | 商城参数表 | 价格/参数可信，**机械尺寸不可信** |
| `eda-lib` | EDA 库 bbox | 低（可能是 fullBBox 含焊盘） |

**`source=lcsc-mcp` 且是关键件时，`select.js` 会警告**——机械尺寸必须另附图纸或 STEP。

## 选型流程

```
1. 明确约束（从 req.json 拿）：板框上限、限高、板厚、回流面、插拔方向
2. 检索：search_components 大页拉取 + 官方筛选参数
3. 本地过滤：C99 伪编号、尺寸超限、高度超限、库存为 0
4. 补证据：get_component_detail 拿 paramList / 阶梯价 / smtLabel
          get_datasheet_info 拿图纸 → 确认机械尺寸
5. 替代料：find_alternatives（关键件至少看一轮）
6. 渠道交期：get_more_channels（关键件或长交期件）
7. 出三分候选表 + 三档建议（不拍板）
8. 用户拍板 → select.js add 逐个录入
9. select.js check → 阻断项清零 → freeze
```

## 常见错误

| 错误 | 后果 | 防线 |
|---|---|---|
| 拿 fullBBox 当本体尺寸 | 唇口外伸算错 | 用 `body_mm`（不含焊盘），来源标 datasheet |
| 沉板型号与板厚不匹配 | 板子插不进卡槽 | `select.js` 拦 CB0.8/CB1.6 vs 板厚 |
| 插拔件没给外伸长度 | 嘴口被板料挡住 / 手指伸不进 | `select.js` 拦 `overhang_mm` |
| 选型时不管限高 | 装不进外壳 | `select.js` 比 `max_height_mm` |
| 混进 C99 伪编号 | 下不了单 | 本地过滤 `^C99` |
| 用 EDA 搜索判上料费 | 判断失效（Basic 实测 0 条） | 用 `lcsc-mcp` 的 `smtLabel` |
| 价格不带时间戳 | 报价过期被追责 | `snapshot` 字段强制 |
