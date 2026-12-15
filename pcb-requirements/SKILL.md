---
name: pcb-requirements
description: >-
  PCB 项目开工前的需求对齐与器件选型冻结。在画原理图之前，把非电气需求（怎么用、装不装壳、谁焊、
  回流几面、板框上限、每个接口的插拔方向与外伸长度）逼出来并结构化成 req.json，再用立创商城
  官方连接器做器件选型，把关键件的本体尺寸/高度/安装方式/插拔包络冻结成 selection.lock.json。
  当用户说"帮我做块板子""画个 PCB""做个 ESP32 最小系统板""这块板怎么选型""选个 USB-C 座"
  "立创有没有便宜点的替代料""这个型号多少钱""帮我看下选型对不对""开工前先对一下需求"
  （英文：design a board, PCB requirements, component selection, part selection for PCB）
  时使用。本 skill 只做需求与选型，不碰几何布局、不写 design.json、不布线——那是
  easyeda-eprj3 和 pcb-layout-rules 的事。
metadata:
  version: "0.5.0"
---

# PCB 需求对齐与选型冻结

**选型先于布局。选型错误的成本不能在布局阶段转嫁。**

本 skill 存在的唯一理由：12-04 的 ESP32-S3 项目返工 8 轮，根因不是电气需求不清，而是
**非电气需求从未被采集**——板子怎么用、装不装壳、谁焊、排针行距多少、接口朝哪边开孔、
插拔后外伸多少，一个字段都没有。`easyeda-eprj3` 的 `intake.js` 只采电气需求（功能/电源/接口/MCU），
这个洞它填不了。

## 我做什么 / 不做什么

| 做 | 不做（交给谁） |
|---|---|
| 采集非电气需求并结构化 | 画原理图、写 `design.json` → `easyeda-eprj3` |
| 器件检索、筛选、比价、出候选表 | 决定最终选型 → **用户拍板** |
| 冻结关键件尺寸/高度/插拔包络 | 排布局、定坐标、算板框 → `pcb-layout-rules` |
| 标注"API 拿不到、必须人工补"的项 | 布线、铺铜、DRC → `easyeda-eprj3` / 客户端 |
| | 交付前独立评审 → `pcb-design-review` |

**不替用户拍板选型。** 只给"优先验证 / 均衡备选 / 供应风险"三档建议，决定权在用户。

## 两个门禁脚本

规则必须是可执行检查，不是文字承诺。两个脚本都不可绕过。

```bash
SKILLS=${SKILLS:-~/.workbuddy/skills}    # 换成你的 skills 根：~/.claude/skills / ~/.codex/skills 等
S=$SKILLS/pcb-requirements/scripts

# 门禁 1：需求采集
node $S/req.js template --out req.json
node $S/req.js check --req req.json          # 必填缺失 → exit 1 + 追问清单

# 门禁 2：选型冻结
node $S/select.js init   --req req.json --out selection.lock.json
node $S/select.js add    --lock selection.lock.json --lcsc C2906290 --role connector --ref J1 \
                         --set mpn="TYPE-C 16P CB1.6 073" --set mount=沉板 --set pluggable=true \
                         --set 'body_mm={"l":11.58,"w":8.3}' --set height_mm=2.56 \
                         --set overhang_mm=0.8 --set plug_direction=right --set source=datasheet
node $S/select.js check  --lock selection.lock.json   # 阻断项 → exit 1
node $S/select.js freeze --lock selection.lock.json   # 阻断项未清零则拒绝冻结
```

`select.js check` / `freeze` **纯离线**，不联网、不依赖凭证 —— 门禁必须可复现。
价格由独立的 `fetch-price.js` 联网取（见下）。

## 价格取数：fetch-price.js

```bash
# 看锁里价格现状（不联网不写）
node $S/fetch-price.js --lock selection.lock.json --show

# 离线：把 Agent 调 lcsc-mcp 拿到的原始返回喂进来（推荐，零凭证）
node $S/fetch-price.js --lock selection.lock.json --from-json raw.json --ref J1
node $S/fetch-price.js --lock selection.lock.json --from-json - --ref J1     # 从 stdin

# 联网：自己走 MCP streamable-http（需凭证，两条显式来源任选其一）
node $S/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live            # 读 LCSC_API_KEY
LCSC_KEY_FILE=~/.claude/skills/lcsc-agent/.credentials/lcsc_apikey \
  node $S/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live          # 读官方凭据文件
node $S/fetch-price.js --lock selection.lock.json --all --live
```

