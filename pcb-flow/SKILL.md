---
name: pcb-flow
description: >-
  PCB 流程的薄编排层。只负责两件事：判断项目现在停在哪一阶段、下一步该哪个 skill 上；
  检查进下一阶段所需的交接物在不在、有没有跳阶段、有没有比上游旧。领域规则一律不承载 ——
  需求必填归 pcb-requirements，原生执行与证据归 pcb-exec，布局候选与评分归 pcb-placement，
  机械/电气/美观归 pcb-layout-rules，跨交付物一致性与评审状态归 pcb-design-review，本 skill 只读它们的 exit code。
  当用户说"现在到哪一步了""接下来做什么""能不能进布局""流程走到哪了""先跑哪个"
  "check the PCB flow status, what stage are we at, what next"
  时使用。本 skill 只读，不改工程文件、不 freeze、不出结论说"可以打样"。
metadata:
  version: "0.6.0"
---

# PCB 流程编排（薄层）

**三层 skill 各自都合格，但没有任何一层负责顺序。**

本 skill 存在的唯一理由：12-04 的 ESP32-S3 项目不是某一层做错，是**顺序错**——
没有冻结的选型锁就开始排件，尺寸基准是空的。后面机械门禁跑出来的"通过"因此毫无意义。
`pcb-requirements` 不会拦你跳过它，`pcb-layout-rules` 只在锁存在时才拒绝，
`pcb-design-review` 只看文件之间对不对得上。**没人说"你跳过了 S2"。**

## 我做什么 / 不做什么

| 做 | 不做（交给谁） |
|---|---|
| 判定当前阶段（legacy / native-v2） | 需求必填判定 → `pcb-requirements` 的 `req.js` |
| 检查交接物存在性 / 新鲜度 / 跳阶段 | 选型阻断项 → `pcb-requirements` 的 `select.js` |
| 调上游门禁，只读 exit code 与 `--json` | 原生写入、备份、读回证据 → `pcb-exec` |
| 读取 `.wishpcb/current.json`，绝不递归选取备份/证据 | L0 冻结约束、布局候选与评分、布线失败回流 → `pcb-placement` |
| 给出下一步该跑的确切命令 | 机械 M、电气 E、美观 A 门禁 → `pcb-layout-rules` |
| 列出每阶段的人工确认点 | 跨交付物一致性 R、verdict/ledger、三文档同步 → `pcb-design-review` |
| | 能不能打样 → **用户** |

**不含任何领域规则。** 复制一行判据进来就会和上游漂移，漂移之后两层给出矛盾结论，
用户无法判断该信谁。这是本层存在的反面教材。

## 用法

```bash
SKILLS=${SKILLS:-~/.workbuddy/skills}    # 换成你的 skills 根：~/.claude/skills / ~/.codex/skills 等
S=$SKILLS/pcb-flow/scripts

node $S/flow.js stages
node $S/flow.js rules
node $S/flow.js explain F017

node $S/flow.js status --project <工程目录> [--deliver <交付包目录>] [--strict] [--placement] [--native] [--profile legacy|native-v2] [--route manual-assisted|auto] [--json]
node $S/flow.js next   --project <工程目录> [--deliver <交付包目录>] [--strict] [--placement] [--native] [--profile legacy|native-v2] [--route manual-assisted|auto]
```

`--strict` 把 F009（选型锁比 PCB 新）从警告升为阻断。
`--placement` 强制启用布局候选层（S3.5）；工程里已经有 `constraints.json` 或 `score.json` 时自动启用。
`--native` / `--profile native-v2` 启用原生证据门禁；工程存在 `.wishpcb/current.json` 时也会自动启用。
`--profile legacy` 强制旧路径，只报告旧交接物检查，不把 S4.5/S5 当原生通过。
`--route` 默认 `manual-assisted`；`auto` 必须显式指定，且必须与 `exec/route-result.json` 的策略一致。
老工程没有 constraints/score 时只报 F017 warn，不阻断，保持向后兼容。

**exit 1 = 有阻断项，不许进下一阶段。**

上游脚本路径可用环境变量覆盖：`PCB_REQUIREMENTS_SCRIPTS`、`PCB_EXEC_SCRIPTS`、`PCB_PLACEMENT_SCRIPTS`、`PCB_LAYOUT_RULES_SCRIPTS`、
`PCB_DESIGN_REVIEW_SCRIPTS`。找不到脚本时按**未通过**处理，绝不当成通过。

## 八个阶段

