# 数据源能力边界（2026-12-07 / 12-08 实测）

选型层能做什么、不能做什么，全部基于实机验证。**不要凭印象扩展能力。**

## 一、立创商城官方连接器 `lcsc-mcp`（首选）

已装、status=connected。**不要自己写抓取代码**——官方 MCP 覆盖了此前所有折腾过的方案。

### 工具清单

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `search_components` | 找料首选入口 | `keyword`(2-52字)、`package`、`spot_only`、`on_sale_only`、`price_from`/`price_to`、`brand_origin`(domestic/international)、`sort`、`page_no`、`page_size`(≤50)、`search_scope`(all/eci/mro)、`demand_number` |
| `get_component_detail` | 按 C 号查全字段 | `product_code` |
| `get_component_details_list` | 批量查 | `product_codes`（**一次最多 10 个**），返回 `missingProductCodes` / `failedProductCodes` |
| `get_more_channels` | 自营外渠道 | `product_code`、`limit`(≤50)。返回海外代购/立创订货，**带 `deliveryTimeWayDays` 交期** |
| `search_channel_products` | 按明确型号查渠道 | `model`（不支持模糊词） |
| `find_alternatives` | 替代料 | `product_code`、`limit`(≤99)。按 全部/国产/国际/同品牌 分组 |
| `match_components` | 批量匹配 | `querys`（≤200），每条返回最优 1 个 |
| `get_datasheet_info` | 规格书 | `product_code`。**`urlSign` 有时效，不要缓存** |
| `convert_product_code` | C 号 ↔ 商品 ID | 批量，≤100 |
| `create_bom` / `get_bom_progress` / `get_bom_page_url` / `get_spot_pre_order_url` | 配单下单 | 异步，用 `get_bom_progress` 轮询 |

### `search_components` 排序选项

`default` / `price_asc` / `price_desc` / `sales_desc` / `stock_desc` / `stock_asc`

**`default` 排序质量差。** 实测"LDO 3.3V"前三条是 MOSFET、稳压二极管、非 LDO；"TYPE-C 沉板"混进音频座和 USB-A。
正确做法：大页拉取 + 本地强过滤，**绝不能"取前 N 条交给 AI 判断"**。

### `get_component_detail` 实测字段（C2906290）

| 字段 | 值 / 说明 |
|---|---|
| `lowestPrice` | ¥0.2641 |
| `productPriceList[]` | ⚠️ **已裁剪**：2026-12-08 15:50 实测只剩 **1 条**（最大区间档 `5000+ → ¥0.2641`）。字段结构不变：`startPurchasedNumber` / `endPurchasedNumber` / `productPrice` / `minEncapsulationUnitPrice` |
| `productPriceDiscountList[]` | **带活动名+起止时间的折扣价**（如"12月\|年终钜惠，全场3折起" 2026-12-01~12-31） |
| `minOrderQuantity` / `minWholeNumber` | 起订 5 / 整包 1000 |
| `convesionRatio` / `theRatio` | 转换比 5 / 5 |
| `smtLabel` | **"SMT扩展库"** ← 上料费判据（基础库 vs 扩展库） |
| `stockStatus` | 充足 / 有货 |
| `stockNumber` / `smtStockNumber` | ❌ **已裁剪**，字段消失。12-08 早些时候记录的"51663 / SMT 51663"作废 |
| `recentlySalesCount` | 近期销量 |
| `paramList[]` | 结构化参数。TS3425BA 有 15 项（开关长度4.2/宽度3.2/高度2.5mm、250gf、3万次寿命） |
| `pdfFileDetailVO.urlSign` | 带签名 Datasheet 直链 |
| `fileTypeVOList` | Datasheet + 11 份 RoHS/REACH |
| `productCouponList` | 5 张券 |

> **裁剪说明（lcsc-agent SKILL.md 3.11 + 2026-12-08 实测）**：查询类接口已服务端裁剪库存数量与完整阶梯价，
> 且**禁止为凑阶梯补调其他接口**。`fetch-price.js` 因此如实写 `tiersComplete: false` / `stockQty: null`。
> 要完整阶梯只能人工访问 `productUrl`。**不许把单档渲染成阶梯，不许编库存数字。**

### 实测价格（2026-12-08 快照）

