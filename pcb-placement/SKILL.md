---
name: pcb-placement
description: >-
  PCB 布局的**候选生成与评分**层。输入是 pcb-requirements 的 req.json / selection.lock.json、
  客户端 dump 出来的铜皮（pcb-dump.json）与一份基准布局（pcb-place.json 或 design.json 的 pcb.place），
  输出是：四级约束（constraints.json，L0 冻结 / L1 功能电气 / L2 可布性 / L3 美观）、
  N 个布局候选、字典序评分排名、以及**把布线失败翻译成的布局修改提案**。
  当用户说"布局多出几版""这个布局能不能布通""布线失败要不要挪器件""为什么一直死磕布局"
  "哪些器件不能动""布局优先级怎么排""生成布局候选""评估布局"（英文：generate placement
  candidates, score placement, placement proposals from routing failures）时使用。
  本 skill 不画原理图、不布线、不铺铜、不改 design.json —— 坐标落盘由 easyeda-eprj3 完成，
  布线由 route.py / 客户端引擎完成。
metadata:
  version: "0.5.1"
---

# PCB 布局候选与评分

**布局定死之后，布线参数调到极限也救不回来。**

本 skill 存在的唯一理由：12-10 那块空气质检仪，七轮全量重布（失败网络 13→8→11→8→10→9→13），
调 CLEAR / VIA_COST / 排序方向全部无效，**布局一次没动**。最后接受 7 个网络人工补线，
而这 7 个网络的根因是 0.4mm 连接器引脚唯一出口被堵 —— 连接器转 90° 或平移 0.3mm 就全通。
系统里没有任何机制会提出这件事，本 skill 就是那个机制。

## 我做什么 / 不做什么

| 做 | 不做（交给谁） |
|---|---|
| 四级约束的校验与从需求派生 | 需求采集、选型冻结 → `pcb-requirements` |
| 在 L0 允许范围内生成 N 个布局候选 | 坐标真正落进工程 → `easyeda-eprj3` 的 `pcb.place` |
| 秒级可布性评分 + 字典序排名 | 真布线验证 → `route.py` + `drc_full.py`（本层只排不验） |
| 布线失败 → 布局修改提案 | 布线本身、铺铜 → `route.py` / 客户端引擎 |
| 候选落板后的预测复核（verify） | 机械干涉门禁 → `pcb-layout-rules`（M001–M012 是 L0 判据） |
| 跨交付物一致性 → `pcb-design-review` |

## 优先级模型（写死，不许调换）

| 级别 | 含义 | 违反后果 | 例子 |
|---|---|---|---|
| **L0 冻结** | 物理世界与产品定义决定，不可动 | **候选作废**，不许放宽、不许自动妥协 | 屏接口必须在正面、气体传感器必须在背面、按键在板边、Type-C 在凹槽且开口对外、板框/限高/安装孔 |
| **L1 功能电气** | 功能与电气性能 | 罚分，**排在可布性之前** | 去耦紧贴电源脚、晶振紧贴主控、热源隔离、RF 净空 |
| **L2 可布性** | 好不好布线 | 评分项 | 引脚出口方向、线长、密度、长网络（切平面风险） |
| **L3 美观** | 看着顺不顺 | 最后才看 | 栅格对齐、成行成列、朝向一致、疏密均匀 |

选优用**字典序**，不用加权求和 —— 一个烂权重会把硬失败平均掉。

**L0 必须由人确认。** 每条 L0 要有 `source`（出处）和 `confirmed_by`（谁确认的）。
派生出来的草案一律 `confirmed_by: null`，`constraints check` 会报 C003 拦下。
人只在初定义参与，但初定义必须真的被确认过 —— Agent 不许自己确认 L0。

**`electrical` 不是布局约束。** `constraints derive` 会把 `req.json` 的
`electrical_rules.via_annular_min_mil` / `pad_annular_min_mil`（非空时）原样传播成
`electrical.viaAnnularMin` / `electrical.padAnnularMin`，二者都是
`{ value, unit:"mil", source, evidence, confirmed_by }`，`confirmed_by` 共用 req 里的同一字段。
本层只校验结构（via：C033 缺人确认 / C034 值或来源非法；pad：C035 / C036），
不参与候选生成与评分 —— 消费方是 `pcb-layout-rules` 的 `electrical.js`
（E006 过孔环距、E010 通孔焊盘环距）。字段含义见 `references/constraints-schema.md`。

## dump 输入格式（legacy 与 native）

`--dump` 接受两种结构，`loadModel` 自动识别：

