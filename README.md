# pcb-agent-skill

让 AI Agent 做 PCB 时**不靠运气**的一组 skill。

不是「让 Agent 画得像 PCB」，而是让物理世界的规则变成**可执行的门禁**：需求先被逼出来，
尺寸先被冻结，机械干涉由机器判定，交付前由无继承上下文的评审者复核。每一层都不许自己给自己发合格证。

> 这套东西存在的原因：2026-12-04 的 ESP32-S3 项目返工 8 轮。原理图没问题，布局阶段崩盘。
> 根因不是电气需求不清，而是**非电气需求从未被采集**、**物理规则被系统性忽略**、**验证是自证式的**。

---

## 和嘉立创 EDA 官方 skill 的关系

**本套件不画图、不布线、不导 Gerber，也不碰官方 skill 的一行代码。**
它是叠在官方工具链之上的**门禁层**：官方 skill 让 Agent 会干活，本套件让 Agent 干的活被验收。

官方 skill 在 GitHub 的 [`easyeda`](https://github.com/easyeda) 组织下，共 8 个仓库
（`easyeda-cli-skill`、`easyeda-eprj3-skill`、`easyeda-api-skill`、`easyeda-format-skill`、
`easyeda-schematic-review-skill`、`easyeda-enhanced-schematic-skill`、`extension-dev-skill`、`spice-model-skill`）。
本套件只依赖前两个（必需）与第三个（建议）。

| 关注点 | 官方 easyeda skill | 本套件 pcb-agent-skill |
|---|---|---|
| 探测 / 驱动 EDA Pro 客户端 | ✅ `easyeda-cli`（自带 `detect-easyeda-cli`） | ❌ 直接调它的探测器，不自己实现第二套路径猜测 |
| 读写原理图 / PCB / 布线 | ✅ `easyeda-eprj3`、`easyeda-api-skill` | ❌ |
| ERC / DRC / 网表比对 / 导出制造文件 | ✅ 官方原生 | ❌ 不替代，也不出第二套结论 |
| 原理图评审（图本身画得对不对） | ✅ `easyeda-schematic-review` | ❌ 不重复 |
| 非电气需求采集与选型冻结 | ❌ 结构上不做 | ✅ S1 / S2 |
| 机械门禁（Z 向、双面、插拔包络、沉板、板厚） | ❌ 结构上不做 | ✅ S4（M001–M012） |
| 跨交付物一致性、无继承上下文评审 | ❌ 结构上不做 | ✅ S5（R001–R016） |
| 阶段门禁与交接契约 | ❌ | ✅ S6（F001–F016） |
| 「可以打样」这个结论 | ❌ 永不给 | ❌ 永不给（S6 人工签字） |

**什么时候装什么**

| 你的情况 | 装什么 |
|---|---|
| 想让 Agent 从需求一路走到打样 | 官方 5 个（或至少 cli + eprj3）+ 本套件 |
| 只想让 Agent 帮你画原理图 / PCB | 只装官方 |
| 只想评审别人给的工程、自己不动手画 | 本套件 + `easyeda-eprj3`（`mech.js` 要它的几何解析）+ `easyeda-cli`（定位客户端） |

**依赖方向是单向的**：官方 skill 是本套件 S3 的必需前置；本套件对官方 skill 零侵入，
只读它们的产出（`design.json` / `*.epcb2` / 网表），不改代码、不 fork、不覆盖。

---

## 组成

| Skill | 阶段 | 职责 | 规则 |
|---|---|---|---|
| `pcb-requirements` | S1 需求 / S2 选型 | 采集非电气需求、器件选型、冻结关键件尺寸 | `req.js` / `select.js` / `fetch-price.js` |
| `pcb-layout-rules` | S4 机械门禁 | Z 向、双面、插拔包络、沉板、禁布、板厚匹配、装配顺序 | M001–M012 |
| `pcb-design-review` | S5 交付评审 | 跨交付物一致性、版本漂移、文档残留、评审图标注 | R001–R016 |
| `pcb-flow` | 编排 | 阶段判定、交接物完整性、时序倒挂、跳阶段 | F001–F016 |

**`pcb-flow` 是薄编排层，零领域规则。** 领域判据一律 `spawnSync` 调上游脚本，只读 exit code。
复制判据进来必然和上游漂移；两层给矛盾结论时你无法判断信谁。

### 外部依赖

| 依赖 | 是否必需 | 用途 | 缺失后果 |
|---|---|---|---|
| `easyeda-eprj3` | **必需** | S3 原理图与布局；`mech.js` 与 `req.js` 直接 `require` 它的 `scripts/lib/drc.js`、`eprj3.js`、`intake.js` | 机械门禁与电气档复用失效 |
| `lcsc-mcp`（立创商城） | 可选 | **仅 S2 选型**：检索、比价、参数表、Datasheet 直链、替代料、交期 | 选型变笨（价格/参数/`smtLabel` 拿不到），流程不垮 |

**`lcsc-mcp` 不是运行前提，也不绑任何宿主。** 它是立创自己的远程 MCP：

```
https://agent.szlcsc.com/mcp     # streamable-http
Authorization: Bearer <LCSC_API_KEY>
```

不带 token 直接 `401 invalid_token`（实测 2026-12-08）。Key 在 https://www.szlcsc.com/lc_agent.html
用立创账号自己生成，**不经过 WorkBuddy**。WorkBuddy 只是把它包成了市场里的连接器、顺手替你存了 key。
换句话说：Claude Code、Cursor、Codex、Cline 哪一个都能连，配置写法见下面「立创商城 MCP」。

`pcb-layout-rules` / `pcb-design-review` / `pcb-flow` 的脚本里对它的引用是零
（review 只把 LCSC 编号当数据字段比对，不联网）。

**它也解决不了 M 层最需要的东西**：`height_mm` / `overhang_mm` / 真实 courtyard 一律拿不到
（`courtyardBBox` 系统库实测填空）。这些只能来自供应商图纸或 STEP。12-04 把 1.6mm 当开槽深度，
不是数据源问题，是没人读图。

---

## 六阶段

```
S1 需求采集 ──► S2 选型冻结 ──► S3 原理图与布局 ──► S4 机械门禁 ──► S5 交付评审 ──► S6 纸样与打样
 pcb-requirements  pcb-requirements  easyeda-eprj3    pcb-layout-rules  pcb-design-review    人工
   req.json      selection.lock.json  design.json     mech findings=0   review.md/pkg.json   1:1 纸样
                                      pcb/*.epcb2                                          人工签字
```

| 阶段 | 入口条件 | 出口判据 | 人工确认点 |
|---|---|---|---|
| S1 | 无 | `req.json` 存在且 `req.js check` exit 0 | 需求摘要必须由用户回「可以」，不许 Agent 自己确认 |
| S2 | S1 通过 | `selection.lock.json` 存在、`select.js check` exit 0 且 `frozen=true` | 选型由用户拍板；尺寸必须来自图纸/STEP |
| S3 | S2 通过 | `design.json` 与 `pcb/*.epcb2` 存在 | 电气与几何质量归 eprj3 自己的门禁 |
| S4 | S3 产物齐 + 锁已冻结 + 上游 S1/S2 均通过 | `mech.js check` exit 0 | 放宽约束必须回 S1/S2 并经用户确认 |
| S5 | S4 通过 | `review.js verify` exit 0 且产出 `review.md` / `pkg.json` | 评审者必须无继承上下文 |
| S6 | S5 通过 | 1:1 纸样真打印并贴实物比划；「本地无证据」逐项签字 | **打样决定权在用户。脚本永不说「可以打样」** |

完整交接契约见 [`pcb-flow/references/handoff-contract.md`](pcb-flow/references/handoff-contract.md)。

---

## 快速开始

### 给 AI Agent 一句话导入

把下面这句发给任意 AI Agent（WorkBuddy / Claude Code / Codex / Cursor / Cline / Trae …），它会自己 clone、装、验证：

```
读 https://raw.githubusercontent.com/niuniubighero/pcb-agent-skill/main/AGENT.md，
按它说的把这套 PCB skill 装到你的 skills 目录并验证。
```

`raw.githubusercontent.com` 在国内偶发连不上（实测同一地址连续两次，一次失败一次成功）。抓不到就换 CDN：

```
读 https://gcore.jsdelivr.net/gh/niuniubighero/pcb-agent-skill@v0.3.2/AGENT.md，
按它说的把这套 PCB skill 装到你的 skills 目录并验证。
```

**CDN 用 tag 不要用 `@main`**：jsdelivr 对分支引用有缓存滞后（实测推完仍返旧版，purge 刷不掉），tag 不可变所以没有这个问题。

`AGENT.md` 是给 Agent 读的自包含入口：**探测本机有哪些 Agent → 检测 EDA Pro → 补齐官方 skill → 装本套件 → 跑回归 → 报结果**，
中途不会反问用户已经写明的事。

### 装在哪个目录：不认单一宿主

`SKILL.md` 是开放标准，同一份目录塞进各家 Agent 的 skills 根都能用。安装器**靠实证探测**，
不写死 WorkBuddy：某个 Agent 的配置根（`~/.claude` 这种）在，才往里写。

| Agent | 用户级 | 工程级 |
|---|---|---|
| WorkBuddy | `~/.workbuddy/skills` | `<工程>/.workbuddy/skills` |
| Claude Code | `~/.claude/skills` | `<工程>/.claude/skills` |
| Codex CLI | `~/.codex/skills` | `<工程>/.codex/skills` |
| Cursor | `~/.cursor/skills`（也读 `~/.claude/skills`、`~/.codex/skills`、`~/.agents/skills`） | `<工程>/.cursor/skills` |
| Gemini CLI | `~/.gemini/skills` | `<工程>/.gemini/skills` |
| 通用 `.agents` 根 | `~/.agents/skills`（Cursor / Codex / Antigravity / OpenClaw 都读） | `<工程>/.agents/skills` |
| OpenCode / OpenClaw / Cline / Roo / Windsurf / Trae / Kiro / Continue / Goose | 各自的 `~/.<name>/skills`（路径未逐一核对官方文档，探测到才写） | 多数为 `<工程>/.<name>/skills` |

默认**装到所有探测到的 Agent**，一次到位。不想全装：

```bash
node tools/install.js --list-targets            # 先看探测到什么
node tools/install.js --target claude,workbuddy # 只装这两家
node tools/install.js --target all              # 全装（没探测到也建目录）
node tools/install.js --scope project --root .  # 装进工程的 .claude/skills 等
PCB_SKILLS_DIR=/opt/skills node tools/install.js # 指哪装哪，忽略上面一切
```

**优先顺序有讲究**：`PCB_SKILLS_DIR` 独占 → `--target` 指定 → 自动探测。显式指定一旦给了就只认它，
不静默回退——否则「我以为装这儿了」永远发现不了。

四个 skill 之间按**同级目录**互相找（`mech.js` 找 `../easyeda-eprj3`），所以装在哪个根都成立，
不依赖 `~/.workbuddy`。实测在 `~/.claude/skills` 下 105 个用例全绿。

### 手动安装

**一条命令装齐**（探测目标 → 检测客户端 → 补官方 skill → 装本套件 → 跑回归）：

```bash
git clone https://github.com/niuniubighero/pcb-agent-skill.git
cd pcb-agent-skill

node tools/bootstrap.js            # 全流程装配
node tools/bootstrap.js --check    # 只检测报告，不写任何东西
node tools/bootstrap.js --dry-run  # 说出会做什么，不落地
```

它会做这些事，缺哪步补哪步，已有的一律不覆盖：

| 步骤 | 内容 | 失败时 |
|---|---|---|
| 0–2 | 探测本机 Agent 与目标目录；查 Node ≥18、git、平台；列出官方 skill 状态与 git commit | 一个都没探测到就报错并列出候选，不瞎猜 |
| 3 | 调 `easyeda-cli` 官方探测器定位 EDA Pro，校验版本 ≥ `4.1.70` | 报「装客户端」，**绝不代你下载安装** |
| 5 | 官方 skill 先 clone 进**主目标**（已装官方 skill 最多的那个），再复制到其余目标 | 网络瞬断自动退避重试 3 次；TLS 报错换 openssl 后端重试 |
| 6–7 | 装本套件 4 个 skill，跑 105 个领域用例 + 17 个装配器用例 | 测试没全绿就报红，不当作装好 |

**只装本套件、不动官方 skill**：

```bash
node tools/install.js --check     # 只查依赖
node tools/install.js             # 装到所有探测到的 Agent（已存在则跳过）
node tools/install.js --force     # 覆盖已有
```

装完跑回归确认没装坏（路径换成你实际的 skills 根）：

```bash
node ~/.claude/skills/pcb-flow/tests/all.js
```

装好之后想让 Agent 实际做一块板，用 [`examples/one-shot-prompt.md`](examples/one-shot-prompt.md) 里的模板填空，
那里面每句都对着一个真实踩过的坑。

---

## 立创商城 MCP（可选）

**只服务 S2 选型。** 缺了它流程能跑，只是没有实时价格/参数。

Key 在 https://www.szlcsc.com/lc_agent.html 用立创账号生成（等同于账号凭证，别提交进仓库）。
立创官方页面明确写了「已适配主流 AI 办公与通用 MCP 客户端」，所以下面任何一种都行：

**WorkBuddy** — 连接器市场搜「立创商城」，按提示粘 Key。最省事。

**Claude Code**

```bash
claude mcp add --transport http lcsc https://agent.szlcsc.com/mcp \
  --header "Authorization: Bearer $LCSC_API_KEY"
```

**Cursor**（`~/.cursor/mcp.json`）

```json
{
  "mcpServers": {
    "lcsc": {
      "url": "https://agent.szlcsc.com/mcp",
      "headers": { "Authorization": "Bearer ${env:LCSC_API_KEY}" }
    }
  }
}
```

**Codex CLI**（`~/.codex/config.toml`）

```toml
[mcp_servers.lcsc]
url = "https://agent.szlcsc.com/mcp"
bearer_token_env_var = "LCSC_API_KEY"
```

**任何 MCP 客户端**：streamable-http + `Authorization: Bearer <key>` 就够了，没有私有协议。

### 脚本取价两条路

```bash
# 路线 A（零凭证）：Agent 自己调 MCP 拿原始返回，落成 raw.json，再喂给脚本
node $S/pcb-requirements/scripts/fetch-price.js --lock selection.lock.json --from-json raw.json --ref J1

# 路线 B（脚本自己走 MCP）：只要设了 LCSC_API_KEY，哪个 Agent 下都能跑
LCSC_API_KEY=xxx node $S/pcb-requirements/scripts/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
```

WorkBuddy 里 key 由宿主托管、脚本读不到，所以走 A；**在别的 Agent 下你手里就有 key，B 路线直接可用** ——
这也是「不绑 WorkBuddy」的实际好处。

`LCSC_API_KEY` 填**原始 key 就行**，不要自己加 `Bearer ` 前缀（脚本会加；加了也不会重复）。
key 在 https://www.szlcsc.com/lc_agent.html 用立创账号自己生成。

**B 路线已用真 key 打通**（2026-12-08），实测输出：

```
J1 ← C2906290
  price ← ¥0.2641 / MOQ 5 / 充足 / 1 档
  brand ← SHOU HAN(首韩)
  数据表 2 项，Datasheet 已记录
全部写入成功。
```

握手四步 `initialize` → `notifications/initialized` → `tools/call`（带 `Mcp-Session-Id`）→ SSE 解析全部走通。
这条链路另有本机 mock 服务端做回归（`pcb-requirements/tests/run.js` 两个 `--live` 用例，含「鉴权头写错必 401」的变异验证），
跑测试不需要真 key。

### 在仓库里直接用

```bash
# 看当前工程卡在哪一阶段
node pcb-flow/scripts/flow.js status --project <工程> --deliver <交付包>

# 下一步该做什么
node pcb-flow/scripts/flow.js next --project <工程>

# 单跑某一层
node pcb-requirements/scripts/req.js check --req req.json
node pcb-layout-rules/scripts/mech.js check --pcb <pcb.epcb2> --lock selection.lock.json
node pcb-design-review/scripts/review.js verify --project <工程> --deliver <交付包>
```

### 回归测试

```bash
node pcb-flow/tests/all.js          # 全部 105 用例，约 11s
node pcb-flow/tests/all.js mech     # 只跑一套：req | mech | review | flow
```

失败非零退出。全部用合成 fixture 写在系统临时目录，跑完清理，**绝不读写真实工程**。

---

## 目录结构

```
pcb-agent-skill/
├── pcb-requirements/          S1 需求 + S2 选型
│   ├── SKILL.md
│   ├── scripts/               req.js · select.js · fetch-price.js
│   ├── references/            data-sources.md · selection-rules.md · handoff.md
│   └── tests/run.js           29 用例
├── pcb-layout-rules/          S4 机械门禁
│   ├── scripts/mech.js        M001–M012
│   ├── references/            mech-rules.md · eprj3-gaps.md
│   └── tests/run.js           32 用例
├── pcb-design-review/         S5 交付评审
│   ├── scripts/review.js      R001–R016（只读，绝不写工程目录）
│   ├── references/            review-rubric.md · consistency-rules.md
│   └── tests/run.js           26 用例
├── pcb-flow/                  编排层
│   ├── scripts/flow.js        F001–F016
│   ├── references/handoff-contract.md
│   └── tests/                 all.js 统一入口 · lib/harness.js · lib/fixtures.js · run.js（18 用例）
├── docs/skill-stack.html      能力与关系总览页（单文件，离线可看）
├── examples/one-shot-prompt.md 可复制的提示词：装配 → 许愿一块板 → 卡住了怎么办
├── tools/bootstrap.js         一格装配：探测目标 → 官方 skill → 本套件 → 回归
├── tools/install.js           只装本套件（不动官方 skill），支持多目标
├── tools/targets.js           目标 Agent 探测与 skills 目录解析（候选表 + 实证探测）
├── tools/tests/run.js         装配器自测（17 用例：多目标、不写盘、不覆盖）
└── 参考/                       早期调研资料（cli vs kicad mcp、lcsc 选型 skill）
```

---

## 不可协商的十条

1. **必填需求未齐不许进选型。** `req.js check` exit 1 就是 exit 1。
2. **阻断项未清零不许冻结、不许进布局、不许交付。**
3. **尺寸不许猜。** 拿不到就标「未获取」，去拿图纸或 STEP。
4. **不许为过门禁放宽约束。** 把 `max_size_mm` 改大来消 M001 是自欺。
5. **单面回流 = 背面禁件；插拔件投影区两面禁件。**
6. **沉板连接器必须唇口伸出板边。** 沉板 = 板子插进连接器卡槽，不是「在板边开槽把连接器塞进去」。
7. **接口件焊盘间距不许跳过。** 12-04 就是这么漏的。
8. **评审者必须无继承上下文。** 自己评自己 = 假绿。
9. **门禁不联网。** 联网取数只在 `fetch-price.js`；否则「冻结」退化成「冻结那一刻网络通不通」。
10. **不许把单档价格说成阶梯，不许编库存数字。** 官方 MCP 已服务端裁剪。

---

## 这套东西管什么、不管什么

### 机器能判定的

- 非电气需求是否齐备、板框上限是否被超、限高是否冲突
- 关键件尺寸是否与选型锁一致、板厚与沉板型号是否匹配
- 焊盘到板边间距（含接口件）、Z 向叠放、单双面违规、插拔包络被占、沉板唇口是否出板
- BOM 与 design / PCB 的位号、料号、贴装面、坐标是否一致
- 同名交付物多副本漂移、文档残留已推翻方案、评审图标签错位
- 阶段顺序：跳阶段、时序倒挂、上游未通过就往下走

### 结构上做不到的

- **3D 几何**：真实 courtyard、3D 干涉、外壳配合 —— 只能图纸或 STEP
- **自动布线与铺铜**：该 skill 栈不能，叠层配置缺失，信号布线属手工工作量
- **电气质量**：阻抗、SI/PI、EMC、回流连续性、真实客户端 DRC —— 本地无证据
- **完整阶梯价与库存数量**：官方 MCP 服务端已裁剪，只剩单档价 + 三档库存状态
- **「可以打样」这个结论**：S6 是人工阶段，脚本结构上给不出
- **替代 1:1 纸样**：纸样比划是唯一独立于执行者的验证，不许省

---

## 已知坑

- **`design.json` 的 `board` 单位是 mil**（真实工程 1770×1496），不是 mm。弄反会让 R008 报「design.json 是 1.016×0.762mm」。
- **合成 `.epcb2` 的文档顺序**：所有 `COMPONENT`/`ATTR` 必须在 PCB 文档内，之后才开 `FOOTPRINT` 文档。
  顺序错了 `pcbGeometry` 只解析出 1 个 footprint，所有「额外器件违规」用例会静默变成空断言。
- **`lceda-pro --owner` 不能接 `| head`**（会把桥接带崩）。必须重定向到文件。
- **`search_components` 默认排序质量差**：「LDO 3.3V」前三条可能是 MOSFET。必须大页拉取 + 本地强过滤。
- **EDA 库搜索有 C99 伪编号**（搜「按键」60%），社区库不能下单，本地必须过滤 `^C99`。
- **`searchByProperties` 主路径 404**（客户端 4.1.126），多属性组合筛选不可用。

---

## 版本

当前 `0.3.2`。变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](LICENSE)。可自由使用、修改、再分发，保留版权声明即可。