| C 号 | 型号 | 最低价 | 起订 | 整包 | 折扣价 | smtLabel |
|---|---|---|---|---|---|---|
| C2906290 | TYPE-C 16P **CB1.6** 073 | ¥0.2641 | 5 | 1000/圆盘 | ¥0.250895 | SMT扩展库 |
| C2906289 | TYPE-C 16P **CB0.8** 073 | ¥0.3304 | 5 | 1000/圆盘 | ¥0.31388 | SMT扩展库 |
| C2681476 | **TS3425BA** 按键 | ¥0.0897 | 20 | 3000/圆盘 | ¥0.085215 | SMT扩展库 |

`get_more_channels(C2906290)` 额外给 waldom 渠道：2000 起订、¥0.3839、**3-5 个工作日**。

### 选型检索实测

搜"轻触开关 贴片"（`spot_only=true` + `price_asc`）：1500 条 / 75 页。
最小尺寸档是 4.5×4.5×3.5~6.0mm、4×4×1.6~2.0mm、3×6×5mm。
**库里没有 3×4 规格**，最近档是 4×4 和 3×6。

## 二、EDA 库 API（`easyeda-cli` / `lceda-pro`）

客户端版本 **JLCEDA Pro 4.1.126.e878aa07**。

### `lib_Device` 全部 9 个方法（均 beta）

`create` / `delete` / `modify` / `get` / `copy` / `search` / `batchSearchDevices` / `searchByProperties` / `getByLcscIds`

### 模糊搜索 `lib_Device.search`（选型发现可用）

实测每页 50 条，三个查询共 150 条：

| 查询 | 真实C号 | C99伪编号 | Basic | Extended | 有3D |
|---|---|---|---|---|---|
| 轻触开关 | 46 | 4 | **0** | 41 | 39 |
| 按键 | 20 | **30** | **0** | 50 | 46 |
| LDO | 42 | 8 | **0** | 49 | 48 |

**三个坑：**

1. **伪编号率取决于查询词。** "按键"60% 是 C99 伪编号（社区库，不能下单）；"轻触开关""LDO"只有 8-16%。**本地必须过滤 `^C99`。**
2. **Basic Part 实测 0 条。** 150 条全是 Extended 或无分类——SMT 上料费判断在搜索结果里失效，要用 `lcsc-mcp` 的 `smtLabel`。
3. **`batchSearchDevices` 按关键字搜，搜不到 C 号**（实测返回空数组）。

**封装名里编码了尺寸**——选型阶段就能锁死 XY：

```
SW-SMD_4P-L4.5-W4.5-P3.00-LS6.8    → 本体 4.5×4.5，pitch 3.00，焊盘外沿 6.8
SOT-23-5_L2.9-W1.6-P0.95-LS2.8-BR  → 2.9×1.6，pitch 0.95
QFN-56_L7.0-W7.0-P0.40-TL-EP4.0    → 7×7，pitch 0.40
```

**高度在 description 里**（中文键值，正则能解），但大量缺失：
`开关高度:7.5mm` / `本体最大高度:2mm` / `安装方式:立贴` / `输出电压:3.3V;输出电流:1.2A`

### `searchByProperties` 主路径不可用（已定性）

**两次独立会话都报同一个错：**

```
[ERROR] json api /api/v5/components/searchByIds  Error: path 不存在
```

不是网络抖动——**本机客户端 4.1.126 下这个后端接口就是缺失的**。

后果（官方文档明确）：降级路径（`getByLcscIds`）**不参与 `classification`/`footprintName`/`symbolName`/`supplierFootprint` 过滤**，候选集更小，末页之外可能返回空。

| 用法 | 能不能靠 |
|---|---|
| 已知 C 号 → 反查器件详情 | ✅ 走 `getByLcscIds` |
| 多属性组合筛选（"沉板+16P+有3D"） | ❌ 主路径 404 |
| 按关键字模糊搜 | ✅ 但 C 号搜不到 |
| 库存 / 价格 | ❌ 没有 |

`ILIB_DevicePropertiesForSearch` 能精确搜的字段只有 8 个：name、value、symbolName、footprintName、supplierFootprint、supplierId、partNumber、partCode。**没有库存、没有价格、没有封装尺寸。**

### 机械几何：字段位存在，系统库填空

`ILIB_FootprintGeometry` 有五项：`bodyBBox`、`fullBBox`、**`courtyardBBox`**、**`model3DBBox`**、pads。