凭证只认两个**显式**来源（环境变量 / `LCSC_KEY_FILE`）。脚本不会自己翻目录找 key ——
工具到处搜凭据文件，行为上和窃取没有区别。

**官方 MCP 已裁剪查询类字段（lcsc-agent SKILL.md 3.11，2026-12-08 实测确认）。**
写进锁里的是什么、不是什么：

| 字段 | 状态 |
|---|---|
| 单一价格档（`productPriceList` 通常只有最大区间 1 条） | ✅ 有 |
| 折扣价 + 活动名 + 起止时间 | ✅ 有 |
| MOQ / 整包量 / 包装 / 整盘价 | ✅ 有 |
| `smtLabel`（SMT 基础库/扩展库，上料费判据） | ✅ 有 |
| 参数表 `paramList` | ✅ 有 |
| Datasheet 签名直链 | ✅ 有 |
| **库存数量**（`stockNumber`/`smtStockNumber`） | ❌ **已裁剪**，只有 `stockStatus` 三档：有货/无货/充足 |
| **完整阶梯价** | ❌ **已裁剪**，服务端禁止为凑阶梯补调其他接口 |
| 3D 几何（`body_mm`/`height_mm`/`overhang_mm`） | ❌ 从来没有 |

`fetch-price.js` 把这些**如实**写进 `price`：带 `tiersComplete: false`、`stockQty: null`
和说明文字。**不许把单档渲染成阶梯，不许编库存数字。** 要完整阶梯就人工访问 `productUrl`。

纪律：

1. **只回填纯标识字段**（`mpn`/`brand`/`package`），且只在原值为空时。`--fill-mount` 可从 `paramList` 的"安装方式"填 `mount`。
2. **绝不碰尺寸字段。** `body_mm`/`height_mm`/`overhang_mm` 只能来自图纸或 STEP。
3. **料号对不上就拒绝写入**（exit 2），`--force` 也不能绕过。
4. **写完自动重置 `frozen`。** 价格变了锁就变了，必须重跑 `check` + `freeze`。
5. `price.snapshot` 必带北京时间戳，`select.js check` 会校验。

## 工作流程

### 第 0 步：判断该不该用本 skill

已经开工（有 `design.json` / `.eprj3`）的项目不要重跑需求采集。只做局部选型补充时，直接进第 3 步。

### 第 1 步：需求采集（一次问完，不许串行追问）

```bash
node $S/req.js template --out req.json
```

把模板给用户填（只填知道的，其余留空）。然后：

```bash
node $S/req.js check --req req.json
```

`check` 会输出**分档追问清单**，直接贴给用户：

- **必填**（缺了 exit 1）：功能、输入电源、使用场景、装不装壳、谁焊、回流几面、板框上限、每个接口的插拔属性
- **建议问**（带默认值）：内部电源轨、电流、操作者、线缆出线方向、固定方式、限高、固定孔、禁布区
- **已套用默认**（可否决）：板厚 1.6mm 等

电气档直接复用 `easyeda-eprj3` 的 `intake.check()`，不重写一份。

**把必填和建议问一次性全发出去。** 串行追问会把用户逼疯，也会让需求永远收不齐。

`req.js` 已经内建的交叉检查：

- 插拔件缺 `overhang_mm` → 阻断（这是 12-05「沉板唇口穿不出去」那类错的直接防线）
- 单面回流 → 自动提示"背面禁件"约束，会写进 lock 交给布局层
- 板厚 ≠ 1.6mm → 提示沉板连接器型号要重新核对
- `placement[]` 结构化约束体检：条目缺 `id`/`level`/`kind` 或 level 非法 → 阻断；L0 缺 `confirmed_by` → 提示待人确认
- `electrical_rules` 显式电气规则体检：`via_annular_*` 与 `pad_annular_*` 两组同构 —— 填了 `*_min_mil` 却缺对应 `*_source`/`*_evidence`/`confirmed_by`，或 source 不是 `user`/`frozen`，或阈值 ≤ 0 → 逐项点名阻断（见第 1.6 步）

### 第 1.5 步：把布局硬约束写进 `placement[]`（S1 → constraints.json 的通道）

