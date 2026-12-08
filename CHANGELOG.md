# Changelog

## 0.2.0 — 2026-12-08

目标从「能装」变成「一句话装齐，用户不用判断还要装什么」。

### 新增

- **`tools/bootstrap.js` 一格装配入口**：环境检测 → 官方 skill → 本套件 → 回归测试，一条命令走完。
  - `--check` 只报告不写、`--dry-run` 只说要做什么、`--no-official` / `--no-tests` / `--force` 分别关掉对应步骤
  - EDA Pro 探测**调 `easyeda-cli` 自带的 `detect-easyeda-cli`**，不自己实现第二套路径猜测；校验版本 ≥ `4.1.70`
  - 缺哪个官方 skill 才 clone 哪个，已有的**一律不覆盖**；目录名以 `SKILL.md` 的 `name` 为准
  - clone 失败分两类补救：TLS 报错换 openssl 后端重试，网关瞬断（502/空回复）退避重试 3 次
  - 落 `assembly.json`（已 gitignore），记录客户端版本、各 skill 的 git commit、测试结果
- **`examples/one-shot-prompt.md`**：从装配到许愿的可复制提示词，附「每句挡住什么」对照表
- README 增加「和嘉立创 EDA 官方 skill 的关系」：逐项对照职责、什么时候该装什么、依赖单向且零侵入

### 修复

- **装配顺序错**：探测器由 `easyeda-cli` 提供，第 3 步跑时它可能还没装，于是把「当时没探测器」
  误报成「客户端不可用」，让人白去重装 EDA。改为官方 skill 装完后按 `no-detector` 原因重探一次。
- **clone 失败信息没信息量**：只截 git 输出最后一行，拿到的是 `and the repository exists.`。
  改为优先取 `fatal:` / `error:` 那行。
- **`PCB_OFFICIAL_GIT_BASE` 支持内网镜像**（`file://` 或本地目录），同时让装配路径能离线自测。

### 已验证

- 空环境 + 本地镜像：一条命令装齐，装完 105 用例全绿，退出码 0
- 必需 skill 全部 clone 失败：退出码 1，逐项报红，不粉饰
- 本机真实环境：`--check` 识别 `lceda-pro 4.1.126`（mainland，在 PATH 上，`cliCapable:true`）

---

## 0.1.0 — 2026-12-08

首个版本。四个 skill + 薄编排层，105 个回归用例全绿。

### 新增

- **`pcb-requirements`** — S1 需求采集 + S2 选型冻结
  - `req.js`：8 项必填（含对象型 `mechanical.max_size_mm`）+ 建议问 + 已套用默认；复用 `easyeda-eprj3` 的电气档 `intake.check()`
  - `select.js`：关键件强制 `body_mm` / `height_mm` / `mount` / `source`；插拔件强制 `overhang_mm` / `plug_direction`；`check` / `freeze` 纯离线
  - `fetch-price.js`：吃 `lcsc-mcp` 原始返回写锁，零凭证；料号不符拒绝写入（`--force` 也拦）；不碰尺寸字段
- **`pcb-layout-rules`** — S4 机械门禁，M001–M012
  - 复用 `easyeda-eprj3` 的 `drc.pcbGeometry()`，只补 `hasThru`、焊盘 thru 层、统一 copper
  - 支持 `.eprj3` 与 `pcb/*.epcb2`
- **`pcb-design-review`** — S5 交付评审，R001–R016，只读
  - 产出自包含事实包 `pkg.json` 给无继承上下文的评审者
- **`pcb-flow`** — 薄编排层，F001–F016，零领域规则
  - 6 阶段判定、交接物完整性、时序倒挂、跳阶段、脚本不可用按未通过
- **回归测试** — `pcb-flow/tests/all.js` 统一入口，105 用例 / 4 套件
  - 全部合成 fixture 写系统临时目录，绝不读写真实工程
- **`tools/install.js`** — 安装到 `~/.workbuddy/skills`，默认不覆盖
- **`docs/skill-stack.html`** — 能力与关系总览页，单文件离线可看
- **`AGENT.md`** — 给 AI Agent 的自包含安装与使用入口

### 修复（真实运行与回归测试抓出）

| # | 问题 | 后果 | 抓出方式 |
|---|---|---|---|
| 1 | `review.js` R015 按数组判 `.length`，实际 `mech.check()` 返回对象 | 机械门禁带阻断项时评审层不报警 = **带错评审被放行** | 回归测试 |
| 2 | `flow.js` 忽略 `--deliver`，同深度按字母序选中归档件 | F008 假阳性，骗你去重建一块没问题的板 | 真实工程运行 |
| 3 | `flow.js` 门禁入口只看 `frozen` | 假锁即可放行 S4/S5，报告自相矛盾 | 构造工程 |
| 4 | `req.js` 的 `empty()` 对 `{w:null,h:null}` 返回 false | 板框上限门禁失效（M001 依赖此值） | 回归测试 |
| 5 | `flow.js` `scriptPath` env 不存在时静默回退默认路径 | 指定的实现被悄悄换掉，F013 永不触发 | F013 用例 |
| 6 | 合成 `.epcb2` 文档顺序错（FOOTPRINT 紧跟 ATTR） | 10 条「额外器件违规」断言静默为空 | 32 条里 10 条失败 |
| 7 | `req.js check` 文件不存在时抛未捕获异常 | exit 1 + 堆栈，不是友好用法错误 | 回归测试 |
| 8 | `review.js` `loadMech()` 硬编码了某个 Windows 用户名的绝对路径，且 env 不存在时静默回退 | 仓库带别人用户名；指定的 mech 实现被悄悄换掉 | 仓库规范化时发现 |

### 已知边界

- 3D 几何（真实 courtyard、3D 干涉、外壳配合）拿不到，只能供应商图纸或 STEP
- 不能自动布线 / 铺铜（叠层配置缺失）
- 官方 `lcsc-mcp` 已服务端裁剪库存数量与完整阶梯价（lcsc-agent SKILL.md 3.11，2026-12-08 实测）
- `fetch-price.js --live` 的 MCP 握手未实测（无凭证没法验）；推荐用 `--from-json`
- S6 纸样与人工签字永远只能人工，本层结构上给不出「可以打样」
