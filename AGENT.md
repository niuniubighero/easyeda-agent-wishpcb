# AGENT.md — 给 AI Agent 的安装与使用入口

**你（Agent）正在读这份文件，说明用户要求你导入这套 PCB skill。请按下面执行，不要问用户已经写清楚的事。**

本文件自包含。执行完「安装」和「验证」两节即可交付；「怎么用」是后续会话的参考。

**入口 URL**（给用户复制的两句话，任选其一）：

```
读 https://raw.githubusercontent.com/niuniubighero/easyeda-agent-wishpcb/main/AGENT.md，
按它说的把这套 PCB skill 装到你的 skills 目录并验证。
```

`raw.githubusercontent.com` 在国内偶发连不上（实测同一地址连续两次，一次 HTTP 000 一次 200）。抓取失败就换 CDN 镜像：

```
读 https://gcore.jsdelivr.net/gh/niuniubighero/easyeda-agent-wishpcb@v0.5.1/AGENT.md，
按它说的把这套 PCB skill 装到你的 skills 目录并验证。
```

**注意用 `@v0.5.1` 这个 tag，不要用 `@main`。** jsdelivr 对分支引用有缓存滞后——实测推完 `@main` 后仍返回旧版内容，手动 purge 也刷不掉。tag 不可变，无此问题。

---

## 这是什么

六个 skill 组成一条不可跳步的 PCB 门禁链：

| Skill | 阶段 | 做什么 |
|---|---|---|
| `pcb-requirements` | S1 需求 / S2 选型 | 采集非电气需求、结构化布局约束（`placement[]`）、器件选型、冻结关键件尺寸 |
| `pcb-exec` | S3/S3.5/S4.5 原生执行 | 嘉立创/EasyEDA Pro CLI 安全桥：白名单写入、身份守卫、可验证备份、DRC/网表/铜/覆铜读回、run 级证据 |
| `pcb-placement` | S3.5 布局候选 | 四级约束（L0 冻结/L1 功能/L2 可布性/L3 美观）、多候选生成、字典序评分、布线失败→布局提案（C/P 系列） |
| `pcb-layout-rules` | S4/S4.5 门禁 | 机械 M001–M016、电气 E001–E010、美观 A001–A008 |
| `pcb-design-review` | S5 交付评审 | 跨交付物一致性、版本漂移、文档残留、fresh verdict、P0/P1 ledger、三文档同步（R001–R023，只读） |
| `pcb-flow` | 编排 | 阶段判定、交接物完整性、时序倒挂、跳阶段、native-v2 证据门禁（F001–F030） |

链路：

```
S1 需求 ─► S2 选型冻结 ─► S3 原理图生成/盲审 ─► S3.5 PCB 布局候选 ─► S4 机械门禁 ─► S4.5 布线/铺铜/电气/美观 ─► S5 评审/三文档 ─► S6 纸样与打样
req.json   selection.lock  design.json            pcb/*.epcb2          mech=0 error    route completed              review/pkg/verdict    人工
constraints.json(frozen)   exec/sch-drc.json       pcb-dump.json        M013-M016       E001-E010 / A001-A008        ledger/docs-sync       1:1 纸样
                           review/sch-review.json  layout/score.json
```

**S3 的原生写入与证据导出由 `pcb-exec` 负责；首期继续复用仓库外 `easyeda-eprj3` 作为生成后端/几何解析库，但不得绕过 `pcb-exec` 直接写工程。**

**人只在三处参与：S1（需求 + L0 冻结约束确认）、S4.5 的 `manual-assisted` 布线（若未启用自动布线）、S6（纸样物理验证）。** 中间的布局搜索、机械/电气/美观门禁、
评审状态检查全部自动 —— L0 违反就是候选作废，不问人；放宽 L0 属于改产品定义，只能回 S1。

**布局不是一次性产物。** S3.5 生成 N 个候选、字典序评分选优；布线失败必须先经 `placement.js propose`
翻译成布局提案（旋转/内移/禁布环/改层），才允许调布线器参数 —— 这是 2026-12-10 空气质检仪
7 轮重布死磕（失败网络 13→13 震荡，根因是连接器差 0.1mm 出口）的直接教训。

**本套件不绑任何宿主。** `SKILL.md` 是开放标准，装进各家 Agent 的 skills 根都能用；下面的装配脚本会先探测本机有哪些 Agent，再往它们的目录里写。

---

