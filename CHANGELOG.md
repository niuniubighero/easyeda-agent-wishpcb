# Changelog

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
| 8 | `review.js` `loadMech()` 硬编码 `C:/Users/92858/...` 且 env 不存在时静默回退 | 仓库带别人用户名；指定的 mech 实现被悄悄换掉 | 仓库规范化时发现 |

### 已知边界

- 3D 几何（真实 courtyard、3D 干涉、外壳配合）拿不到，只能供应商图纸或 STEP
- 不能自动布线 / 铺铜（叠层配置缺失）
- 官方 `lcsc-mcp` 已服务端裁剪库存数量与完整阶梯价（lcsc-agent SKILL.md 3.11，2026-12-08 实测）
- `fetch-price.js --live` 的 MCP 握手未实测（无凭证没法验）；推荐用 `--from-json`
- S6 纸样与人工签字永远只能人工，本层结构上给不出「可以打样」
