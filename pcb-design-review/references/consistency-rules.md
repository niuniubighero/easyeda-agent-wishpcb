# 23 条一致性检查项的判据

## 坐标与单位口径

| 数据源 | 单位 | 原点 |
|---|---|---|
| `.epcb2` / `geometry` | **mil** | 文档绝对坐标 |
| `BOM.csv` 的 `X(mm)` / `Y(mm)` | **mm** | 板框原点 |
| `design.json` 的 `board.width/height` | **mil** | — |
| `layout.json` 的 `keepouts` | **mil** | 文档绝对坐标 |

换算：`1 mil = 0.0254 mm`。

**footprint 没有 `x`/`y` 字段，只有 `rect`。** 比对 BOM 坐标时用 rect 中心：

```
px = (rect.x1 + rect.x2) / 2 - outline.x1   → × 0.0254 → mm
py = (rect.y1 + rect.y2) / 2 - outline.y1   → × 0.0254 → mm
```

实测验证：除 J2（不对称封装，差 0.3mm）外，rect 中心与原始 `COMPONENT.x/y` 完全一致。

## R001 / R002 — 版本漂移

**R001**：同一 basename 在工程里出现多份且 sha256 不同。
按绝对路径去重后再比 —— `deliver` 在 `project` 内时同一文件会被两边各扫一次。

**R002**：交付包内文件 mtime 早于工程根目录同名文件 **且** sha 不同。

12-04 实例：
```
deliver_v3/布局审查_v3_1to1.svg  01:11  9230607d43cfa0b2
布局审查_v3_1to1.svg            01:29  d4144e1af39514c4   ← 纠错后的版本
```
根目录改对了，交付包没同步。**评审评的是错版。**

## R003 / R004 — 位号与料号

**R003**：BOM 位号集合必须等于 `design.json` 的 `parts[].id` 集合。

**R004**：BOM 的 LCSC 必须等于 `design.parts[].lcsc`，且关键件必须等于 `selection.lock.json` 冻结的 lcsc。
大小写不敏感比较。

12-04 实例：J1 BOM=C165948（贴板，12-05 已否掉）vs design=C2906290（沉板 CB1.6）。
SW1-3 BOM=C318938 vs design=C2681476（TS3425BA）。**采购直接买错 4 种关键件。**

## R005 — 贴装面

BOM 的"贴装面"列归一化后必须等于 PCB 实际 layer：

| BOM 取值 | 归一化 |
|---|---|
| `Top` / `front` / `正面` / `顶` | `front` |
| `Bottom` / `back` / `背面` / `底` | `back` |

**PCB 实际 layer 从 `COMPONENT.layerId` 读**：`1` = front，`2` = back。

12-04 实例：BOM 说 12 个器件在 Bottom，PCB 里 41 个 `layerId` 全是 1。
**不是提取 bug —— 用 eprj3 的 `parseRecord` 直读原始记录确认过。**

## R006 — 坐标（含整轴偏移识别）

逐轴判 `|dx| > 0.5mm || |dy| > 0.5mm` 即记入 mismatch。
**不许用"两轴都超才报"** —— 那会漏掉整轴系统性偏移。

然后算 dx / dy 的**中位数**：

| 中位数 | 判定 | 含义 |
|---|---|---|
| 接近 0，离散大 | 零星错件 | 个别器件坐标错 |
| 明显偏离（>0.5mm） | **整轴系统性偏移** | BOM 是旧板框的产物，或导出坐标系口径变了 |

12-04 实例：
```
dx 中位数  0.001 mm   ← X 轴完全对上
dy 中位数 -4.010 mm   ← Y 轴整体偏移
BOM 坐标跨度  8.5~41.1 × 2.3~27.7 mm
PCB 板框      44.958 × 37.998 mm
```
BOM 隐含板框约 41×28mm，PCB 实际 45×38mm。**BOM 是 45×30 旧版的产物。**
修法是重新导出 BOM，**逐个改坐标没有意义**。

## R007 — 文档残留被推翻的方案

关键词表（12-04/12-05 真实踩过的坑，不是通用词表）：

| 模式 | 为什么是错的 |
|---|---|
| `沉板缺口` / `沉板开槽` / `板边开槽` / `开槽深度` | 沉板 = 板子插进连接器卡槽，不是"在板边开个槽把连接器塞进去" |
| `沉板要底面开窗` / `底面开窗` | 沉板不需要底面开窗；板边插进卡槽，唇口外伸 |
| `缺口 N×N mm 要在客户端手工画` | 板框不需要开缺口；沉板件唇口本来就该伸出板边 |

