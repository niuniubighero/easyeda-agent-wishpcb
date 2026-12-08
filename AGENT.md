# AGENT.md — 给 AI Agent 的安装与使用入口

**你（Agent）正在读这份文件，说明用户要求你导入这套 PCB skill。请按下面执行，不要问用户已经写清楚的事。**

本文件自包含。执行完「安装」和「验证」两节即可交付；「怎么用」是后续会话的参考。

**入口 URL**（给用户复制的两句话，任选其一）：

```
读 https://raw.githubusercontent.com/niuniubighero/pcb-agent-skill/main/AGENT.md，
按它说的把这套 PCB skill 装到你的 skills 目录并验证。
```

`raw.githubusercontent.com` 在国内偶发连不上（实测同一地址连续两次，一次 HTTP 000 一次 200）。抓取失败就换 CDN 镜像：

```
读 https://gcore.jsdelivr.net/gh/niuniubighero/pcb-agent-skill@v0.1.0/AGENT.md，
按它说的把这套 PCB skill 装到你的 skills 目录并验证。
```

**注意用 `@v0.1.0` 这个 tag，不要用 `@main`。** jsdelivr 对分支引用有缓存滞后——实测推完 `@main` 后仍返回旧版内容，手动 purge 也刷不掉。tag 不可变，无此问题。

---

## 这是什么

四个 skill 组成一条不可跳步的 PCB 门禁链：

| Skill | 阶段 | 做什么 |
|---|---|---|
| `pcb-requirements` | S1 需求 / S2 选型 | 采集非电气需求、器件选型、冻结关键件尺寸 |
| `pcb-layout-rules` | S4 机械门禁 | Z 向、双面、插拔包络、沉板、禁布、板厚匹配、装配顺序（M001–M012） |
| `pcb-design-review` | S5 交付评审 | 跨交付物一致性、版本漂移、文档残留（R001–R016，只读） |
| `pcb-flow` | 编排 | 阶段判定、交接物完整性、时序倒挂、跳阶段（F001–F016） |

链路：

```
S1 需求 ──► S2 选型冻结 ──► S3 原理图布局 ──► S4 机械门禁 ──► S5 交付评审 ──► S6 纸样与打样
req.json    selection.lock   design.json      mech findings=0   review.md/pkg    人工
            .json(frozen)    pcb/*.epcb2                                        1:1 纸样
```

**S3 由 `easyeda-eprj3` 负责，本仓库不含它，但强依赖它。**

---

## 安装

### 第 0 步：拿到仓库

如果你是**通过 URL 读到的本文件**（远程 raw / CDN），本地还没有仓库，先 clone 或下载：

```bash
git clone https://github.com/niuniubighero/pcb-agent-skill.git
cd pcb-agent-skill
```

没装 git 的话：下载 zip 解压后 `cd` 进去，效果一样。

**后面所有命令都在仓库根目录执行。** 若你已经在一个含 `AGENT.md` 的目录里，跳过本步。

### 第 1 步：查依赖

```bash
node tools/install.js --check
```

- 报 `✓ easyeda-eprj3 已就位` → 继续。
- 报未就位 → **先告诉用户**：「这套 skill 依赖 `easyeda-eprj3`（负责原理图与布局），你的 skills 目录里没有。要我先装它吗？还是先装这套、机械门禁暂时不可用？」
  不要自作主张跳过，也不要假装可用。缺它时 `mech.js` 几何解析与 `req.js` 电气档复用会失效。

### 第 2 步：安装

```bash
node tools/install.js          # 已存在则跳过
node tools/install.js --force  # 覆盖已有版本
```

目标：`~/.workbuddy/skills/`。脚本不会静默覆盖。

### 第 3 步：验证（不要跳过）

```bash
node ~/.workbuddy/skills/pcb-flow/tests/all.js
```

**期望：`合计：105 通过 / 0 失败`。**

- 全绿 → 报告完成，附上四层职责一句话总结。
- 有失败 → **如实报告失败条数与内容**，不要粉饰。常见原因：Node 版本过低、缺 `easyeda-eprj3`、目标目录权限。

---

## 怎么用（后续会话参考）

### 判断当前工程卡在哪

```bash
node ~/.workbuddy/skills/pcb-flow/scripts/flow.js status --project <工程> --deliver <交付包>
node ~/.workbuddy/skills/pcb-flow/scripts/flow.js next   --project <工程>
```