| 阶段 | 名称 | 负责 | 出口判据 |
|---|---|---|---|
| **S1** | 需求采集 | `pcb-requirements` | `req.json` 存在且 `req.js check` exit 0；启用布局层时 `constraints.json` 通过 check |
| **S2** | 选型冻结 | `pcb-requirements` | `selection.lock.json` 存在、`select.js check` exit 0 且 `frozen=true` |
| **S3** | 原理图生成与盲审 | 生成后端 + `pcb-exec` | legacy：`design.json` 存在；native-v2：SCH DRC 与 fresh `sch-review.json` 通过 |
| **S3.5** | PCB 布局候选与评分 | `pcb-placement` + `pcb-exec` | PCB 几何存在；`placement.js score` exit 0 且 ranking 非空 |
| **S4** | 机械门禁 | `pcb-layout-rules` | `mech.js check` exit 0（native-v2 追加 M013–M016） |
| **S4.5** | 布线、铺铜与电气/美观门禁 | `pcb-exec` + `pcb-layout-rules` | native-v2：`route-result` completed、`electrical.js` exit 0、`aesthetics.js` 无 error |
| **S5** | 交付评审与三文档同步 | `pcb-design-review` | `review.js verify` exit 0；native-v2 还要求 final verdict、ledger、三文档与最终导出通过 |
| **S6** | 纸样与打样决定 | **人工** | 1:1 纸样真打印比划；"本地无证据"清单逐项签字 |

**legacy 的 S3 出口只看产物在不在，并明确不能证明电气正确。** native-v2 通过 `.wishpcb/current.json` 读取当前 run，不再递归选取备份或证据目录里的 PCB。

**S3.5 是布局搜索层。** 布局不再是一次性产物：`constraints.json` 定义四级约束
（L0 冻结 / L1 功能电气 / L2 可布性 / L3 美观），`pcb-placement` 生成 N 个候选布局并字典序评分选优，
布线失败必须先经 `propose` 翻译成布局提案，才允许调布线器参数。S4 机械门禁的入口现在是 S3.5 通过，
不是 S3 —— 布局候选层未通过时 `mech.js` 不跑。

## 30 条检查项（只管交接与顺序）

| 代码 | 级别 | 阶段 | 检查什么 |
|---|---|---|---|
| **F001** | error | S1 | 缺 `req.json` —— 需求从未采集 |
| **F002** | error | S1 | `req.js check` 未通过 |
| **F003** | error | S2 | 缺 `selection.lock.json` |
| **F004** | error | S2 | `select.js check` 未通过，或锁未冻结 |
| **F005** | error | S2 | `req.json` 比选型锁新 —— 需求在冻结之后被改过 |
| **F006** | error | S3 | 缺 `design.json` |
| **F007** | error | S3 | 缺 PCB 几何（`pcb/*.epcb2`） |
| **F008** | error | S3 | `design.json` 比 PCB 新 —— 设计改了没重建 |
| **F009** | warn | S3 | 选型锁比 PCB 新（`--strict` 升为阻断） |
| **F010** | error | S4 | `mech.js check` 未通过 |
| **F011** | error | S5 | `review.js verify` 未通过 |
| **F012** | error | S2 | **跳阶段**：已有布局产物，但上游门禁从未通过 |
| **F013** | error | — | 上游脚本不可用 —— 无法判定，按未通过处理 |
| **F014** | warn | S5 | 缺评审报告 / 评审包 / 1:1 纸样 |
| **F015** | warn | S6 | 未给 `--deliver`，交付包完整性未检查 |
| **F016** | warn | — | 同名交接物有多份（版本一致性归 R001，本层不重复） |
| **F017** | error\* | S1 | 缺 `constraints.json` 或 constraints check 未通过（L0 冻结约束未定义/未人确认）。未启用布局层时降为 warn |
| **F018** | error | S3.5 | 缺布局候选评分产物（`pcb-dump.json` / `score.json`）或 score 未通过 |
| **F019** | warn | S3.5 | 有布线失败记录（`fails*.txt/log`）但没有 `proposals.json` —— 布线反馈没回流布局 |
| **F020** | error | S3.5 | `constraints.json` 比 `score.json` 新 —— 约束改了没重算候选 |
| **F021** | error | — | native-v2 缺 `.wishpcb/current.json` 或 manifest |
| **F022** | error | — | manifest/证据过期、状态非 passed 或哈希不匹配 |
| **F023** | error | — | 原生执行身份或备份证据无效 |
| **F024** | error | S3 | SCH DRC 未通过或原理图证据缺失 |
| **F025** | error | S4.5 | PCB DRC / 电气验收未通过 |
| **F026** | error | S4.5 | 美观门禁 error 未清零 |
| **F027** | error | S5 | 评审状态机或 P0 ledger 未通过 |
| **F028** | error | S5 | `DESIGN.md` / `BOM.csv` / `CHECKLIST.md` 未同步 |
| **F029** | error | S4.5 | 布线策略非法、未完成或返修闭环未完成 |
| **F030** | error | S5 | 最终导出或必需 fresh verdict 缺失 |