| | legacy dump | native dump（`pcb-exec`） |
|---|---|---|
| 识别方式 | 无 `schema`，`pads` 是 **id→对象** 的表 | `schema` 为 `pcb-exec/pcb-dump/1` 或 `pcb-exec/copper/1`，`pads` 是**数组** |
| 器件 | `components[].ref` / `rot` / `footprint.name` / `pads:[padId]` | `components[].ref`(=`designator`) / `rot`(=`rotation`) / `footprintName` / `padIds` |
| 焊盘 | `pads[id].pad=['RECT',w,h,ang]`、`hole` 是数值 | `pads[].padShape` / `shapeWidth` / `shapeHeight` / `hole`（元组）/ `holeDiameter` / `mount` / `bbox` / `componentId` |
| 通孔判定 | `hole` 非空 → 两面 | **只认 `mount`**（`through-hole` → 两面）；`mount` 由客户端 `getState_Hole()` 是否为 null 决定，不看 layer |
| 单位 | `units`（缺省按 mil） | `units:'mil'`（缺省也按 mil，并在模型上标 `unitsAssumed`） |

归属只认客户端给的权威字段：`components[].padIds` 优先，其次按 `pads[].componentId` 反查，
两者都用 **Map 做 O(1)/O(n)** 查表。**不用坐标邻近、不用 designator 猜、不用 `getState_Pads()`** ——
后者实测返回截断短 ID（`"e7"`/`"e8"`），对不回 20 位焊盘图元 ID。

以下情况 `loadModel` **硬失败**（抛错 → 调用方非零退出 → `pcb-flow` 报 F018），绝不静默返回 0 个焊盘：

- `pads` 是数组但 `schema` 不被识别，或 `schema` 是未知的 `pcb-exec/*`
- `components` 非空但转换后 `pads` 为 0（归属映射失效）
- 器件缺 `designator`/`ref`、缺 `x`/`y`、缺 `rotation`/`rot`
- 器件没有任何归属焊盘（`padIds` 空且没有 pad 的 `componentId` 指向它）
- `padIds` 指向的焊盘在 `pads` 里找不到；焊盘缺 `componentId` 或指向不存在的器件
- 焊盘 `mount='unknown'`（**不得默认当 SMD**）
- `shapeSupported=false`（如 POLYGON 外形），或存在影响几何的 `getError`
  （`getState_Pad` / `getState_Hole` / `getState_X` / `getState_Y` / `getState_Rotation` /
  `getState_Layer` / `getState_PadNumber` / `getState_PrimitiveId`）
- 缺 `shapeWidth` / `shapeHeight`（或非正数）、缺 `x`/`y`/`rotation`/`number`；
  通孔焊盘缺有效 `holeDiameter`（`null`/`0`/负数都不行）

非几何类 `getError`（如 `getState_Metallization`）不阻断建模。legacy dump 的行为一字未改；
`toDump` 仍输出 legacy 格式（`units:'mil'`、`pads` 为 id→对象表、`pad:['RECT',w,h,0]`、`hole` 为数值），
`route.py` / `drc_full.py` 的真布线验证不受影响。

字段契约与真机采样见 `references/dump-formats.md`。

## 用法

```bash
SKILLS=${SKILLS:-~/.workbuddy/skills}
S=$SKILLS/pcb-placement/scripts

# 1. 从需求派生约束草案（文本 keepout 会进 unparsed，必须结构化）
node $S/placement.js constraints derive --req req.json --out constraints.json
node $S/placement.js constraints check --constraints constraints.json --json

# 2. 生成候选（冻结器件永不动；底面器件只平移）
node $S/placement.js candidates --place pcb-place.json --dump pcb-dump.json \
  --constraints constraints.json --n 8 --seed 1 --out layout

# 3. 评分排名（秒级代理指标，不跑真布线）
node $S/placement.js score --dir layout --dump pcb-dump.json \
  --constraints constraints.json --lock selection.lock.json

# 4. 布线失败 → 布局提案
node $S/placement.js propose --dump pcb-dump.json --constraints constraints.json \
  --fails route-fails.txt --drc drc-full.txt --out proposals.json

# 5. 候选落板后复核（预测 vs 客户端重新 dump 的铜皮）
node $S/placement.js verify --meta layout/layout_v03/meta.json \
  --dump pcb-dump.json --new-dump pcb-dump-after.json

node $S/placement.js rules
node $S/placement.js explain C003
```

## 检查项