## 安装

### 第 0 步：拿到仓库

如果你是**通过 URL 读到的本文件**（远程 raw / CDN），本地还没有仓库，先 clone 或下载：

```bash
git clone https://github.com/niuniubighero/easyeda-agent-wishpcb.git
cd easyeda-agent-wishpcb
```

没装 git 的话：下载 zip 解压后 `cd` 进去，效果一样。

**后面所有命令都在仓库根目录执行。** 若你已经在一个含 `AGENT.md` 的目录里，跳过本步。

### 第 1 步：一条命令装配

```bash
node tools/bootstrap.js
```

它按顺序做完这些事，**你不需要再去判断「用户还要不要另装别的东西」**：

1. **探测本机 Agent**：15 个候选，看各自的配置根（`~/.claude`、`~/.cursor`、`~/.workbuddy` …）在不在。
   在的就算目标；一个都没探测到会报错并列出候选，**这时不要瞎猜目录**，问用户用哪个
2. 查本机环境：Node ≥ 18、git、平台
3. 调 `easyeda-cli` 自带的官方探测器，定位 EDA Pro 客户端并校验版本 ≥ `4.1.70`
4. 官方 skill 先 clone 进**主目标**（已装官方 skill 最多的那个），再复制到其余目标。
   `easyeda-cli`、`easyeda-eprj3` 必需；`easyeda-api-skill` 建议；
   `easyeda-format-skill`、`easyeda-schematic-review` 可选。已有的**一律不覆盖**
5. 装本套件 6 个 skill 到**每一个**目标，然后跑当前安装目录里的领域用例 + 35 个装配器用例（源码当前为 503 个领域用例；安装目录以重新 bootstrap 后的实际输出为准）
6. 装**立创商城 skill**（`lcsc-agent`，官方 zip 分发）到每一个目标：解压技能包 → 写凭据
   → `tools/list` 自检 13 个工具。**S2 选型靠它拿真实价格，装不上会报红**

第 6 步要 API Key。**先看环境里有没有 `LCSC_API_KEY`，有就用；没有就问用户一次**——
去 https://www.szlcsc.com/lc_agent.html 用立创账号生成，然后：

```bash
node tools/bootstrap.js --lcsc-key <key>
```

**不要自己编 key，也不要把 key 打进对话或日志。** 用户暂时不给，就先装 skill、留空凭据：
`bootstrap` 会明确说「没有凭据，跳过连通自检」，这不影响 4 个 pcb-* skill 的完整性。
`--scope project` 时脚本只装 skill 不写凭据（工程会被提交 / 分享）。

先看会做什么不落地：

```bash
node tools/bootstrap.js --check          # 只检测报告
node tools/bootstrap.js --list-targets   # 只看探测到哪些 Agent
node tools/bootstrap.js --dry-run        # 说出会做什么
```

只装给某一个 Agent（用户明确说了只用一个时）：

```bash
node tools/bootstrap.js --target claude
node tools/bootstrap.js --target claude,workbuddy
PCB_SKILLS_DIR=/opt/skills node tools/bootstrap.js   # 指哪装哪，忽略探测结果
```

**装配成功的样子**：最后一行是 `装配完成（N 个目标：…）。可以开始用了：`，退出码 0。
**装配失败的样子**：最后列出 `✗` 项，退出码 1。这时如实转述，不要粉饰。

### 第 2 步：处理它报出来的问题

| bootstrap 报的 | 你要做的 |
|---|---|
| `没有探测到任何 Agent 的配置根` | **问用户用哪个 Agent**，然后用 `--target <id>` 重跑。`--list-targets` 里的 id 直接可用 |
| `✗ 未找到 EDA Pro 客户端` | **告诉用户去装桌面客户端 v4.1.70+**（国际版 easyeda.com / 国内版 lceda.cn）。**绝不代下载、代安装** |
| `✗ 版本 x.x.x 低于门槛 4.1.70` | 告诉用户要升级客户端，不要用老版本凑 |
| `✗ easyeda-cli / easyeda-eprj3 clone 失败` | 网络问题。把脚本打印的手动命令给用户，或让他开代理后重跑 |
| `! 同时装了国际版与国内版` | **问用户驱动哪一个**。两个版本不能混用会话 |
| `提示：以下目标缺官方 skill` | 那个目标的 `mech.js` 会报「几何解析不可用」。把主目标的 `easyeda-*` 整个拷过去 |