## 四条最容易被低估的

**F012 跳阶段。** 这是本层的核心价值。`design.json` 和 `.epcb2` 都在，但 `req.json` 从来没过 check、
或者锁从来没 freeze —— 这不是"做完了"，是跳过了。补齐上游再继续。

**F005 / F008 / F009 / F020 时序。** 四层 skill 都只看自己那一刻的输入，不看谁先谁后。
需求在冻结后被改过、设计改了没重建 PCB、选型在布局之后动过、约束改了没重算候选 —— 这些错在下游全部表现为
"文件之间对不上"，但根因在顺序。

**F019 布线反馈没回流。** 2026-12-10 空气质量检测仪跑了 7 轮全量重布，失败网络在 13/8/11/8/10/9/13
之间震荡，CLEAR / VIA_COST / 排序方向全调过，**布局一次没动**。根因是 0.4mm 连接器引脚唯一合法出口
被贴脸铜挤掉 0.1mm —— 转个角度就通。只要 `fails*.txt` 存在而没有 `proposals.json`，就是又在布线器里死磕。

**F013 脚本不可用。** 找不到上游脚本时当通过处理，等于把整条链的判定权交给"什么都没跑"。
所以本层一律按未通过处理。

## 每阶段的人工确认点（脚本判不了）

人只在 S1 和 S6 参与，其余阶段全自动 —— 这是 2026-12-11 的明确调整：产品定义与需求完全确认
之后，布局/布线/评审都交给算法，中途不插人。

| 阶段 | 必须由人做的 |
|---|---|
| S1 | 需求摘要 + **L0 冻结约束清单**由用户回"可以"（`confirmed_by` 写入）。不许 Agent 自己确认 |
| S2 | **无人工确认点。** 库存/价格/尺寸来源由 `select.js` 门禁自动判，异常才上报 |
| S3 | legacy：电气与几何质量由生成后端门禁判；native-v2：原理图盲审必须由 fresh reviewer 产出文件化 verdict |
| S3.5 | **无人工确认点。** L0 违反的候选直接作废并报告，不许为过门禁放宽 L0 |
| S4 | **无人工确认点。** 放宽 L0 不再问人 —— 违反就判候选作废；确实要改产品定义才回 S1 |
| S4.5 | 默认 `manual-assisted` 时人工/辅助布线本身需要人完成；门禁只读终态与证据，不放行 `manual-required` |
| S5 | 评审者必须无继承上下文（fresh sub-agent 读 `pkg.json`） |
| S6 | 1:1 纸样真打印贴实物比划（物理验证，不是决策参与）；打样决定权在用户 |

## 硬规则（不可协商）

1. **不含领域规则。** 需要判据就去调上游脚本，不许复制进来。
2. **只读。** 不写工程目录、不 freeze、不改坐标、不出图。
3. **上游脚本不可用 = 未通过。** 绝不当成通过。
4. **exit 1 不许进下一阶段。**
5. **不许说"可以打样"。** 纸样与人工签字在 S6，本层结构上给不出这个结论。
6. **人只在 S1 和 S6 参与。** 不许把"问用户要不要放宽约束"当成解决路径 —— L0 违反就是候选作废。
7. **布线失败必须先出布局提案。** 有 `fails*.txt` 没 `proposals.json`，不许继续调布线器参数。
8. **L0 冻结约束不许被任何阶段放宽。** 要改只能回 S1 重新走人确认。

## 常见错误

| 症状 | 原因 | 处置 |
|---|---|---|
| F013 报脚本不可用 | 路径不对 | 设对应环境变量指向 scripts 目录 |
| F012 报跳阶段 | 手工跳过 S1/S2 直接画板 | 补 `req.json` + 冻结锁，再重跑 |
| F005 报 req 比锁新 | 冻结后又改了需求 | 重跑 `select.js check` + `freeze` |
| F009 一直警告 | 选型锁在布局后动过 | 重跑 `mech.js check`；要卡死就加 `--strict` |
| F016 报多份副本 | 工程根与交付包各一份 | 本层取 `--deliver` 内那份，其次最浅；一致性交给 `review.js` 的 R001 |
| F017 warn 但想启用布局层 | 工程里没 `constraints.json` | `placement.js constraints derive --req req.json --out constraints.json`，逐条结构化 + 人确认 |
| F018 报缺评分产物 | 只放了布局没跑候选评分 | `placement.js candidates ... && placement.js score ...`，命令在 finding 的 fix 里 |
| F019 警告 | 布线失败后直接调参数 | 先跑 `placement.js propose` 出布局提案，再决定动不动布线器 |
| F020 报约束比候选新 | 改了 L0 没重算 | 回 `pcb-placement` 重跑 candidates + score |
| 门禁显示"未运行" | 入口条件不满足（按设计不跑） | 先补上游阶段 |
| 门禁显示"未启用" | 无 constraints.json 且未加 `--placement` | 老工程兼容行为；新工程应该启用 |
| F014 报缺纸样 | 只有 SVG 没打印 | 真打印出来贴实物比划 |
| F016 报的 pcb 份数很多 | `work/` 下留了二十多份试验板 | 清掉试验目录；本层只取权威一份，不代表其余已同步 |

