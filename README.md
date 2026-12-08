# easyeda-agent-wishpcb

**中文** · [English](README.en.md)

**把 PCB 的非电气约束，变成 AI Agent 绕不过去的门禁。**

电气正确性有 ERC / DRC 兜着，非电气约束——尺寸、限高、双面、插拔包络、沉板唇口——没人兜。
它们通常到布局阶段才暴露，代价是整板重画。这套 skill 把它们前置成可执行判据：
需求先被逼出来，尺寸先被冻结，机械干涉由脚本判定，交付前由一个没有上下文继承的评审者复核。

四个 skill，六个阶段，一条命令装到任何读 `SKILL.md` 的 Agent。当前实现针对 EasyEDA Pro / 嘉立创 EDA。

> 名字里的 `wish` 是入口：你只要说清想要什么。`gate` 是保障：说得含糊、量不出来、装不进去的，脚本不放行。

<img src="docs/pipeline.svg" alt="六阶段流水线：S1 需求采集 → S2 选型冻结 → S3 原理图与布局 → S4 机械门禁 → S5 交付评审 → S6 纸样与打样" width="100%">

---

## 它补的是哪一段

官方 skill 让 Agent **会干活**，本套件让 Agent 干的活**被验收**。两者不重叠，也不互相替代。

| 关注点 | 官方 easyeda skill | 本套件 |
|---|---|---|
| 驱动 EDA Pro、读写原理图 / PCB / 布线 | ✅ | ❌ 直接复用官方探测器，不另做一套路径猜测 |
| ERC / DRC / 网表比对 / 导出制造文件 | ✅ 原生 | ❌ 不重复，也不出第二套结论 |
| 原理图本身画得对不对 | ✅ `easyeda-schematic-review` | ❌ |
| **非电气需求采集与选型冻结** | 结构上不做 | ✅ S1 / S2 |
| **机械门禁**（Z 向、双面、插拔包络、沉板、板厚） | 结构上不做 | ✅ S4 · M001–M012 |
| **跨交付物一致性与无继承上下文评审** | 结构上不做 | ✅ S5 · R001–R016 |
| **阶段门禁与交接契约** | ❌ | ✅ F001–F016 |
| 「可以打样」这个结论 | 永不给 | 永不给（S6 人工签字） |

依赖方向单向：官方 skill 是 S3 的必需前置，本套件对它们**零侵入**——只读产出，不改代码、不 fork、不覆盖。

## 组成

| Skill | 阶段 | 职责 | 入口 |
|---|---|---|---|
| `pcb-requirements` | S1 / S2 | 非电气需求采集、选型、冻结关键件尺寸 | `req.js` · `select.js` · `fetch-price.js` |
| `pcb-layout-rules` | S4 | 限高、双面、插拔包络、沉板、禁布、板厚、装配顺序 | `mech.js` · M001–M012 |
| `pcb-design-review` | S5 | 跨交付物一致性、版本漂移、文档残留、评审图标注 | `review.js` · R001–R016 |
| `pcb-flow` | 编排 | 阶段判定、交接物完整性、时序倒挂、跳阶段 | `flow.js` · F001–F016 |

`pcb-flow` 是**薄编排层，零领域规则**：判据一律 `spawnSync` 调上游脚本、只读 exit code。
把判据复制进来必然与上游漂移，两层给矛盾结论时你无从判断信谁。

每个阶段的入口条件、出口判据与人工确认点，见 [`pcb-flow/references/handoff-contract.md`](pcb-flow/references/handoff-contract.md)。

---

## 快速开始

### 一句话导入

发给任意 AI Agent（Claude Code / WorkBuddy / Codex / Cursor / Cline / Trae …），它自己 clone、装、验证：

```
读 https://gcore.jsdelivr.net/gh/niuniubighero/easyeda-agent-wishpcb@v0.4.2/AGENT.md，
按它说的把这套 PCB skill 装到你的 skills 目录并验证。
```

抓不到就用 raw 地址（国内偶发不稳，两个都试）：

```
读 https://raw.githubusercontent.com/niuniubighero/easyeda-agent-wishpcb/main/AGENT.md，
按它说的把这套 PCB skill 装到你的 skills 目录并验证。
```

