---
name: pcb-design-review
description: >-
  PCB 交付前的独立评审与状态机。在机械/电气/美观门禁跑完之后、打样之前，做跨交付物一致性
  （BOM / design.json / 选型锁 / README / 评审图 / 交付包）、交付包版本漂移、文档残留、
  评审图标注、原生执行证据完整性、fresh verdict、P0/P1 ledger、DESIGN.md / BOM.csv / CHECKLIST.md
  三文档同步，并强制列出"本地无证据、必须人工验证"的项。输入是工程目录、可选交付包目录，
  以及 native-v2 下 .wishpcb/current.json 指向的 pcb-exec 证据。当用户说"评审一下这块板"
  "交付前检查""BOM 对不对""交付包是不是最新的""评审报告""P0 闭环""三文档同步""PCB review"
  （英文：review this PCB before fab, pre-fabrication review, delivery check）时使用。
  本 skill 只读，不改任何设计文件，不布线、不铺铜、不重跑领域门禁，也不说"可以打样"。
metadata:
  version: "0.6.0"
---

# PCB 交付前独立评审

**机械门禁通过 ≠ 可以打样。跨交付物对得上 ≠ 设计对。**

本 skill 存在的理由：12-04 的 ESP32-S3 项目里，`pcb-layout-rules` 的机械门禁跑绿了，
交付包里却全是纠错前的旧版。没有任何一层会**跨文件比对**，所以这些错误活到了交付：

| 12-04 的真实错误 | 前两层为什么抓不到 |
|---|---|
| `deliver_v3/布局审查_v3_1to1.svg` 比根目录那份旧 18 分钟 | 机械门禁只看 `.epcb2`，不看图 |
| `BOM.csv` 是 45×30 旧版：41/41 器件坐标 Y 轴整体偏 4.01mm | 门禁不读 BOM |
| `BOM.csv` 里 J1=C165948 贴板、SW1-3=C318938，与 design.json 的 C2906290/C2681476 不符 | 料号一致性无人管 |
| BOM 说 12 个器件在 Bottom，PCB 里 41 个 `layerId` 全是 1 | 门禁不比对贴装面 |
| `README.md` L75/L89 还写"沉板缺口 12.24×1.6mm 要在客户端手工画" | 文档不在检查范围 |

## 我做什么 / 不做什么

| 做 | 不做（交给谁） |
|---|---|
| 跨交付物一致性、版本漂移、文档残留、评审图标注（R001–R016）；native-v2 证据/状态/三文档（R017–R023） | 机械/电气/美观门禁 → `pcb-layout-rules` |
| native-v2 原始证据完整性、manifest/current 哈希（R021） | 原生写入、备份、DRC/铜/覆铜读回 → `pcb-exec` |
| fresh verdict、P0/P1 ledger、返修状态机（R020/R022） | 改坐标、改板框、改 BOM → 生成后端 / `pcb-exec` |
| DESIGN.md / BOM.csv / CHECKLIST.md 三文档同步（R017–R019） | 需求采集、选型 → `pcb-requirements` |
| 强制列出"本地无证据、必须人工验证"项 | 决定能不能打样 → **用户** |
| 产出自包含评审包给无继承上下文的评审者 | |

**只读。** 绝不写工程目录，绝不调用 EDA 的 `create`/`modify`/`delete`/`save`/`place*Order`。

## 用法

```bash
SKILLS=${SKILLS:-~/.workbuddy/skills}    # 换成你的 skills 根：~/.claude/skills / ~/.codex/skills 等
S=$SKILLS/pcb-design-review/scripts

node $S/review.js rules      # 23 条检查项清单
node $S/review.js explain R007

node $S/review.js verify  --project <工程目录> [--deliver <交付包目录>] [--native] [--json]
node $S/review.js report  --project <工程目录> [--deliver <交付包目录>] --out <report.md>
node $S/review.js collect --project <工程目录> [--deliver <交付包目录>] [--native] [--out pkg.json]

node $S/review-state.js verify --project <工程目录> --stage S3|layout|aesthetics|S5 [--json]
node $S/docs-sync.js verify --project <工程目录> [--deliver <交付包目录>] [--version <version>] [--json]
```

`--deliver` 指向交付包目录时，会额外查 R002（交付包比工程根目录旧）。
`--native` 或工程存在 `.wishpcb/current.json` 时启用 R017–R023：原生证据、fresh verdict、P0 ledger、三文档同步与最终导出。
`--project` 可以是工程目录或 `.eprj3`/`.epcb2` 文件路径。

**exit 1 = 有阻断项，不许交付。**

## 23 条检查项

