---
name: pcb-layout-rules
description: >-
  PCB 布局阶段的机械、电气与美观规则门禁。在布局/布线/铺铜之后、交付之前，检查生成后端 DRC
  结构上抓不到的那一半：Z 向干涉与限高、双面管控、插拔包络、沉板连接器结构、禁布区、板厚匹配、
  装配顺序、关键件尺寸一致性、焊盘板边间距；native-v2 还消费 pcb-exec 的原始证据，检查 SCH/PCB DRC、
  网表差异、真实铜拓扑、过孔环距、覆铜读回、原理图分区/文本、丝印与接口标识。
  输入是 .epcb2/.eprj3、selection.lock.json、可选 layout.json，以及 .wishpcb/runs/<run-id>/exec 证据。
  当用户说"布局对不对""检查布局""机械干涉""电气验收""美观检查""丝印压焊盘""覆铜有没有真的填上"
  "USB-C 底下能不能放东西""限高够不够""单面回流背面有没有件""装配顺序有没有问题"
  （英文：check PCB layout, mechanical clearance, electrical acceptance, aesthetic lint）时使用。
  本 skill 只做门禁，不写工程、不布线、不铺铜、不改 design.json 几何。
metadata:
  version: "0.6.0"
---

# PCB 机械 / 电气 / 美观规则门禁

**DRC 通过 ≠ 布局合格。几何不重叠 ≠ 物理上成立。**

本 skill 存在的唯一理由：`easyeda-eprj3` 的 DRC 有 D013/D014，但它们判的是
**PART BBOX 旋转后的 AABB**（eprj3 源码自己注释 `courtyard proxy`）。
12-04 ESP32-S3 项目崩盘的全部错误都落在它抓不到的地方：

| 12-04 的错误 | eprj3 为什么抓不到 |
|---|---|
| 沉板概念错（把 1.6mm 当开槽深度） | 没有沉板语义 |
| 唇口外伸 0.002mm，文档声称 0.80mm | D014 只判"本体是否出板"，出板反而是沉板该有的状态 |
| `height()` 是死代码 | **Z 向零覆盖** |
| USB-C 正下方塞 SD 卡座 | D013 只判同面 bbox 重叠，跨面投影区不判 |
| J2 壳焊盘贴板边 | 旧检查器 `if a in ('J1','J2'): continue` 跳过接口件 |
| 排针与 SD 座背面引脚仅 0.45mm | 卡包络只测 back 面，漏了通孔件背面引脚 |

## 我做什么 / 不做什么

| 做 | 不做（交给谁） |
|---|---|
| 机械干涉、Z 向、双面、包络、沉板、禁布、装配顺序门禁（M001–M016） | 原生写入、备份、DRC/铜/覆铜读回 → `pcb-exec` |
| 原生证据驱动的电气验收（E001–E010） | 改坐标、改板框、布线、铺铜 → 生成后端 / `pcb-exec` |
| 原理图与 PCB 美观硬错误（A001–A008） | 需求采集、选型 → `pcb-requirements` |
| 复用 eprj3 的 `drc.pcbGeometry()` 提取机械几何 | 独立评审报告、verdict/ledger、三文档同步 → `pcb-design-review` |
| 报"本地无证据、必须人工验证"的项 | 能不能打样 → **用户** |

**不重写第三份几何代码。** 直接 `require` eprj3 的 `scripts/lib/drc.js` 和 `eprj3.js`，
只在外层补三个它没给的字段（通孔标记 `hasThru`、焊盘 `thru` 层、统一的 copper 形状）。

## 用法