CDN 走 tag 不走 `@main`：jsdelivr 对分支引用有缓存滞后，推完仍可能返旧版。

`AGENT.md` 是给 Agent 的自包含入口：探测本机有哪些 Agent → 检测 EDA Pro → 补官方 skill → 装本套件 → 跑回归 → 报结果。中途不会反问已写明的事。

### 一条命令装齐

```bash
git clone https://github.com/niuniubighero/easyeda-agent-wishpcb.git && cd easyeda-agent-wishpcb
node tools/bootstrap.js                          # 装配；缺哪步补哪步，已有的一律不覆盖
node tools/bootstrap.js --lcsc-key <你的 key>    # 同上，并把立创商城 skill 的凭据一起写好
node tools/bootstrap.js --check                  # 只检测，不写盘
node tools/bootstrap.js --dry-run                # 说出会做什么，不落地
```

| 步骤 | 内容 | 失败时 |
|---|---|---|
| 探测 | 本机 Agent 与目标目录、Node ≥ 18、git、平台 | 一个都没探测到就报错并列出候选，不猜路径 |
| 客户端 | 调 `easyeda-cli` 官方探测器定位 EDA Pro，校验 ≥ `4.1.70` | 报「装客户端」，**绝不代你下载安装** |
| 官方 skill | 先 clone 进主目标，再复制到其余目标 | 网络瞬断退避重试 3 次；TLS 报错换 openssl 后端重试 |
| 本套件 | 装 4 个 skill，跑 110 个领域用例 + 22 个装配器用例 | 测试没全绿就报红，不当作装好 |
| 立创 skill | 下官方 zip → 解压到每个目标 → 写凭据 → `tools/list` 自检 | 下载失败给手动步骤，并报红（S2 拿不到真实价格） |

只装本套件、不动官方 skill：`node tools/install.js [--check | --force | --target …]`

### 装在哪个目录

`SKILL.md` 是开放标准，同一份目录塞进各家 skills 根都能用。安装器**靠实证探测**（配置根存在才写），不写死单一宿主。

| Agent | 用户级 | 工程级 |
|---|---|---|
| WorkBuddy | `~/.workbuddy/skills` | `<工程>/.workbuddy/skills` |
| Claude Code | `~/.claude/skills` | `<工程>/.claude/skills` |
| Codex CLI | `~/.codex/skills` | `<工程>/.codex/skills` |
| Cursor | `~/.cursor/skills`（也读 `.claude` / `.codex` / `.agents`） | `<工程>/.cursor/skills` |
| 通用 `.agents` 根 | `~/.agents/skills` | `<工程>/.agents/skills` |
| 其余 10 家（Gemini / OpenCode / OpenClaw / Cline / Roo / Windsurf / Trae / Kiro / Continue / Goose） | `~/.<name>/skills`，探测到才写 | 多为 `<工程>/.<name>/skills` |

```bash
node tools/install.js --list-targets             # 先看探测到什么
node tools/install.js --target claude,workbuddy  # 只装这两家
node tools/install.js --scope project --root .   # 装进工程
PCB_SKILLS_DIR=/opt/skills node tools/install.js # 指哪装哪，忽略其余一切
```

优先级 `PCB_SKILLS_DIR` → `--target` → 自动探测，**显式指定一旦给了就独占**，不静默回退——否则「我以为装这儿了」永远发现不了。

四个 skill 之间按**同级目录**互相找（`mech.js` 找 `../easyeda-eprj3`），所以装在哪个根都成立。已在 `~/.claude/skills`、`~/.codex/skills` 实测 110 用例全绿。

---

## 依赖

### easyeda-eprj3（必需）

S3 的原理图与布局；`mech.js` / `req.js` 直接 `require` 它的 `scripts/lib/drc.js`、`eprj3.js`、`intake.js`。
缺了机械门禁与电气档复用会失效。`bootstrap.js` 会自动装。

### 立创商城 skill + MCP（必需，随装配一起装）

S2 选型的全部事实来源：型号检索、阶梯价、库存状态、参数表、Datasheet、替代料、交期。
`bootstrap.js` 第 7 步自动装它——装不上会报红，因为选型拿不到真实价格就只能靠猜，那不该算「降级可用」。