| 代码 | 级别 | 检查什么 | 12-04 对应错误 |
|---|---|---|---|
| **R001** | error | 同名交付物有内容不同的多份副本 | 根目录 SVG 已改对、deliver_v3 还是旧的 |
| **R002** | error | 交付包内文件比工程根目录同名文件旧 | 同上 |
| **R003** | error | BOM 与 design.json 位号集合不一致 | — |
| **R004** | error | BOM 料号与 design.json / 选型锁不一致 | J1=C165948 vs C2906290 |
| **R005** | error | BOM 贴装面与 PCB 实际 layer 不一致 | 12 个件说 Bottom，实际全正面 |
| **R006** | error | BOM 坐标与 PCB 实际不一致。**整轴偏移单独识别** | 41/41 器件 Y 轴偏 4.01mm |
| **R007** | error | 文档仍描述已被推翻的机械方案 | README"沉板缺口要手工画" |
| **R008** | error | 文档声称的板框尺寸与 design.json 不一致 | — |
| **R009** | error | 评审图位号与 design.json / 选型锁不对应 | — |
| **R010** | warn | 评审图缺插拔包络标注 | 图没画外伸，所以没人发现插头插不进 |
| **R011** | error | 声明 `mode=routed` 但铜段数远小于网络数 | routed 却只有 5 段铜 |
| **R012** | error | 没有 1:1 纸样 | 纸样从没打印过 |
| **R013** | warn | 选型锁 `frozenWarnings` 必须在报告里原样展示 | — |
| **R014** | error | 关键件高度无来源（`source` 缺失或 estimated） | — |
| **R015** | warn | 机械门禁 findings 未清零就进入评审 | — |
| **R016** | error | 交付包缺 `req.json` / `selection.lock.json` / `design.json` | — |
| **R017** | error | native：`DESIGN.md` / `BOM.csv` / `CHECKLIST.md` 三文档不齐 | — |
| **R018** | error | native：三文档版本与 `design.json` / 交付包不一致 | — |
| **R019** | error | native：CHECKLIST 已勾选必检项缺证据或人工签字 | — |
| **R020** | error | native：P0 未 verified、verdict 过期、状态非法或返修升级 | — |
| **R021** | error | native：原始执行证据缺失、不完整或 manifest/current 哈希不匹配 | — |
| **R022** | error | native：必跑 fresh 评审缺失，或评审者与执行者相同 | 自评假绿 |
| **R023** | error | native：最终导出陈旧/损坏，或 P1 未修复且无用户书面接受 | — |

## 工作流程

### 第 0 步：前提

上游门禁必须已跑完：

```bash
node $SKILLS/pcb-requirements/scripts/select.js freeze --lock selection.lock.json
node $SKILLS/pcb-layout-rules/scripts/mech.js check --pcb <pcb> --lock selection.lock.json [--native]
node $SKILLS/pcb-layout-rules/scripts/electrical.js check --project <工程>
node $SKILLS/pcb-layout-rules/scripts/aesthetics.js check --project <工程>
```

机械门禁 exit 1 时本 skill 会报 R015；native-v2 的电气/美观/执行证据未通过时，分别由 `pcb-flow` 映射为 F025/F026/F021–F023。带错评审等于给错误背书。

### 第 1 步：跑确定性检查

```bash
node $S/review.js verify --project . --deliver deliver_v3
```

### 第 2 步：出报告

```bash
node $S/review.js report --project . --deliver deliver_v3 --out review.md
```

报告固定包含四节：**阻断项 / 警告 / 本地无证据必须人工验证 / 交付物清单**。

### 第 3 步：独立评审（关键）

**自己写的设计自己评审 = 假绿。** 这正是 12-04 错误能连活 8 轮的机制。

```bash
node $S/review.js collect --project . --deliver deliver_v3 --out pkg.json
```

把 `pkg.json` 交给一个**无继承上下文的评审者**（fresh sub-agent），它只读这份包，
按 `references/review-rubric.md` 的 rubric 逐条判，返回 verdict JSON。native-v2 下，verdict 必须写入
`.wishpcb/runs/<run-id>/review/final-review.json`，P0/P1 问题必须进入同目录 `ledger.json`；
`review-state.js` 只认这些文件化状态，不认聊天里的“我看过了”。

评审包只含**事实**（facts），不含结论。判定权在评审者，不在脚本。

### 第 4 步：1:1 纸样

R012 阻断的意思不是"生成一个 SVG"，是**打印出来贴实物比划**。
这是唯一真正独立于执行者的验证，不许省。

## 硬规则（不可协商）

1. **exit 1 不许交付。**
2. **评审者必须无继承上下文。** 自己评自己 = 假绿。
3. **"本地无证据"清单的每一项都要有人签字确认。** 不许因为"检查器没报错"就当没问题。
4. **1:1 纸样必须真打印。** 存在 SVG 文件不等于做过纸样比对。
5. **不许为了过评审改文档口径。** BOM 对不上就重新导出 BOM，不是改 BOM 去凑 PCB。
6. **R006 整轴偏移不许逐个改坐标。** 那是版本问题，重新导出。
7. **本 skill 只读。** 任何"顺手修一下"都要回上游 skill。

