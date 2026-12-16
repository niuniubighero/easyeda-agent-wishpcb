---
name: pcb-exec
description: >-
  PCB 原生客户端执行层。它是嘉立创/EasyEDA Pro CLI 的唯一安全适配器：探测安装版 CLI、
  管理自有会话、校验工程/文档 UUID、生成可验证备份、执行白名单操作、等待落盘、读回 DRC/
  网表/真实铜拓扑/覆铜，并把全过程写入 .wishpcb/runs/<run-id> 证据。它不判断设计是否正确，
  不放宽规则，不执行任意用户代码，也不说“可以打样”。当需要把 design/layout/route/pour
  真正落到 .eprj3 工程，或需要原生客户端证据供电气/美观/评审门禁使用时调用。
metadata:
  version: "0.6.0"
---

# PCB 原生执行层（pcb-exec）

**执行层只负责“安全地做并取证”；对不对仍由领域门禁判定。**

`pcb-exec` 补上 wishpcb 原先缺失的真实执行闭环：以前流程只能检查文件是否存在，
现在每一次原生写入都必须经过计划白名单、身份双锁、备份、保存、磁盘读回和证据哈希。

## 我做什么 / 不做什么

| 做 | 不做（交给谁） |
|---|---|
| 探测官方 CLI、版本与运行模式 | 需求/选型 → `pcb-requirements` |
| 只使用 CLI 自有会话，不碰用户窗口 | 布局候选与评分 → `pcb-placement` |
| 校验工程、文档 UUID 与源文件哈希 | 机械/电气/美观规则 → `pcb-layout-rules` |
| 写入前生成可验证备份 | 交付一致性与评审状态 → `pcb-design-review` |
| 执行注册操作并读回证据 | 阶段顺序 → `pcb-flow` |
| 超时标 UNKNOWN，禁止自动重放副作用 | 打样结论 → 用户 |

## 铁律

1. **唯一写入口**：`exec.js run --plan ... --allow-write`。计划含写操作而没传 `--allow-write` 时只做 dry-run，不启动客户端、不写工程；**纯只读计划不需要 `--allow-write` 也会真实执行并落证据**（例如 `strategy=manual-assisted` 的 `route.apply`）。
2. **白名单操作**：`sch.exportEvidence`、`pcb.importChanges`、`pcb.dump`、`layout.apply`、`route.apply`、`pcb.rebuildPour`、`pcb.exportEvidence`、`project.export`。**白名单不等于全是写操作**：`route.apply` 的 effect 由策略决定 —— `manual-assisted` 是只读飞线证据导出（无备份是正常的），`auto` 才是写操作（必须备份、保存、读回与磁盘哈希证据）；`pcb.importChanges` / `layout.apply` / `pcb.rebuildPour` 恒为写。每个操作的实际 effect 由 `planner.effectOf` 判定并写进 `manifest.plan.operations[].effect`，下游 `pcb-flow` 直接读它，不许按操作名再猜一套。读回类操作的 capability 按 `args.groups` 动态检查：只请求 `copper` 时不会因为缺少 `designRules` / `pcbDrc` / `boardOutline` API 而被误拦。`pcb.exportEvidence` 的 group 现有 `pcbDrc` / `netlist` / `copper` / `designRules` / `boardOutline` / `silkscreen` / `mech`；请求 `boardOutline` 会写 `exec/board-outline.json`，请求 `silkscreen` 会写 `exec/silkscreen.json`，请求 `mech` 会写 `exec/mech-measurements.json`（都是只读，不需要 `--allow-write`）。`mech` 的本体轮廓权威来源是**元件外形层 `COMPONENT_SHAPE=48`**，不是 Component 摘要 bbox（后者含丝印）；外伸量/板边间距需要实测板框，建议与 `boardOutline` 同组请求；`args.nets` 必须显式给出才会测网络长度，且 `PCB_Net.getNetLength` 只是**铜段总长上界，非源→汇实测**。`sch.exportEvidence` 的 group 现有 `schDrc` / `netlist` / `schTexts`；请求 `schTexts` 会写 `exec/sch-texts.json`（只读）。**P3.12：`schDrc` 改用 `SCH_Drc.check(true,false,true)` verbose 形式**（默认只返回门禁布尔，E001 无法解析），归一成 `{violations,warnings,complete,raw}` 写入 `exec/sch-drc.json`；客户端若仍只给布尔则原样保留、下游 fail-closed，**不得把布尔 true 当通过**。原理图文本走 **canvas 系** `SCH_PrimitiveText.getAll`，**只读被激活的那一页**，且激活的不是原理图页时会静默返回 0 条。**P3.14：op 级 `document.activate` 不跨 invoke 保持 canvas 激活**，所以 `schTexts` 分组在 readback invoke 内自激活目标图页（`openDocument+waitForDocumentReady+activateDocument`，同 netlist 组）再 `getAll`；证据的 `activated` 取自**本次 invoke 内自激活成功**（另存 `opActivated`/`targetPageUuid`/`activateError`），缺了就判不可用，激活失败 fail-closed 不继续 `getAll`；一次导出只覆盖一页，多页要按页分别导出（`args.pageUuid`）。
3. **不接受任意 JavaScript**：客户端代码只能来自 `scripts/client/*.js` 注册模板。
4. **save=true 不等于落盘**：必须等待稳定并复核磁盘哈希。
5. **超时是未知，不是失败可重试**：标 `UNKNOWN`，先读回，人工确认。
6. **备份必须可验证**：当前安装版没有专用工程导出 API；`.eprj3` 双向同步目录经持久化屏障、稳定哈希与复制复核后作为权威备份。
7. **证据不可篡改**：`operations.jsonl` 只追加，manifest 带全部证据 SHA-256，`current.json` 只指向当前 run。