```bash
node tools/bootstrap.js --lcsc-key <你的 key>   # 装 skill + 落凭据 + 连通自检，一条命令
LCSC_KEY_FILE=~/.lcsc_key node tools/bootstrap.js   # key 已存成文件时用这个，别打进命令行
```

| 项 | 值 |
|---|---|
| 技能包 | `https://agent.szlcsc.com/skills/lcsc-agent.zip`（纯指令文档，任何读 `SKILL.md` 的 Agent 都能加载） |
| MCP | `https://agent.szlcsc.com/mcp` · streamable-http · `Authorization: Bearer <key>` |
| 凭据落盘 | `<skill>/.credentials/lcsc_apikey`，权限 600，跟官方 1.4 规范一致 |
| Key 获取 | https://www.szlcsc.com/lc_agent.html ，立创账号自己生成 |
| 自检 | `initialize → notifications/initialized → tools/list`，校验 13 个工具齐不齐；**只读**，不产生任何业务数据 |

它是立创自己的远程 MCP，**不绑任何宿主**——WorkBuddy、Claude Code、Cursor、Codex 都是同一套配置。
`--scope project` 时只装 skill 不写凭据：那个目录会被提交或被打包分享。
另三个 skill（`pcb-layout-rules` / `pcb-design-review` / `pcb-flow`）的脚本对 MCP 的引用是**零**，只有 `fetch-price.js` 会联网。

<details>
<summary>各客户端配置</summary>

**WorkBuddy** — 连接器市场搜「立创商城」，按提示粘 Key。

**Claude Code**
```bash
claude mcp add --transport http lcsc https://agent.szlcsc.com/mcp \
  --header "Authorization: Bearer $LCSC_API_KEY"
```

**Cursor**（`~/.cursor/mcp.json`）
```json
{ "mcpServers": { "lcsc": {
  "url": "https://agent.szlcsc.com/mcp",
  "headers": { "Authorization": "Bearer ${env:LCSC_API_KEY}" } } } }
```

**Codex CLI**（`~/.codex/config.toml`）
```toml
[mcp_servers.lcsc]
url = "https://agent.szlcsc.com/mcp"
bearer_token_env_var = "LCSC_API_KEY"
```

任何 MCP 客户端都是 streamable-http + `Authorization: Bearer`，没有私有协议。
</details>

**脚本取价两条路**

```bash
# A：零凭证 —— Agent 自己调 MCP 拿原始返回，落成 raw.json 再喂脚本
node $S/fetch-price.js --lock selection.lock.json --from-json raw.json --ref J1

# B：脚本自己走 MCP —— 给一个凭证来源就能跑，哪个 Agent 下都行
LCSC_API_KEY=xxx node $S/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
LCSC_KEY_FILE=~/.claude/skills/lcsc-agent/.credentials/lcsc_apikey \
  node $S/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
```

凭证只认两个**显式**来源：环境变量，或 `LCSC_KEY_FILE` 指到的那一个文件。脚本不会自己翻目录找凭据——
工具到处搜凭据文件，行为上和窃取没区别。

WorkBuddy 里 key 由宿主托管、子进程读不到，走 A；其他 Agent 下你手里就有 key，B 直接可用。
`LCSC_API_KEY` 填**原始 key**，不要自己加 `Bearer ` 前缀（脚本会加）。B 路线已用真 key 打通：

```
J1 ← C2906290
  price ← ¥0.2641 / MOQ 5 / 充足 / 1 档
  brand ← SHOU HAN(首韩)
  数据表 2 项，Datasheet 已记录
```

---

## 边界