屏接口必须在正面、传感器必须在背面、按键在板边、Type-C 在凹槽且开口对外 —— 这类约束
**必须结构化写进 `req.json` 的 `placement[]` 数组**，不许只写在 `mechanical.keepouts` 的自然语言里
（机器判不了，`constraints check` 会以 C005 拦下）。

每条格式（字段含义见 `pcb-placement/references/constraints-schema.md`）：

```json
{
  "id": "sensor-back",
  "level": "L0",
  "kind": "side_fixed",
  "ref": "U2",
  "side": "bottom",
  "category": "sensor",
  "source": "用户 2026-12-11 确认：气体传感器必须在背面（采样口朝外）",
  "confirmed_by": null,
  "why": "采样气流路径决定"
}
```

- `level`：L0 冻结 / L1 功能电气 / L2 可布性 / L3 美观。**L0 = 物理世界与产品定义决定，候选作废级。**
- `source`：出处，必须能追到需求原文或用户确认记录。
- `confirmed_by`：派生草案一律 `null`，**由用户在第 2 步确认后填入**（名字+日期）。Agent 不许自己填。

下游 `pcb-placement` 的 `constraints derive --req req.json` 会消费 `placement[]`（连同
`max_size_mm`/限高/安装孔/屏 mate），生成 `constraints.json`。

### 第 1.6 步：显式电气规则写进 `electrical_rules`（可选，S1 → constraints → E006/E010 的通道）

环距（annular ring）这类**制造厂阈值**，客户端的 DRC 规则配置里查不到独立字段
（实测 JLCPCB Capability(Two Layers Board) 只给过孔内外径范围，没有 ring 最小值；
DRC groups 里也没有环距组）。查不到就不许猜 —— `pcb-layout-rules` 的 E006（过孔环距）
与 E010（通孔焊盘环距）在拿不到阈值时一律 fail-closed 阻断。

如果用户/制造厂规格**明确给出**了阈值，就写进 `req.json`（两组各自独立，可只填一组）：

```json
"electrical_rules": {
  "via_annular_min_mil": 5,
  "via_annular_source": "frozen",
  "via_annular_evidence": "用户 2026-12-15 冻结：制造厂规格过孔最小环距 5mil",
  "pad_annular_min_mil": 6,
  "pad_annular_source": "frozen",
  "pad_annular_evidence": "用户 2026-12-16 冻结：制造厂规格通孔焊盘最小环距 6mil",
  "confirmed_by": "user@2026-12-16"
}
```

- 六个阈值字段默认全 `null`，**不是必填**；不填不影响 S1 通过。
- 两组校验**完全同构**：一旦填了 `*_min_mil`，对应的 `*_source`（只允许 `user`/`frozen`）、
  `*_evidence`、以及 `confirmed_by` 必须齐，否则 `req.js check` 逐项点名阻断。
- `confirmed_by` 是**两组共用**的人工确认字段（谁确认了这份电气规则），填一组阈值也需要它。
- 阈值必须是正有限数值。**`null` ≠ `0`**：要表达"没有阈值"就留 `null`，写 `0` 会被拦。
- Agent 不许自动填、不许从默认过孔/焊盘尺寸反推、不许拿模型推测当 `evidence`。

`constraints derive` 只在阈值非空时传播：

| req.json | constraints.json | 门禁 | 校验码 |
|---|---|---|---|
| `via_annular_*` | `electrical.viaAnnularMin = { value, unit:"mil", source, evidence, confirmed_by }` | E006 过孔环距 | C033 缺人确认 / C034 值·单位·来源·出处非法 |
| `pad_annular_*` | `electrical.padAnnularMin = { value, unit:"mil", source, evidence, confirmed_by }` | E010 通孔焊盘环距 | C035 缺人确认 / C036 值·单位·来源·出处非法 |

`electrical.js` 再拿它做几何判定，并在 note 里写明阈值来源与人确认者。
E010 只认 `constraints.electrical.padAnnularMin`，不回退到 lock / design-rules / 默认值。

### 第 2 步：确认需求（全流程唯一的前置人机确认点）

把 `req.json` 摘要 + **L0 冻结约束清单**（逐条列出）+ 约束提示贴给用户，**得到"可以"再进选型**，
并把确认人写入每条 L0 的 `confirmed_by`。不要自己替用户确认 —— `constraints check` 的 C003 会拦下
`confirmed_by: null` 的 L0。