```bash
SKILLS=${SKILLS:-~/.workbuddy/skills}    # 换成你的 skills 根：~/.claude/skills / ~/.codex/skills 等
S=$SKILLS/pcb-layout-rules/scripts
PCB=<工程>/pcb/PCB1.epcb2     # 或 .eprj3（自动找同目录 pcb/*.epcb2）

node $S/mech.js check --pcb "$PCB" --lock selection.lock.json [--layout layout.json] [--native] [--json]
node $S/mech.js rules          # 16 条机械检查项清单
node $S/mech.js explain M007   # 某条的判据与修法

node $S/electrical.js check --project <工程> [--evidence <runDir>] [--design design.json] [--stage S3] [--json]
node $S/electrical.js rules  # E001–E010

node $S/aesthetics.js check --project <工程> [--evidence <runDir>] [--design design.json] [--constraints constraints.json] [--json]
node $S/aesthetics.js rules  # A001–A008
```

`--layout` 可选，提供 `keepouts`、`assembly_order`、`clocks`、`power_requirements` 与 `measurements`。
`--native` 启用 M013–M016：插拔包络、时钟、天线净空和电源策略必须有实测/冻结证据，缺证据不得通过。
P3.11 起 `mech.js check --native --evidence <runDir>` 消费 `exec/mech-measurements.json`：
**M013 的本体轮廓来自元件外形层 `COMPONENT_SHAPE=48`**（不是含丝印的 Component 摘要 bbox），
外伸量/板边间距按 mm 判定（1mil=0.0254mm），缺实测仍阻断；**M014 的网络长度只有
`getNetLength` 的铜段总长上界，上界达标不得放行**；**M016 回路面积无接口、去耦中心距只是参考**，
全部保持 fail-closed 并进入「本地无证据、必须人工验证」清单。legacy 模式不读该证据，行为不变。
电气与美观门禁只读 `.wishpcb/runs/<run-id>/exec/`，不启动客户端。

## 16 条机械检查项

每条带 `constraint_level`，对应 `pcb-placement` 的四级约束模型：机械维度全部是 **L0 冻结**
（物理世界与产品定义决定，违反 = 候选作废，不许放宽、不许问人），只有 M012 是 L3（美观偏好，只进评分）。

| 代码 | 级别 | 约束层级 | 检查什么 | 12-04 对应错误 |
|---|---|---|---|---|
| **M001** | error | L0 | 板框超 `req.json` 的硬上限 | — |
| **M002** | error | L0 | 器件本体超板框（沉板件除外，交给 M007） | — |
| **M003** | error | L0 | 焊盘距板边 < 20mil。**按焊盘算，接口件不跳过** | 旧检查器跳过 J1/J2 |
| **M004** | error | L0 | Z 向：超限高 / 同面 XY 叠放 | `height()` 死代码 |
| **M005** | error | L0 | 单面回流背面有件；插拔件投影区两面有件；lock 的 side 与实际 layer 漂移 | USB-C 底下塞 SD |
| **M006** | error | L0 | 插拔包络（外伸/手指空间）被占 | 卡包络只测 back 面 |
| **M007** | error | L0 | 沉板结构：唇口未伸出板边 / XY 区内两面有件 | 唇口外伸 0.002mm |
| **M008** | error | L0 | 禁布区（天线/结构凸台）内有件或走铜 | — |
| **M009** | error | L0 | 沉板型号与板厚不匹配（CB1.6↔1.6 / CB0.8↔0.8） | 12-05 选型险报废 |
| **M010** | error | L0 | 关键件尺寸与选型锁不一致 / 锁里有但 PCB 上没有 | — |
| **M011** | error | L0 | 装配顺序矛盾（通孔件标最后手焊但要求单面回流） | — |
| **M012** | warn | L3 | 竖向长条板连接器不在长边 | — |
| **M013** | error | L0 | native：插拔包络/板边实测间距与冻结数据不符或缺失；本体轮廓只认元件外形层 48，证据须 `semantics=measured` + 权威 source + 非退化 bbox | 文档外伸量与实物不符；本体高度无接口（Z 向仍靠冻结值） |
| **M014** | error | L1 | 时钟路径长度、参考层、参考地焊盘不满足冻结约束；`getNetLength` 只是铜段总长**上界**，上界达标不得放行 | 源→汇权威长度需已配置焊盘对组；参考平面完整性未实现 |
| **M015** | error | L0 | `kind=antenna` 的天线净空区被器件、铜或其它对象侵入 | — |
| **M016** | error | L1 | 电源回路面积、反馈布线、去耦距离缺测量或超限 | 回路面积无接口（不可行）；反馈只有上界；去耦中心距 ≤ 走线长度，只作参考不放行 |