## 产物选取规则（2026-12-08 实测后加严）

选错一份文件，后面所有时序判定都是错的，所以顺序写死：

1. **落在 `--deliver` 里的优先** —— 用户显式指定的交付包最权威。
2. **路径最浅的** —— 根目录 > 交付包 > `work/` 试验目录。
3. **同深度取 mtime 最新。**

**归档与临时目录直接排除**，不进候选：`.git` `node_modules` `.workbuddy` `_archive*` `archive*` `_trash` `trash` `backup*` `old*` `tmp` `temp`。

实测踩过的坑：本工程有 27 份 `.epcb2`，同深度时字母序把 `_archive_2layer` 排在 `deliver_v3` 前面，于是 F008 拿归档件（12-04 16:05）跟 `design.json`（12-05 01:10）比时间，报出"设计改了没重建 PCB"的**假阳性** —— 而真正的 `deliver_v3/pcb/PCB1.epcb2` 是 12-05 01:12，比 design 新，F008 根本不该报。假阳性会让用户去重建一块没问题的板。

## 门禁入口条件

**S4 的入口是 `req.js check` 与 `select.js check` 都 exit 0、`frozen=true`，且布局候选层通过（启用时），不是只看 `frozen`。**

实测踩过的坑：假锁 `{"frozen":true,"items":[]}` 能过 `frozen` 判定，于是 S4/S5 被放行，报告一边报 F012"上游从未通过、后面的通过没有基准"，一边自己给出了 F011 评审结论 —— 自相矛盾。现在上游未通过时 S4/S5 一律不跑，门禁区显示"未运行（上游 S1/S2 未通过，不放行）"。

2026-12-11 起追加一条：布局候选层启用且未通过时，S4 同样不跑，显示"未运行（布局候选层未通过，不放行）"。理由相同 —— 机械门禁判的是一套没经过 L0 约束检验、没评分选优的坐标，判了也是假绿。

## 环境变量语义

`PCB_REQUIREMENTS_SCRIPTS` / `PCB_PLACEMENT_SCRIPTS` / `PCB_LAYOUT_RULES_SCRIPTS` / `PCB_DESIGN_REVIEW_SCRIPTS` **给了就独占，不回退默认路径。**

早期实现把它当第一候选、不存在就回退，后果是用户指定的实现会被静默换成默认的，而且 F013「脚本不可用按未通过处理」这条承诺永远触发不了。现在路径不存在直接返回不可用，报 F013 并卡住下游。

## 参考文档

- `references/handoff-contract.md` — 七阶段的交接契约：谁产出、谁消费、缺了会怎样

## 回归测试

```bash
node $SKILLS/pcb-flow/tests/all.js          # 六个 skill 全跑（源码当前 512 个领域用例；安装目录以重装后实际输出为准）
node $SKILLS/pcb-flow/tests/all.js flow     # 只跑本层
node $SKILLS/pcb-flow/tests/run.js          # 同上，直接跑本层套件
```

512 个用例（requirements 52 / exec 124 / layout-rules 168 / design-review 37 / placement 64 / flow 67），全部用合成 fixture 写在系统临时目录，跑完清理，**绝不读写真实工程**。

共享工具在 `tests/lib/`：

- `harness.js` — 断言（`code`/`hasCode`/`noCode`/`eq`）、`Suite`、临时目录（漏了 `finally` 也有退出兜底）
- `fixtures.js` — 合成 `.epcb2` 生成器、能过 `req.js check` 的 `goodReq()`、能过 `select.js check` 的 `goodLock()`、可控 exit code 的假上游脚本

**改脚本前先跑一遍。** 每个 12-08 抓出的 bug 都有专门的回归用例（用例名带 `BUG1/BUG2/BUG3 回归`），改回去就会红。已用变异测试验证过：把修复逐一退回旧行为，对应用例全部变红 —— 全绿不是因为断言太松。

要加用例就照现有格式：造一个只改一处的 fixture，断言具体的 exit code 或 finding code。**断言"没有报错"等于没测。**