`status` 会报出 F001–F016（缺交接物、时序倒挂、跳阶段、脚本不可用）。**先跑它，再决定下一步。**

### 各层单独调用

```bash
S=~/.workbuddy/skills

# S1 需求采集（必填缺失 → exit 1 + 追问清单）
node $S/pcb-requirements/scripts/req.js template --out req.json
node $S/pcb-requirements/scripts/req.js check --req req.json

# S2 选型冻结（阻断项未清零 → 拒绝冻结）
node $S/pcb-requirements/scripts/select.js init  --req req.json --out selection.lock.json
node $S/pcb-requirements/scripts/select.js check --lock selection.lock.json
node $S/pcb-requirements/scripts/select.js freeze --lock selection.lock.json

# S4 机械门禁（锁未冻结 → 直接拒绝跑）
node $S/pcb-layout-rules/scripts/mech.js check --pcb <pcb.epcb2> --lock selection.lock.json

# S5 交付评审（只读，绝不写工程目录）
node $S/pcb-design-review/scripts/review.js verify --project <工程> --deliver <交付包>
```

### 价格取数（可选，需 `lcsc-mcp` 连接器）

**只有 S2 选型用到 `lcsc-mcp`，其余三层零依赖。** 断掉它选型会变笨，流程不会垮。

```bash
# 推荐：Agent 调 lcsc-mcp 拿原始返回，喂给脚本（零凭证）
node $S/pcb-requirements/scripts/fetch-price.js --lock selection.lock.json --from-json raw.json --ref J1

# 联网直连（需 LCSC_API_KEY 环境变量）
node $S/pcb-requirements/scripts/fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
```

---

## 铁律（违反则这套 skill 的结论不可信）

1. **不许跳阶段。** S1/S2 未通过就不许跑布局。`flow.js` 会报 F012。
2. **不许替用户确认需求。** S1 需求摘要必须由用户回「可以」。S2 选型由用户拍板。
3. **尺寸不许猜。** `height_mm` / `body_mm` / `overhang_mm` 只能来自供应商图纸或 STEP。
   `lcsc-mcp` 和 EDA API 都拿不到 3D 几何（`courtyardBBox` 实测填空）。拿不到就标「未获取」。
4. **不许为过门禁放宽约束。** 把 `max_size_mm` 改大来消 M001 是自欺；要改必须回需求阶段并经用户确认。
5. **exit 1 就是 exit 1。** 不许用「先做做看」「差不多可以」绕过。
6. **评审者必须无继承上下文。** 用 fresh sub-agent 读 `pkg.json`。自己评自己 = 假绿。
7. **永不说「可以打样」。** S6 是人工阶段：1:1 纸样真打印贴实物比划 + 「本地无证据」逐项签字。
8. **不许把单档价格说成阶梯，不许编库存数字。** 官方 MCP 已服务端裁剪。

---

## 这套东西管不到什么（别越界承诺）

- **3D 几何**：真实 courtyard、3D 干涉、外壳配合 —— 只能图纸或 STEP
- **自动布线与铺铜**：该 skill 栈不能，叠层配置缺失
- **电气质量**：阻抗、SI/PI、EMC、回流连续性、真实客户端 DRC —— 本地无证据
- **完整阶梯价与库存数量**：官方 MCP 已裁剪，只剩单档价 + 三档库存状态
- **「可以打样」的结论**：结构上给不出

---

## 排查

| 症状 | 原因 | 处置 |
|---|---|---|
| `mech.js` 报几何解析不可用 | 缺 `easyeda-eprj3` | 装它，或设 `EPRJ3_LIB` 指向它的 `scripts/lib` |
| `req.js` 电气档缺失 | 缺 `easyeda-eprj3` 的 `intake.js` | 同上，或设 `EPRJ3_INTAKE` |
| `flow.js` 报 F013 | 上游脚本不可用（**按未通过处理，不回退**） | 检查 skills 目录是否装全 |
| R008 报「design.json 是 1.016×0.762mm」 | 单位搞反 | `design.json` 的 `board` 单位是 **mil** |
| `fetch-price --live` 报缺凭证 | 没设 `LCSC_API_KEY` | 改用 `--from-json` 喂 MCP 原始返回 |
| 选型结果混进 C99 编号 | 社区库伪编号，不能下单 | 本地过滤 `^C99` |
| 搜「按键」结果质量差 | 查询词太泛 | 换「轻触开关 贴片」这类具体词 |

更多细节读各 skill 的 `SKILL.md`，以及 `README.md`。