12-04 实例：README L29 / L75 / L89 三处命中。**照旧文档干就重犯 12-05 那个概念错。**

## R008 — 文档板框尺寸

正则提取 README 里所有 `N × M mm`，与 `design.json` 的 `board.width/height` 换算值比。
容差 0.06mm，长宽互换也算匹配。只报 `a > 20 && b > 15` 的组合，避免把器件尺寸误当板框。

## R009 / R010 — 评审图标注

**位号识别用前缀白名单，不用宽松正则。**
`\b[A-Z]{1,3}\d{1,3}\b` 会把 `ESP32`、`TYPE-C`、`SOT-23` 全当成位号。

白名单：`U C R L D Q J SW S Y X TP H F K B E P M T V W Z LED CN CON ANT BTN KEY IND` + 1~3 位数字。
按 `[\s,;:()（）【】|/]+` 切 token 后整体匹配。

**R009** 双向查：
- 图上位号在 design.json / 选型锁里找不到 → 图与设计不同步
- 选型锁里的关键件在图上没有标注 → 关键件不可辨认

**R010**（warn）：图上没有任何插拔包络标注（`外伸|包络|插入|出线|手指|开孔`）。
12-04 的图没画包络，所以没人发现插头插不进。

## R011 — 布线完成度

`design.pcb.mode` 匹配 `/routed/i` 且 `tracks.length < nets.length * 0.5` → 报。
12-04 实例：`mode: "routed"` 但只有 5 段铜（全在天线/射频）+ 8 个 GND 过孔，41 个网络未布线。

## R012 — 1:1 纸样

匹配文件名：`纸样` / `paper` / `1to1` + `.svg|.pdf|.png`。
**没有文件 → error。有文件但没打印 → 人工确认项。**

## R013 — 冻结警告展示

`lock.frozenWarnings` 非空时必须原样展示在报告里。**带病冻结不许吞掉。**

## R014 — 关键件高度来源

`lock.items[]` 里 `critical: true` 的件：
- `height_mm` 为空 → error
- `source` 为空或匹配 `/estimat|guess|猜|估计/i` → error

EDA API（`ILIB_FootprintGeometry.model3DBBox` 实测返回 `null`）和 lcsc-mcp 都拿不到 3D 几何。
**猜的高度等于没有 Z 向检查。**

## R015 — 机械门禁未清零

`pkg.mechFindings` 里有 `level: 'error'` → warn。
**带错评审等于给错误背书。** 先回 `pcb-layout-rules` 修完。

## R016 — 缺交接工件

`design.json` / `selection.lock.json` / `req.json` 缺任一份 → error。
缺 design.json 回生成后端；缺 req / lock 回 `pcb-requirements`。

## R017–R023 — native-v2 证据与状态机

这些规则只在 `--native` 或工程存在 `.wishpcb/current.json` 时启用，避免把旧工程误判为原生交付。

| 代码 | 判据 |
|---|---|
| R017 | `DESIGN.md`、`BOM.csv`、`CHECKLIST.md` 三文档齐全 |
| R018 | 三文档声明的版本与 `design.json` / 交付包一致 |
| R019 | CHECKLIST 每个已勾选必检项引用 `.wishpcb/runs` 证据、pkg 哈希或人工签字；P1 必须入清单 |
| R020 | verdict 过期、状态非法、P0 未 verified、issue 状态跳转非法或同根因返工两轮未关闭 |
| R021 | `current.json` / `manifest.json` / 原始 exec 证据缺失或哈希不匹配 |
| R022 | 必跑 S3/S5 fresh verdict 缺失，或 reviewer 与 executor 相同 |
| R023 | 最终 `project.export` 证据缺失/陈旧，或 P1 未修复且无用户书面接受 |

## 误报边界

| 情况 | 会不会误报 |
|---|---|
| 干净项目（几何/料号/坐标/文档全部一致） | 实测 exit 0，无假阳性 |
| BOM 用绝对坐标、PCB 用相对板框原点 | 不误报 —— 已按板框原点归一 |
| BOM 坐标列大量为空 | 不误报 —— 分母用"实际比对了坐标的器件数" |
| 位号 `ESP32` / `TYPE-C` / `SOT-23` | 不误报 —— 前缀白名单 |
| 同一文件被 project 和 deliver 各扫一次 | 不误报 —— 按绝对路径去重 |
| 找不到 `.epcb2` | 不误报 —— 几何类检查跳过，`noLocalEvidence` 自动加"PCB 几何完全没读到"警告项 |