若 `git` 都没装，脚本会打印手动 `git clone` 命令，交给用户手动执行。

**关于立创商城（`lcsc-agent` skill + `lcsc-mcp`）**：S2 选型的事实来源，标准远程 MCP，
**不绑任何宿主**：`https://agent.szlcsc.com/mcp` + `Authorization: Bearer <key>`，
无 token 直接 `401 invalid_token`（实测）。

- 技能包 `https://agent.szlcsc.com/skills/lcsc-agent.zip`，纯指令文档，装进 skills 根就能加载
- 凭据落 `<skill>/.credentials/lcsc_apikey`（600），**不进环境变量、不进对话、不进 git**
- Key 在 https://www.szlcsc.com/lc_agent.html 用立创账号生成
- 装好了但**MCP 还没注册到客户端**时，skill 会引导用户去注册——这一步各家客户端配置文件格式
  不同，`node tools/lcsc.js snippets` 会打印可直接粘贴的片段，**不要替用户改他的配置文件**

没连上时如实说「选型拿不到实时价格与参数表」，**不要因为没连上就说整套装失败了**。

### 第 3 步：验证（不要跳过）

```bash
node <skills 根>/pcb-flow/tests/all.js
```

`<skills 根>` 用 bootstrap 报出来的实际目录，例如 `~/.claude/skills` 或 `~/.workbuddy/skills`。

**期望：源码当前为 `合计：503 通过 / 0 失败`；安装目录重新 bootstrap 后以该目录实际输出为准。**

- 全绿 → 报告完成，附上六层职责一句话总结。
- 有失败 → **如实报告失败条数与内容**，不要粉饰。常见原因：Node 版本过低、缺 `easyeda-eprj3`、目标目录权限。

（`node tools/bootstrap.js` 已经在第 7 步跑过一遍这套用例，这里是在**装好之后的位置**再验一次。
bootstrap 报了失败而你在这里又跑一次仍失败，就是真没装好。）

---

## 怎么用（后续会话参考）

下文的 `$S` 是 skills 根，按实际安装位置填：

```bash
S=~/.workbuddy/skills     # WorkBuddy
S=~/.claude/skills        # Claude Code / Cursor（Cursor 也读这个）
S=~/.codex/skills         # Codex CLI
```

### 判断当前工程卡在哪

```bash
node $S/pcb-flow/scripts/flow.js status --project <工程> --deliver <交付包> [--placement] [--native] [--profile legacy|native-v2] [--route manual-assisted|auto]
node $S/pcb-flow/scripts/flow.js next   --project <工程> [--native] [--route manual-assisted|auto]
```

`status` 会报出 F001–F030（缺交接物、时序倒挂、跳阶段、脚本不可用、布局层缺失、布线反馈未回流、native 证据/电气/美观/评审/三文档未过）。
**先跑它，再决定下一步。** 工程里有 `constraints.json` 或 `score.json` 时布局层自动启用；
`--placement` 强制启用（新工程应该启用）。

### 各层单独调用

```bash
# S1 需求采集（必填缺失 → exit 1 + 追问清单；placement[] 结构化布局约束也在这里体检）
node $S/pcb-requirements/scripts/req.js template --out req.json
node $S/pcb-requirements/scripts/req.js check --req req.json

# S2 选型冻结（阻断项未清零 → 拒绝冻结）
node $S/pcb-requirements/scripts/select.js init  --req req.json --out selection.lock.json
node $S/pcb-requirements/scripts/select.js check --lock selection.lock.json
node $S/pcb-requirements/scripts/select.js freeze --lock selection.lock.json

# S3/S3.5/S4.5 原生执行与证据（唯一写工程入口；计划含写操作而没传 --allow-write 只 dry-run，纯只读计划照常执行）
node $S/pcb-exec/scripts/exec.js detect --json
node $S/pcb-exec/scripts/exec.js run --plan operation-plan.json --project <工程> --session <cli-session> --allow-write

# S3.5 布局候选与评分（四级约束 + N 候选 + 字典序选优 + 布线失败回流）
node $S/pcb-placement/scripts/placement.js constraints derive --req req.json --out constraints.json
node $S/pcb-placement/scripts/placement.js constraints check --constraints constraints.json
node $S/pcb-placement/scripts/placement.js candidates --place pcb-place.json --dump pcb-dump.json --constraints constraints.json --n 8 --out layout
node $S/pcb-placement/scripts/placement.js score --dir layout --dump pcb-dump.json --constraints constraints.json --lock selection.lock.json
node $S/pcb-placement/scripts/placement.js propose --dump pcb-dump.json --constraints constraints.json --fails fails.txt --out proposals.json

# S4 机械门禁（锁未冻结 → 直接拒绝跑；native 加 --native 启用 M013–M016）
node $S/pcb-layout-rules/scripts/mech.js check --pcb <pcb.epcb2> --lock selection.lock.json [--native]

# S4.5 电气/美观门禁（只读 pcb-exec 证据，不启动客户端）
node $S/pcb-layout-rules/scripts/electrical.js check --project <工程> [--stage S3] --json
node $S/pcb-layout-rules/scripts/aesthetics.js check --project <工程> --design design.json --constraints constraints.json --json

# S5 交付评审（只读，绝不写工程目录）
node $S/pcb-design-review/scripts/review.js verify --project <工程> --deliver <交付包> [--native]
node $S/pcb-design-review/scripts/review-state.js verify --project <工程> --stage S5 --json
node $S/pcb-design-review/scripts/docs-sync.js verify --project <工程> --deliver <交付包> --json
```