**确认之后全流程不再需要人参与**，直到 S6 纸样验证。这是 2026-12-11 的明确设计：人只负责
产品初定义和需求完全确认，后面的布局搜索、布线、评审全交给算法。

### 第 3 步：器件选型（数据源见 references/data-sources.md）

用**立创商城官方连接器 `lcsc-mcp`**。不要自己写抓取代码——官方 MCP 已实测覆盖价格/库存/MOQ/阶梯价/交期/参数表/规格书。

| 工具 | 用途 |
|---|---|
| `search_components` | 找料首选。支持封装/现货/价格区间/品牌产地筛选 + 6 种排序 + 分页（`page_size` ≤ 50） |
| `get_component_detail` | 按 C 号查全字段（含 `productPriceList` 阶梯价、`paramList` 参数） |
| `get_component_details_list` | 批量查，一次最多 10 个 |
| `get_more_channels` | 自营外渠道（海外代购/立创订货），**带交期** |
| `find_alternatives` | 替代料，按国产/国际/同品牌分组 |
| `get_datasheet_info` | 规格书直链（`urlSign` 有时效，别缓存） |

**取到价格后用 `fetch-price.js` 写锁，不要手抄。** 手抄会漏时间戳、会抄错档位。

选型纪律（详见 `references/selection-rules.md`）：

1. **不截 Top N。** 穷尽分页或明确说明覆盖范围，以 C 号为主键去重。
2. **查询词要具体。** "轻触开关"伪编号率低，"按键"高达 60%。本地必须过滤 `^C99` 社区库伪编号（不能下单）。
3. **大页拉取 + 本地强过滤。** 默认排序质量差——"LDO 3.3V"前三条可能是 MOSFET、稳压二极管。绝不能"取前 N 条交给 AI 判断"。
4. **价格库存记为带北京时间戳的快照**，不表述成长期承诺。
5. **采购量 = `CEILING(MAX(目标量, MOQ), 购买增量)`**。
6. **三分候选**：全量候选 / 待核验候选 / 排除项，每项带理由。
7. **不替用户拍板候选，但选型门禁自动化。** 只给"优先验证 / 均衡备选 / 供应风险"；库存/价格/尺寸来源由 `select.js` 自动判，异常才上报 —— 正常路径不需要人参与。

**关键件必须在选型阶段锁死尺寸。** 判据是"选错会导致布局返工"：

连接器 / 按键开关 / 卡座 / LDO·DC-DC / 模块 / 电感（高度受限时）/ 晶振 / 显示屏

### 第 4 步：补机械尺寸（API 拿不到，必须人工补）

**`lcsc-mcp` 和 EDA API 都没有 3D 几何。** `ILIB_FootprintGeometry` 有 `courtyardBBox`/`model3DBBox` 字段位，但系统库实际填空（实测 C2906290 返回 `null`）。

所以关键件的 `height_mm` / `body_mm` / `overhang_mm` 只能来自：

- 供应商机械图纸（`get_datasheet_info` 拿 PDF，重点看 `P.C.B. EDGE` ↔ `PRODUCT EDGE` 两条线）
- 3D STEP 模型
- `paramList` 里的中文参数（部分器件有"本体最大高度""开关高度"，大量缺失）
- 实物实测

**拿不到就诚实标"未获取"，不许猜。** `select.js` 会把缺 `height_mm` 记为阻断项——这是故意的。

### 第 5 步：冻结并交接

```bash
node $S/select.js check  --lock selection.lock.json
node $S/select.js freeze --lock selection.lock.json
```

阻断项清零才允许 freeze。警告项可以带病冻结，但会写进 `frozenWarnings`，由评审层强制展示。

冻结后产出两份交接物：

| 交接物 | 交给谁 | 内容 |
|---|---|---|
| `req.json`（含 `placement[]`） | `easyeda-eprj3`（`intake.js resolve`）、`pcb-placement`（`constraints derive`） | 电气 + 非电气需求全集 + 结构化布局约束 |
| `selection.lock.json` | `pcb-layout-rules`、`pcb-placement` | 关键件尺寸/高度/安装方式/插拔包络 + 板厚/回流面/板框上限/限高 |

## 硬规则（不可协商）