电气 E001–E010 见 [`references/electrical-rules.md`](references/electrical-rules.md)。
美观 A001–A008 见 [`references/aesthetic-rules.md`](references/aesthetic-rules.md)。
其中 **A005 按铜件真实外形边界判板边间距**（pad 三级外形来源、via 按 `diameter/2` 外扩、
line 按 `width/2` 外扩两端点包围盒；arc 因无几何证据**不判**，只在 `notes` 里如实记
`not-covered`），外形/`diameter`/`width` 缺失一律判「无法判定」并阻断，**不退回中心点、
不把 null 当 0**；A006 在丝印有项而 `exec/copper.json` 缺失或 `pads` 非数组时报「缺铜证据」
阻断；A007 对 `layer` 未知的丝印项报「层未获取」阻断，不默认当顶层放行。
**A003 消费 `exec/sch-texts.json`（schema `pcb-exec/sch-texts/1`）的真实文本 bbox 与图页边界**：
重叠用真实 bbox + 空间网格两两判定，裁切用 `componentType='sheet'` 图框的真实 bbox；
bbox 缺失/退化、图页边界未获取、文本证据只覆盖部分图页，一律判「无法判定」并阻断，
**不按字数×字号估算文本宽高、不用固定图纸尺寸猜原点**；单位是 0.01inch（1 单位 = 10mil），
不与 PCB 的 mil 混用；无 schema 的旧文件保持既有兼容消费。

## 工作流程

### 第 0 步：前提

```bash
# 选型锁必须已冻结
node $SKILLS/pcb-requirements/scripts/select.js freeze --lock selection.lock.json
```

`mech.js` 会拒绝未冻结的锁。**尺寸来源必须先冻结，否则机械检查没有基准。**

### 第 1 步：跑门禁

```bash
node $S/mech.js check --pcb "$PCB" --lock selection.lock.json
```

exit 1 = 有阻断项，不许交付。

### 第 2 步：逐条修

每条 finding 带 `fix` 与 `constraint_level` 字段。**这一层没有人工确认点** —— L0 违反就是候选作废，不问人。

- **改布局**（M002–M008、M011、M012）→ 回 `pcb-placement` 重新生成候选并评分（不是手工拖坐标），选定后重建再跑
- **改约束**（M001/M009/M010）→ 这些是 L0 冻结项，**不许为过门禁放宽**。确实要改产品定义（板框上限、板厚、回流面）才回 S1 重走人确认

**不许为了过门禁放宽约束。** 把 `max_size_mm` 改大来消 M001 是自欺。

### 第 3 步：写 layout.json（可选但推荐）

```json
{
  "keepouts": [
    { "name": "天线净空区", "x1": 1650, "y1": 0, "x2": 1770, "y2": 400, "side": "both" }
  ],
  "assembly_order": [
    { "ref": "J3", "when": "最后手焊", "note": "排针通孔件，回流后手焊" }
  ]
}
```

坐标单位 mil，与 PCB 文档一致。

### 第 4 步：交接

机械门禁通过 **不等于** 可以打样。还差：

1. native-v2 的电气验收：`electrical.js check`
2. native-v2 的美观门禁：`aesthetics.js check`
3. `pcb-design-review` 的独立评审与三文档同步
4. **1:1 纸样比对** —— 唯一真正独立于执行者的物理验证，不许省

## 硬规则（不可协商）