### 价格取数（S2 需要，凭证两条路）

其余三层零依赖，只有 `fetch-price.js` 联网。

```bash
# 路线 A（零凭证，WorkBuddy 下只能走这条）：Agent 调 MCP 拿原始返回，喂给脚本
node $S/pcb-requirements/scripts/fetch-price.js --lock selection.lock.json --from-json raw.json --ref J1

# 路线 B（脚本自己走 MCP）：手里有 key 时首选
LCSC_API_KEY=xxx node $S/pcb-requirements/scripts/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
LCSC_KEY_FILE=~/.claude/skills/lcsc-agent/.credentials/lcsc_apikey \
  node $S/pcb-requirements/scripts/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
```

凭证只认两个**显式**来源：环境变量，或 `LCSC_KEY_FILE` 指到的那一个文件。**不要自己扫目录找凭据文件**——
工具到处搜凭据，行为上和窃取没有区别。

MCP 端点对任何客户端都一样，没有私有协议：

```
url:    https://agent.szlcsc.com/mcp
header: Authorization: Bearer <LCSC_API_KEY>
```

Claude Code：`claude mcp add --transport http lcsc https://agent.szlcsc.com/mcp --header "Authorization: Bearer $LCSC_API_KEY"`
Cursor：`~/.cursor/mcp.json` 里加 `{"mcpServers":{"lcsc":{"url":"…","headers":{"Authorization":"Bearer ${env:LCSC_API_KEY}"}}}}`
Codex：`~/.codex/config.toml` 里加 `[mcp_servers.lcsc]` + `url` + `bearer_token_env_var = "LCSC_API_KEY"`
WorkBuddy：连接器市场搜「立创商城」，按提示粘 Key。

---

## 铁律（违反则这套 skill 的结论不可信）

1. **不许跳阶段。** S1/S2 未通过就不许跑布局。`flow.js` 会报 F012。
2. **人只在 S1、S4.5 的 manual-assisted 布线和 S6 参与。** S1 需求摘要 + L0 冻结约束清单必须由用户回「可以」并填 `confirmed_by`；
   默认布线策略需要人/辅助工具完成实际布线并重新导出证据；S6 纸样物理验证。其余门禁全自动 —— 不许把「问用户要不要放宽约束」当解决路径。
3. **尺寸不许猜。** `height_mm` / `body_mm` / `overhang_mm` 只能来自供应商图纸或 STEP。
   `lcsc-mcp` 和 EDA API 都拿不到 3D 几何（`courtyardBBox` 实测填空）。拿不到就标「未获取」。
4. **不许为过门禁放宽约束。** L0 冻结约束（板框上限/限高/回流面/禁布区/屏接口在正面/传感器在背面/
   按键在板边/Type-C 开口对外）违反 = 候选作废。把 `max_size_mm` 改大来消 M001 是自欺；
   确实要改产品定义才回 S1 重走人确认。
5. **布线失败必须先出布局提案。** 有 `fails*.txt/log` 没有 `proposals.json`，不许继续调布线器参数
   （F019）。12-10 的 7 轮重布死磕就是反面教材：失败根因是布局（连接器出口差 0.1mm），
   调 CLEAR/VIA_COST/顺序全部无效。