| 代码 | 级别 | 查什么 |
|---|---|---|
| **C001** | error | constraints 结构/字段非法 |
| **C002** | error | kind 不在该级别允许表内 |
| **C003** | error | L0 缺 `confirmed_by` —— Agent 不许自己确认 |
| **C004** | error | L0 缺 `source` —— 追不到出处 |
| **C005** | error | 还有自然语言约束没结构化（12-09 那块板的 keepouts 全是文本） |
| **C006** | error | L0 内部冲突（同一器件锁到两个面 / 两个互斥位置） |
| **C007** | error | L0 指向的器件在布局里不存在 |
| **C008** | warn | 限高无法判定（没给选型锁） |
| **C010/C011** | error/warn | 板框缺失 / 板框是假定值 |
| **C013** | warn | 常见硬约束类别一条都没有，点名问人 |
| **C020** | error | 焊盘铜皮出板或离板边不足 |
| **C021** | error | 焊盘落在禁布区 |
| **C022** | error | 焊盘侵入安装孔禁件圈 |
| **C023** | error | 器件超限高 |
| **C024** | error | 器件所在面与 L0 冻结面不符 |
| **C025/C026** | error | 偏离 L0 冻结位置 / 朝向 |
| **C027/C028** | error | 必须在板边的器件离板边太远 / 开口方向不在允许集合内 |
| **C030–C032** | warn/penalty | L1 贴近与隔离要求 |
| **C033** | error | `electrical.viaAnnularMin` 缺 `confirmed_by` —— 显式阈值必须由人确认 |
| **C034** | error | `electrical.viaAnnularMin` 的 value/unit/source/evidence 非法（含 `null`、`0`、`agent-guess`） |
| **C035** | error | `electrical.padAnnularMin` 缺 `confirmed_by` —— 通孔焊盘环距阈值必须由人确认 |
| **C036** | error | `electrical.padAnnularMin` 的 value/unit/source/evidence 非法（含 `null`、`0`、`agent-guess`） |
| **C040/C041** | error | 一个候选都没生成 / 所有候选都违反 L0 |
| **C050** | error | 候选落板后预测与实际铜皮不一致 |
| **P000** | warn | 没有任何可执行布局提案 —— 失败归因不在布局 |
| **P001** | warn | 某器件有失败但没有任何布局动作能改善 |
| **P002** | info | VIA-CROWD 属于布线器参数，不是布局问题 |
| **P003** | warn | 平面被切出孤岛，先看层分配再谈布局 |
| **P005** | warn | 失败记录对不回焊盘，不能作为布局依据 |

## 工作流程

### 第 0 步：前提

```bash
node $SKILLS/pcb-requirements/scripts/select.js freeze --lock selection.lock.json
```

没有冻结的锁就没有 `height_mm`，限高判不了（C008）。

### 第 1 步：把需求变成机器可判的约束

`constraints derive` 只做**草案**。逐条把 `unparsed` 里的文本改写成条目，例如：

| 文本 | 改写 |
|---|---|
| "Type-C 沉板 U 形槽：x 21.03~30.27、y 0~5.70，槽内禁器件与走线" | `{"kind":"keepout","geometry":{"x1":21.03,"y1":0,"x2":30.27,"y2":5.70},"side":"both"}` + `{"kind":"opening_outward","ref":"J1","edge":"y1","max_offset_mm":1.5,"rot_allowed":[0,180]}` |
| "气体传感器必须在背面" | `{"kind":"side_fixed","ref":"U3","side":"bottom","category":"sensor"}` |
| "按键必须在板边" | `{"kind":"edge_fixed","ref":"SW1","edge":"x1","max_offset_mm":1.5,"category":"button"}` |

改完把每条 L0 念给用户听，用户回"确认"后写 `confirmed_by`。**不许自己填。**

### 第 2 步：多候选 + 评分

`candidates` 在 L0 允许范围内随机变异（旋转 / 平移 / 交换），L0 违规的候选直接丢弃。
`score` 用秒级代理指标排序，**不跑真布线**：

- `blocked_pads`：8 个方向全堵的带网络焊盘数 —— 直接预测 `ESCAPE-BLOCKED`
- `mean_free`：平均可用出口方向数
- `hpwl` / `long_nets`：线长与长网络（切平面风险）
- `density_max`：最挤的分桶

对 Top-K 才跑真布线（`route.py` + `drc_full.py` 三指标：违规数 / 未连通数 / **平面岛数**）。
**布线器自报的连通不可信，必须用独立检查器复核** —— 12-10 的教训。

```bash
node $S/placement.js score --dir layout --dump pcb-dump.json \
  --constraints constraints.json --lock selection.lock.json \
  --python <python.exe> --route-py route.py --drc-py drc_full.py --topk 3
```

真布线三指标字典序**前置于**几何 key（真结果永远压过几何预测）。规则：