1. **选型锁未冻结不许跑门禁。** 没有尺寸基准的机械检查是空转。
2. **exit 1 不许交付。**
3. **不许为过门禁放宽约束。** 机械项全部是 L0 冻结层级：违反 = 候选作废，由 `pcb-placement` 处置，不问人。改 `max_size_mm`/限高/回流面属于改产品定义，只能回 S1 重走人确认 —— 不是门禁的解决路径。
4. **沉板连接器必须唇口伸出板边。** 完全在板内 = 插头插不进（M007）。
5. **插拔件投影区两面都不许有件。** 壳体夹住板子两面（M005/M007）。
6. **接口件焊盘间距不许跳过。** 12-04 就是这么漏的（M003）。
7. **机械门禁通过 ≠ 可以打样。** 还要过电气 DRC + 独立评审 + 1:1 纸样。

## 沉板连接器判据（M007）

**沉板 = 板子插进连接器的卡槽**，不是"在板边开个槽把连接器塞进去"。

判据是供应商图纸的 `P.C.B. EDGE` ↔ `PRODUCT EDGE` 两条线。C2906290（CB1.6 073）：
信号焊盘排→PCB 边 **5.70mm**，→产品唇口 **6.50mm**，即板边插进连接器 5.70mm、
**唇口外伸 0.80mm**。

三条硬检：

1. **板边在唇口内侧**，绝不允许有任何板料挡在嘴口前方
2. **全部焊盘必须在板上**（距板边 ≥20mil）→ M003 覆盖
3. **壳体夹住板子两面** → 连接器 XY 区域内两面都不许有件 → M005/M007 覆盖

**板厚必须匹配型号**：CB1.6 配 1.6mm 板，CB0.8 配 0.8mm 板 → M009 覆盖。

## 常见错误

| 症状 | 原因 | 处置 |
|---|---|---|
| `选型锁未冻结` | 没跑 `select.js freeze` | 回 pcb-requirements 冻结 |
| `找不到 easyeda-eprj3 的 scripts/lib` | 路径不对 | 设 `EPRJ3_LIB` 环境变量 |
| `--pcb` 给了 `.eprj3` 但报没有 `.epcb2` | 工程清单不含几何 | 用 `--pcb` 直接指 `pcb/PCB1.epcb2` |
| M007 报"完全在板内" | 沉板件被当贴板件放了 | 按图纸 `P.C.B. EDGE` ↔ `PRODUCT EDGE` 重新定位 |
| M005 报 side 漂移 | lock 声明与实际布局不一致 | 确认哪个对，改 lock 或改布局 |
| M003 报接口件焊盘 | 真实问题，不是误报 | 内移到 ≥20mil |

## 参考文档

- `references/mech-rules.md` — 机械检查项的完整判据、坐标口径、修复方向
- `references/electrical-rules.md` — E001–E010 电气验收判据与证据要求
- `references/aesthetic-rules.md` — A001–A008 美观硬错误与风格警告边界
- `references/eprj3-gaps.md` — eprj3 DRC 的覆盖边界实测（哪些它管、哪些不管）

## 回归测试

```bash
node $SKILLS/pcb-layout-rules/tests/run.js
node $SKILLS/pcb-flow/tests/all.js mech
```

M001–M016 每条都有"该抓的抓住"和"不该误报的不报"两类用例；E001–E010 与 A001–A008 也各有正反 fixture。基准板必须 exit 0（基准不干净，后面所有"抓到了"都不可信）。

fixture 用合成 `.epcb2`（`pcb-flow/tests/lib/fixtures.js` 的 `epcb2()`），每个违规都是手工摆出来的。**生成器的文档顺序有讲究**：所有 `COMPONENT`/`ATTR` 必须留在 PCB 文档内，之后才开 `FOOTPRINT` 文档 —— 把 FOOTPRINT 文档紧跟每个器件的 ATTR 之后写，第二个器件的 COMPONENT 会落进上一个 FOOTPRINT 文档，`pcbGeometry` 只解析出 1 个 footprint，所有"额外器件"的违规用例会静默变成空断言。