6. **exit 1 就是 exit 1。** 不许用「先做做看」「差不多可以」绕过。
7. **评审者必须无继承上下文。** 用 fresh sub-agent 读 `pkg.json`。自己评自己 = 假绿。
8. **永不说「可以打样」。** S6 是人工阶段：1:1 纸样真打印贴实物比划 + 「本地无证据」逐项签字。
9. **不许把单档价格说成阶梯，不许编库存数字。** 官方 MCP 已服务端裁剪。
10. **不许代用户下载或安装 EDA Pro 客户端，也不许覆盖已装的官方 skill。** 版本不够就升级提示，
    装什么由用户决定；`bootstrap.js` 默认只补缺的、不覆盖已有。
11. **不许往探测不到的目录里装。** 没有 `~/.kimi` 就别造一个 `~/.kimi/skills`。探测不到就问用户，
    或用 `--target` 明确指定 —— 猜错目录的代价是用户以为装好了其实没生效。
12. **Agent 不许自己填 L0 的 `confirmed_by`。** 那是伪造用户确认，C003 的存在就是防这个。

---

## 这套东西管不到什么（别越界承诺）

- **3D 几何**：真实 courtyard、3D 干涉、外壳配合 —— 只能图纸或 STEP
- **自动布线质量保证**：native-v2 可调用客户端自动布线并读回终态/日志，但布线好坏仍必须由电气 DRC、铜拓扑与人工复核判
- **覆铜物理质量**：可重建并读回真实填充，但热阻、阻抗、SI/PI、EMC 仍需专业仿真或实测
- **高频/射频性能**：天线净空只能做几何门禁，不能替代射频实测
- **完整阶梯价与库存数量**：官方 MCP 已裁剪，只剩单档价 + 三档库存状态
- **「可以打样」的结论**：结构上给不出

---

## 排查

| 症状 | 原因 | 处置 |
|---|---|---|
| `mech.js` 报几何解析不可用 | 该 skills 根下缺 `easyeda-eprj3` | 装它，或设 `EPRJ3_LIB` 指向它的 `scripts/lib` |
| `req.js` 电气档缺失 | 同上，缺 `intake.js` | 同上，或设 `EPRJ3_INTAKE` |
| `flow.js` 报 F013 | 上游脚本不可用（**按未通过处理，不回退**） | 检查该 skills 根下六个 skill 是否装全 |
| `flow.js` 报 F021/F022/F023 | native-v2 的 `.wishpcb/current.json`、manifest、身份或备份证据无效 | 重新运行 `pcb-exec run`；不要手工编辑 `.wishpcb` |
| `flow.js` 报 F024–F030 | 原生电气/美观/布线/评审/三文档门禁未过 | 按 finding 指向的 `pcb-exec` / `pcb-layout-rules` / `pcb-design-review` 命令修复 |
| `flow.js` 报 F017/F018 | 布局层产物缺失 | 按 finding 的 fix 跑 `placement.js constraints/candidates/score` |
| 装完某个 Agent 里看不到 skill | 该 Agent 不读这个目录 | `node tools/install.js --list-targets` 看它的实际路径；Cursor 也读 `~/.claude/skills`，可只装那里 |
| R008 报「design.json 是 1.016×0.762mm」 | 单位搞反 | `design.json` 的 `board` 单位是 **mil** |
| `fetch-price --live` 报缺凭证 | 没给凭证 | 设 `LCSC_API_KEY`，或 `LCSC_KEY_FILE` 指到凭据文件，或改用 `--from-json` |
| 装配第 7 步报「下载失败」 | 连不上 `agent.szlcsc.com` | 浏览器直接下那个 zip，解压后把 `lcsc-agent` 目录放进 skills 根；或换网络重跑 |
| 立创自检报「鉴权失败 401」 | key 无效或过期 | 去 https://www.szlcsc.com/lc_agent.html 重新生成，`--lcsc-key` 重跑（凭据原地覆盖） |
| 选型结果混进 C99 编号 | 社区库伪编号，不能下单 | 本地过滤 `^C99` |
| 搜「按键」结果质量差 | 查询词太泛 | 换「轻触开关 贴片」这类具体词 |

更多细节读各 skill 的 `SKILL.md`，以及 `README.md`。
装配完成后要让 Agent 实际做一块板，用 `examples/one-shot-prompt.md` 的模板 —— 那里面每句都对着一个踩过的坑。