## 用法

```bash
S=<skills根>/pcb-exec/scripts

node $S/exec.js detect --json
node $S/exec.js snapshot --session <cli-session> --json

node $S/exec.js run \
  --plan operation-plan.json \
  --project <工程根> \
  --session <cli-session> \
  --allow-write
```

操作计划：

```json
{
  "schema": "pcb-exec/plan/1",
  "profile": "native-v2",
  "strategy": "manual-assisted",
  "projectRoot": "<工程根>",
  "expectedIdentity": { "projectUuid": "...", "pcbUuid": "..." },
  "operations": [
    { "opId": "dump", "op": "pcb.dump" },
    { "opId": "layout", "op": "layout.apply", "args": { "file": "layout/score-best.json" }, "dependsOn": ["dump"] }
  ]
}
```

布线策略：

- `manual-assisted`（默认）：只读飞线证据，不假装已布线。终态由 `PCB_Document.getCalculatingRatlineStatus()`
  与 `PCB_Document.getRatlines()` 的**完整分页结果**推出：飞线计算必须 `active`、翻页必须到
  `hasMore=false`、权威计数取 `total`（无 `total` 才用累计 `items` 条数）。计数 0 → `completed`；
  计数 > 0 → `manual-required`；`null` / API 不支持 / 未激活画布 / `inactive` / 分页截断 / 结构解析不了
  → `unknown` 并阻断。**空 `items` 不等于 0 飞线**（实测 `cursor` 越界时 `items:[]` 而 `total` 仍是真实数量）。
  证据字段与真实采样见 `references/ratline-evidence.md`。
- `auto`：使用安装版 `startAutoRouting` + `getAutoJobStatus` 作业模型；完成、取消、失败和超时都写回
  `exec/route-result.json`。作业 `completed` 只说明引擎停了 —— `unroutedCount` 同样来自真实飞线读回，
  仍有飞线时写 `manual-required`，读不到时写 `unknown`，都不放行。

`exec/route-result.json` 为 schema `pcb-exec/route/2`：`status` / `unroutedCount` /
`unroutedCountSource` / `ratlineCalculatingStatus` / `ratlinePages` / `ratlineTotal` /
`ratlineAccumulated` / `ratlineTruncated` / `ratlineNets` / `ratlines`（原样样本，最多 50 条）/ `reason`。
读取失败也照样落盘并追加 `readError`，`status` 保持 `unknown`，run 不得标 `passed`，且不自动重放。

## 证据布局

```text
.wishpcb/
  current.json
  runs/<run-id>/
    manifest.json
    plan.json
    backup/project/...
    exec/
      session.json
      capabilities.json
      operations.jsonl
      backup.json
      readback.json
      sch-drc.json
      pcb-drc.json
      design-rules.json
      netlist-diff.json
      copper.json
      pcb-dump.json
      pour.json
      route-result.json
      board-outline.json
      silkscreen.json
      sch-texts.json
      mech-measurements.json
```

`pcb-flow` 只读 `current.json` 指向的 run；`.wishpcb` 不参与普通交接物扫描。