**实测 C2906290：`courtyardBBox: null`、`model3DBBox: null`**，只有 bodyBBox / fullBBox / 20 个 pads。

`lib_3DModel.get()` 只返回 libraryType/uuid/name/libraryUuid/classification/description，**零几何字段**。

#### ⚠️ bodyBBox vs fullBBox 口径（重要）

| | X (mil) | Y (mil) | 换算 |
|---|---|---|---|
| `bodyBBox` | −228.45 … 227.462 | −189.091 … 137.814 | **11.58 × 8.30 mm** |
| `fullBBox` | −240.945 … 240.945 | 同上 | **12.24 × 8.30 mm** |

**12.24 来自 fullBBox（含焊盘），8.30 来自 bodyBBox 的 Y 向。**
算"唇口外伸"如果拿 12.24 当本体前缘，**口径就错了**——本体前缘应看 bodyBBox 的 11.58mm。

`easyeda-eprj3` 的 D013/D014 也明确写着"是 bbox 旋转 AABB，不是真实 courtyard"。

## 三、机械尺寸（API 全部拿不到）

**这是选型层唯一的硬缺口。** 关键件的 `height_mm` / `body_mm` / `overhang_mm` 只能来自：

| 来源 | 可靠性 | 说明 |
|---|---|---|
| 供应商机械图纸 | 高 | `get_datasheet_info` 拿 PDF。重点看 `P.C.B. EDGE` ↔ `PRODUCT EDGE` 两条线 |
| 3D STEP 模型 | 高 | 最可靠，但需供应商提供 |
| `paramList` 中文参数 | 中 | 部分器件有"本体最大高度""开关高度"，**大量缺失** |
| 封装名字符串 | 中 | 编码了 L/W/P/LS，但不含高度 |
| 实物实测 | 高 | 1:1 纸样比对阶段做 |

**拿不到就标"未获取"，不许猜。** `select.js` 把缺 `height_mm` 记为阻断项是故意的。

### 沉板连接器判据（12-05 血泪教训）

**沉板 = 板子插进连接器的卡槽**，不是"在板边开个槽把连接器塞进去"。

判据是供应商图纸的 `P.C.B. EDGE` ↔ `PRODUCT EDGE` 两条线。C2906290（CB1.6 073）：信号焊盘排→PCB 边 **5.70mm**，→产品唇口 **6.50mm**，即板边插进连接器 5.70mm、**唇口外伸 0.80mm**。

三条硬检：

1. 板边在唇口内侧，**绝不允许有任何板料挡在嘴口前方**
2. 全部焊盘必须在板上（距板边 ≥20 mil）
3. 壳体夹住板子两面 → 连接器 XY 区域内**两面都不许有件**

**板厚必须匹配型号**：CB1.6 配 1.6mm 板，CB0.8 配 0.8mm 板。`select.js` 会拦这个。

## 四、已作废的方案（别再走）

| 方案 | 为什么作废 |
|---|---|
| curl 抓 `item.szlcsc.com` 的 `__NEXT_DATA__` | `lcsc-mcp` 字段更全，不需要自己维护抓取（**但注意官方 MCP 已裁剪库存数量与完整阶梯价**，别指望抓取能补齐——服务端裁剪不是接口差异） |
| lcsc.com 全球站抓美元价 | 同上，且人民币价 + SMT 库存状态官方 MCP 都有（库存只剩三档状态，无数量） |
| `jlc-erp` 的 `/material/smt/info` | 只覆盖 ERP 已建档物料；选型要查陌生 C 号。ERP 留着做库存/采购单 |
| `so.szlcsc.com` / `list.szlcsc.com` curl | WAF 挑战（4021 字节混淆 JS），拿不到数据 |
| WebFetch 抓商品页 | **HTML→markdown 会把 `<script>` 里的数据全丢**。这是 12-08 一度误判"拿不到价格"的原因 |

## 五、工具链注意

- `lceda-pro --owner` **不能接 `| head` 管道**（会把桥接带崩）。必须重定向到文件：`> bridge.log 2>&1`
- `lceda-pro stop` 返回 `stopping` 但进程不退，收尾用 `Stop-Process` 兜底
- `get_datasheet_info` 的 `urlSign` 有时效，要用直接取，别缓存