1. **必填需求未齐不许进选型。** `req.js check` exit 1 就是 exit 1。
2. **阻断项未清零不许 freeze，不许进布局。**
3. **尺寸不许猜。** 缺就标"未获取"，去拿图纸或 STEP。
4. **单面回流 = 背面禁件。** `select.js` 会拦 `side=back`。
5. **沉板连接器型号必须匹配板厚。** CB1.6 配 1.6mm 板，CB0.8 配 0.8mm 板——`select.js` 会拦。
6. **板框上限是硬上限。** 不允许"稍微超一点"。
7. **不替用户拍板。** 选型决策由人做。
8. **快照必须带时间戳。** 价格库存是易变数据。
9. **`check` / `freeze` 不联网。** 联网取数只在 `fetch-price.js`，门禁必须离线可复现。
10. **不许把单档价格说成阶梯，不许编库存数字。** 官方 MCP 已裁剪（3.11），如实标注。
11. **布局硬约束必须结构化进 `placement[]`。** 只写在 keepouts 文本里的约束下游判不了（C005 拦）。
12. **L0 的 `confirmed_by` 只能由用户确认后填。** Agent 自己填 = 伪造确认，C003 的存在就是防这个。

## 常见错误

| 症状 | 原因 | 处置 |
|---|---|---|
| `check` exit 1 | 必填缺失 | 把追问清单**一次性**发给用户 |
| `关键件缺 height_mm` | API 无 3D 几何 | 拿图纸或 STEP，别猜 |
| `板厚 1.6mm 但型号是 CB0.8` | 沉板型号与板厚不匹配 | 换 CB1.6，或改板厚 |
| `单面回流但标了 side=back` | 背面放件违规 | 改 `side=front` 或改双面回流 |
| `add` 后之前 `--set` 的值丢了 | 旧版合并 bug | 已在 0.1.0 修复；确认版本 |
| 选型结果里混进 C99 编号 | 社区库伪编号，不能下单 | 本地过滤 `^C99` |
| 搜"按键"结果质量差 | 查询词太泛 | 换"轻触开关 贴片"这类具体词 |
| `fetch-price` 报料号对不上 | 拿 A 的返回写 B 的位号 | 核对 `--ref` 和 C 号。`--force` 也拦 |
| `fetch-price` 跳过 price | 锁里已有价格 | 要刷新加 `--force` |
| `fetch-price --live` 报缺凭证 | 没设 `LCSC_API_KEY` | 用 `--from-json` 喂 Agent 调 MCP 的原始返回 |
| 锁里价格只有 1 档 | 官方 MCP 已裁剪（3.11） | 正常。完整阶梯人工访问 `productUrl`，别补调接口 |
| 锁里没有库存数字 | 官方 MCP 已裁剪（3.11） | 正常。只有 `stockStatus` 三档，别编数量 |

## 参考文档

- `references/data-sources.md` — 各数据源能力边界实测（哪些能拿、哪些拿不到）
- `references/selection-rules.md` — 选型方法论与候选表格式
- `references/handoff.md` — 交接契约（`req.json` / `selection.lock.json` 字段含义）

## 回归测试

```bash
node $SKILLS/pcb-requirements/tests/run.js
node $SKILLS/pcb-flow/tests/all.js req      # 或走统一入口
```

覆盖：必填拦截（8 项 + 对象型 `max_size_mm`）、`select.js` 全部阻断项（缺高度/缺来源/缺外伸/板厚与沉板型号/单面回流/限高/超板框/位号重复）、`fetch-price.js` 的料号校验、跳过与 `--force`、不碰尺寸字段、裁剪后如实标注。

### 2026-12-08 测试抓出并修掉的两个 bug

1. **板框上限 `{w:null,h:null}` 被当成"已填"放过去。** `empty()` 对非空对象返回 false，于是 `mechanical.max_size_mm` 静默过关 —— 而布局层的 M001 完全依赖这个值，等于板框上限门禁失效。现在必填判定用递归版 `missingValue()`：对象型字段要求每个叶子都有值，只给一半（`{w:45,h:null}`）同样算缺失。
2. **文件不存在时 `req.js check` 抛未捕获异常崩溃**（exit 1 + 堆栈），不是友好的用法错误。现在返回 exit 2 并说明读不到哪个文件。

`select.js check` / `freeze` 保持纯离线，门禁可复现 —— 有专门的用例在清空凭证的环境下验证这一点。