## 12-04 实测（本 skill 在真实项目上抓到的）

`esp32s3-board` 真实工程，9 条阻断全部是真问题：

| 抓到的 | 细节 |
|---|---|
| R001 ×2 | `design.json` 3 份副本内容不同；`布局审查_v3_1to1.svg` 根目录(01:29) 与 deliver_v3(01:11) 不同 |
| R004 | J1 / SW1 / SW2 / SW3 料号与 design.json 不符 |
| R005 | 12 个器件 BOM 说 Bottom，PCB 实际 `layerId` 全是 1 |
| R006 | 41/41 器件坐标对不上，**Y 轴整体偏移 -4.01mm**；BOM 跨度 2.3~27.7mm vs PCB 板框 38.0mm |
| R007 ×3 | README L29/L75/L89 仍写"沉板缺口""底面开窗""缺口要手工画" |

干净项目（几何/料号/坐标/文档全部一致）实测 **exit 0，无假阳性**。

## 本地无证据清单（固定 7 项）

这 7 项本地**结构上**判不了，报告里必须列出并要求人工确认：

| 主题 | 为什么判不了 |
|---|---|
| 真实 courtyard | eprj3 的 D013/D014 用 PART BBOX 旋转 AABB（源码自称 `courtyard proxy`）；`ILIB_FootprintGeometry.courtyardBBox` 字段存在但系统库实测返回 `null` |
| 3D 干涉与器件高度 | `lib_3DModel.get()` 零几何字段；lcsc-mcp 也没有 3D 尺寸 |
| 外壳开孔与手指空间 | 外壳图不在工程里 |
| 沉板卡槽深度 | `P.C.B. EDGE` ↔ `PRODUCT EDGE` 只能从供应商图纸读 |
| 焊接与装配顺序 | 本地无法验证产线可行性 |
| 电气 DRC | 本 skill 不跑 EDA DRC；叠层配置缺失时铺铜和阻抗都算不了 |
| 天线净空与射频 | 几何只能保证没放件，性能要实测 |

## 常见错误

| 症状 | 原因 | 处置 |
|---|---|---|
| `找不到 PCB 几何` | `--project` 指向的目录没有 `pcb/*.epcb2` | 直接指 `.epcb2`，或设 `PCB_LAYOUT_RULES_SCRIPTS` |
| R006 报整轴偏移 | BOM 是旧板框的产物 | 按当前 design.json 重新导出 BOM |
| R005 报贴装面 | BOM 旧版，或布局改过没重出 BOM | 重新导出 BOM |
| R009 报位号不存在 | 评审图与设计文件不同步 | 重出评审图 |
| R012 报缺纸样 | 只有 SVG 没打印 | 真打印出来比划 |
| R014 报高度无来源 | `source` 是 estimated 或空 | 从供应商图纸或 3D STEP 取 |

## 参考文档

- `references/review-rubric.md` — 独立评审者的 rubric、verdict schema、证据要求
- `references/review-state.md` — native-v2 状态机、ledger、P0/P1 与三文档同步
- `references/consistency-rules.md` — R001–R023 的完整判据、坐标口径、修复方向

## 回归测试

```bash
node $SKILLS/pcb-design-review/tests/run.js
node $SKILLS/pcb-flow/tests/all.js review
```

覆盖 R001–R023 的触发与不误报：位号/料号/贴装面/坐标漂移、整轴偏移识别、文档残留、尺寸口径、评审图标注（含位号白名单）、布线完成度、纸样、高度来源、机械门禁、交接工件；native-v2 还覆盖 fresh verdict、输入哈希失效、P0 ledger、非法状态跳转、两轮返工升级、manifest 哈希、三文档同步与最终导出。

### 2026-12-08 测试抓出并修掉的 bug

**R015 的"机械门禁有阻断未清零"分支永远不触发。** `mech.check()` 返回的是对象 `{ok, findings, errors, warns}`，但代码按数组判断 `pkg.mechFindings.length` → `undefined` → falsy，整个 else-if 被跳过。后果是机械门禁带着阻断项时评审层**不报任何警告**，等于"带错评审被放行"——正是这一层要防的事。null 检查（"门禁没跑过"）在 12-08 早些时候修过，else 分支漏了。

现在兼容对象与数组两种形式，取 `findings` 里 level=error 的条目。

另外注意单位口径：`design.json` 的 `board.width/height` 是 **mil**（真实工程 1770×1496），不是 mm。R008 会转成 mm 再跟 README 里的尺寸比 —— 写 fixture 时别弄反。