- 外部依赖显式给路径（`--python/--route-py/--drc-py`），不猜环境；缺任何一个就不跑真布线，退回纯几何排名。
- 每个候选在 `layout/routecheck/<id>/` 独立工作目录跑：写预测 dump → route → drc，互不污染，日志留档（`route.log`/`drc.log`）。
- 验证执行失败报 C060（warn），该候选排在所有验证过的候选之后 —— 失败不冒充结果。
- Top-K 全部失败报 C061（error）阻断：**不许拿纯几何分当验证结论**。
- `drc_full.py` 有违规时 exit 1 但 stdout 完整，解析照做；输出格式变了报 parseError，绝不给假 0。

### 第 3 步：布线失败必须先出提案

布线失败时**先跑 `propose`，再考虑调布线器参数**。提案来源有两条：
本层自己的几何预测（主来源）+ 布线器日志（只当证据）。

| 布线信号 | 提案 |
|---|---|
| 同一器件多个引脚 `ESCAPE-BLOCKED` | 旋转该器件（仅顶面） |
| 贴板边 + `no via site within reach` | 内移 0.5mm |
| 失败集中在一个细间距连接器 | 加留铜环（半径按 pitch 反推） |
| `VIA-CROWD` | **不是布局问题**，调 `VIA_MIN_PITCH` |
| 平面孤岛 | **先看层分配**，别靠挪器件 |

被 L0 冻结的器件不许挪/转；但**冻结的细间距器件（pitch ≤0.65mm）出口被堵时必须给
`keepout_ring` 提案**（留铜环不动器件本体，L0 安全，标 `frozen:true`）—— 12-10 的
J2/U1 正是这种情况，7 轮重布死磕布线器参数，系统从没提出过这个动作。
其余冻结器件提案标 `l0_safe:false` 并说明原因，由上层丢弃。

### 第 4 步：落板后复核

预测只用于排序。候选真正落进工程后，重新 dump 铜皮跑 `verify`：
预测与实际偏差超过容差就报 C050。**以实际 dump 为准，不许拿预测当既成事实。**

## 硬规则（不可协商）

1. **L0 必须有人确认。** 派生不是确认，`confirmed_by` 不许 Agent 自己填。
2. **L0 违反 = 候选作废。** 不许为过门禁放宽 L0（沿用 pcb-layout-rules 硬规则第 3 条）。
3. **冻结器件永不动。** 屏接口 / 气体传感器 / 按键 / 对外接口 / 天线 —— 生成候选时排除。
4. **底面器件只平移，不预测旋转。** 底面镜像约定不在本层猜；要转就客户端转一次再重新 dump + `verify`。
5. **失败归因不在布局时，不许为了改布局而改布局。** 报 P000/P002/P003，并说清该找谁。
6. **预测不等于事实。** 落板后必须 `verify`。
7. **选优用字典序。** 不许加权求和。

## 常见错误

| 症状 | 原因 | 处置 |
|---|---|---|
| `C005` 报一堆文本 | 需求里的 keepout 还是自然语言 | 逐条改写成 `keepout` / `side_fixed` / `edge_fixed` / `opening_outward` |
| `C003` 拦下所有 L0 | 直接用 derive 的草案开跑 | 念给用户听，拿到确认再写 `confirmed_by` |
| `C040` 一个候选都没有 | L0 把所有器件都冻住了 | 核对 L0 范围；`--step` / `--n` 加大 |
| 提案全是 `rejected` | 相关器件都被 L0 冻结 | 这是正确结果 —— 说明该找结构或需求，不是挪器件 |
| `C050` 预测与实际不符 | 底面旋转 / 镜像约定差异 | 以 dump 为准；底面改动走"客户端改 → 重新 dump → verify" |
| `blocked_pads` 为 0 但布线仍失败 | 拥塞或顺序问题，不是出口问题 | 回去调布线器（排序 / 层分配 / VIA_COST），别改布局 |

## 参考文档

- `references/constraints-schema.md` — 四级约束的字段、kind 允许表、裁决规则
- `references/dump-formats.md` — `--dump` 的两种输入格式（legacy 与 `pcb-exec` native）、
  字段映射表、器件↔焊盘归属的权威来源（为什么不能用 `getState_Pads()`）、
  硬失败清单，以及 `toDump` 仍输出 legacy 格式的原因

## 回归测试

```bash
node $SKILLS/pcb-placement/tests/run.js
```

64 个用例，全部用合成 fixture（`tests/lib/fixtures.js`）写在系统临时目录，跑完清理，
**绝不读写真实工程**。每个用例断言具体 code 或 exit code；断言"没有报错"等于没测。