| 机器能判定 | 结构上做不到 |
|---|---|
| 非电气需求是否齐备、板框上限是否被超、限高是否冲突 | **3D 几何**：真实 courtyard、3D 干涉、外壳配合——只能图纸或 STEP |
| 关键件尺寸是否与锁一致、板厚与沉板型号是否匹配 | **自动布线与铺铜**：叠层配置缺失，信号布线属手工工作量 |
| 焊盘到板边间距、Z 向叠放、双面违规、插拔包络被占、沉板唇口是否出板 | **电气质量**：阻抗、SI / PI、EMC、回流连续性、真实客户端 DRC |
| BOM 与 design / PCB 的位号、料号、贴装面、坐标是否一致 | **完整阶梯价与库存数量**：官方 MCP 服务端已裁剪，只剩单档价 + 三档状态 |
| 同名交付物多副本漂移、文档残留已推翻方案、评审图标签错位 | **「可以打样」**：S6 是人工阶段，脚本给不出 |
| 跳阶段、时序倒挂、上游未通过就往下走 | **替代 1:1 纸样**：唯一独立于执行者的验证，不许省 |

---

## 硬约束

| 约束 | 违反的后果 |
|---|---|
| 必填需求未齐不许进选型 | `req.js check` exit 1 就是 exit 1，没有「先做着看」 |
| 阻断项未清零不许冻结 / 进布局 / 交付 | 门禁失效，返工从布局阶段开始 |
| 尺寸不许猜 | 拿不到就标「未获取」，去要图纸或 STEP |
| 不许为过门禁放宽约束 | 把 `max_size_mm` 改大来消 M001 是自欺 |
| 单面回流 = 背面禁件；插拔件投影区两面禁件 | 装配顺序死锁 |
| 沉板 = 板子插进连接器卡槽 | 不是「在板边开槽把连接器塞进去」——槽口会被板厚卡死 |
| 接口件焊盘间距不许跳过 | 就是这么漏的，插不进线 |
| 评审者必须无继承上下文 | 自己评自己 = 假绿 |
| 门禁不联网 | 否则「冻结」退化成「冻结那一刻网络通不通」 |
| 不许把单档价格说成阶梯，不许编库存数字 | 官方 MCP 已服务端裁剪，编不出来就是编 |

---

## 已知坑

| 坑 | 说明 |
|---|---|
| `design.json` 的 `board` 单位是 **mil** | 真实工程 1770×1496。当成 mm 会让 R008 报「1.016×0.762mm」 |
| 合成 `.epcb2` 的文档顺序 | 所有 `COMPONENT`/`ATTR` 必须在 PCB 文档内，之后才开 `FOOTPRINT`；顺序错了只解析出 1 个 footprint，用例静默变空断言 |
| `lceda-pro --owner` 不能接管道给 `head` | 会把桥接带崩，必须重定向到文件 |
| `search_components` 默认排序差 | 「LDO 3.3V」前三条可能是 MOSFET，必须大页拉取 + 本地强过滤 |
| EDA 库有 C99 伪编号 | 搜「按键」出现率约 60%，社区库不能下单，本地过滤 `^C99` |
| `searchByProperties` 主路径 404 | 客户端 4.1.126，多属性组合筛选不可用 |

---

## 目录结构

```
easyeda-agent-wishpcb/
├── pcb-requirements/       S1 需求 + S2 选型（scripts/ · references/ · tests/）
├── pcb-layout-rules/       S4 机械门禁 · mech.js（M001–M012）
├── pcb-design-review/      S5 交付评审 · review.js（R001–R016，只读）
├── pcb-flow/               编排 · flow.js（F001–F016）+ 统一测试入口 tests/all.js
├── tools/                  targets.js 目标探测 · install.js 装本套件
│                           bootstrap.js 一格装配 · lcsc.js 立创 skill 安装与自检 · zip.js 解压
├── docs/                   pipeline.svg 流水线图（中文）· pipeline.en.svg · skill-stack.html 能力总览页
├── examples/               one-shot-prompt.md：装配 → 许愿一块板 → 卡住了怎么办
└── 参考/                    早期调研资料（cli vs kicad mcp、lcsc 选型）
```

回归测试：

```bash
node pcb-flow/tests/all.js        # 全部 110 用例，约 12s
node pcb-flow/tests/all.js mech   # 只跑一套：req | mech | review | flow
```

全部用合成 fixture 写在系统临时目录，跑完清理，**绝不读写真实工程**。失败非零退出。

---

## 版本

当前 `0.4.2`，变更记录见 [CHANGELOG.md](CHANGELOG.md)。许可证 [MIT](LICENSE)。