## 参考文档

- `references/ratline-evidence.md` — 飞线证据契约：`getRatlines` / `getCalculatingRatlineStatus`
  的真实签名、2026-12-15 只读采样原文、`route-result.json`（schema `pcb-exec/route/2`）字段，
  以及 manual-assisted 判 `completed` 的唯一合法路径。
- `references/pad-geometry-evidence.md` — 焊盘几何证据契约：`getState_Pad` / `getState_Hole` /
  `getState_Metallization` / `getState_PadType` 与 `findPrimitives({types:['ComponentPad']})` 的真实签名、
  2026-12-15 只读采样原文（4 个焊盘：2 个 SMD + 2 个 through-hole）、`copper.json` 的 pads 字段、
  `mount` 只按 `hole` 判定（不看 layer）的规则、`copper/1` 兼容性判断，以及 E010 尚未启用的说明。
- `references/silkscreen-evidence.md` — 丝印证据契约：位号丝印是 **Attribute 图元**（不是 String）、
  顶/底丝印层号 3/4、`findPrimitives({types:['String','Attribute']})` 的 bbox 与权威归属、
  2026-12-16 只读采样原文、五个坑（位号是 Attribute 不是 String、不可见属性必须剔除、退化 bbox
  不算可用、归属不猜、**层号读不出来 ≠ 不是丝印：保留为 item 并标 `getError.layer`，绝不静默丢弃**）、
  `silkscreen.json`（schema `pcb-exec/silkscreen/1`）字段与 summary 计数（含 `itemsMissingLayer` /
  `itemsWithLayerUnknown`），以及 A006/A007/A008 的消费方式与 pin1 无权威来源的说明。
- `references/board-outline-evidence.md` — 板框几何证据契约：板框层 `BOARD_OUTLINE=11`、
  `findPrimitives` + `Polyline.getState_Polygon` 的真实组合（Region 的 API 取不到板框）、
  2026-12-15 只读采样原文、坐标系与线宽交叉校验规则、`board-outline.json`
  （schema `pcb-exec/board-outline/1`）字段，以及 `boardOutline` readback group 的用法。
- `references/sch-texts-evidence.md` — 原理图文本证据契约：文本只能走 **canvas 系
  `SCH_PrimitiveText.getAll`**（`SCH_SourcePrimitiveText` 只有 add/remove，读不到）、
  文本图元自己没有任何尺寸 getter、逐条 bbox 只能 `SCH_Primitive.getPrimitivesBBox([单个 id])`
  （多 id 是并集）、**非原理图页激活时静默返回 0 条 / undefined**、页面边界只认
  `componentType='sheet'` 图框的真实 bbox、单位是 **0.01inch（1 单位 = 10mil）不是 mil**、
  2026-12-16 只读采样原文（5 条文本含真实重叠/裁切/旋转/居中）、`sch-texts.json`
  （schema `pcb-exec/sch-texts/1`）字段与 summary 计数、一次只覆盖一页的限制，
  以及 A003 的消费方式与 fallback 政策（未实现，只记可行性）。

- `references/mech-measurements-evidence.md` — 机械实测证据契约：**元件外形层 COMPONENT_SHAPE=48**
  才是本体轮廓权威来源（Component 摘要 bbox 含丝印，实测 R0603 两者相差 25mil）、bbox 含线宽外扩、
  `getNetLength` 是铜段总长**上界**（实测 220.68 vs 实际路径 70.68）、无本体高度/3D 尺寸/回路面积接口、
  2026-12-16 只读采样原文（J1 连接器出板 21mil）、M013/M014/M016 逐项可行性结论、
  `mech-measurements.json`（schema `pcb-exec/mech-measurements/1`）字段与 `notMeasured[]`，
  以及 mech.js 的消费守卫与 fallback 政策（未实现，只记可行性）。

## 测试

```bash
node pcb-exec/tests/run.js                 # 假 CLI，126 个安全回归（含真实飞线/丝印/原理图文本/机械实测/SCH DRC verbose/网表双侧激活/schTexts invoke 内自激活 fixture）
node pcb-exec/tests/live-smoke.js          # 默认 dry-run，不启动客户端
node pcb-exec/tests/live-smoke.js --allow-real-client --cli <detected-exe>
```

真实写入冒烟必须同时传 `--allow-real-client --allow-write`，且 `--project` 只能位于系统临时目录。
