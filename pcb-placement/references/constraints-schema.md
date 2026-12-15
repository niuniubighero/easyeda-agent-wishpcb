# constraints.json 字段说明（v1）

```json
{
  "schema": "pcb-placement/constraints/1",
  "unit": "mm",
  "board": {
    "outline": { "type": "circle", "cx": 25.65, "cy": 25.65, "r": 25.65 },
    "thickness_mm": 1.6,
    "edge_clear_mm": 0.3,
    "assumed": "可选。写了就说明板框是假定值，check 会报 C011 让人确认"
  },
  "expected_categories": ["display_connector", "sensor", "button", "external_port", "antenna"],
  "levels": { "L0": [], "L1": [], "L2": [], "L3": [] },
  "unparsed": [ { "text": "原始文本", "source": "req.mechanical.keepouts[0]" } ]
}
```

单位一律 **mm**。dump（mil）在入口换算，换算后内部不再出现 mil。

## L0 冻结（违反 = 候选作废）

每条必须有 `id` / `kind` / `source` / `confirmed_by`。`category` 用于 C013 点名。

| kind | 字段 | 判据 | 违规码 |
|---|---|---|---|
| `side_fixed` | `ref`, `side`(`top`/`bottom`) | 器件所在面必须等于 `side` | C024 |
| `at_fixed` | `ref`, `x`, `y`, `rot?`, `tolerance_mm` | 位置偏差 ≤ 容差；给了 `rot` 就必须相等 | C025 / C026 |
| `edge_fixed` | `ref`, `edge`(`x1`/`x2`/`y1`/`y2`), `max_offset_mm` | 器件铜皮包围盒离该边 ≤ 允许值 | C027 |
| `opening_outward` | 同 `edge_fixed` + `rot_allowed: [..]` | 位置贴边 **且** 朝向在允许集合内（开口必须对外） | C027 / C028 |
| `keepout` | `geometry`, `side`(`top`/`bottom`/`both`) | 禁布区内不许有焊盘铜皮 | C021 |
| `height_max` | `side`, `mm` | 该面器件高度 ≤ `mm`（需要选型锁的 `height_mm`） | C023 / C008 |
| `mounting_hole` | `x`, `y`, `d`, `margin_mm` | 孔 + 余量圈内不许有焊盘 | C022 |

板框与板边间距是隐式 L0：任何焊盘铜皮都必须内缩 ≥ `board.edge_clear_mm`（C020）。

`geometry` 支持两种形状：

```json
{ "type": "rect",   "x1": 21.03, "y1": 0, "x2": 30.27, "y2": 5.70 }
{ "type": "circle", "cx": 25.65, "cy": 25.65, "r": 3.0 }
```

## L1 功能电气（违反 = 罚分，排在可布性之前）

| kind | 字段 | 判据 | 码 |
|---|---|---|---|
| `near` | `ref`, `target`, `max_dist_mm` | 两器件中心距 ≤ 上限（去耦紧贴电源脚、晶振紧贴主控） | C031 |
| `min_dist` | `ref`, `target`, `min_dist_mm` | 两器件中心距 ≥ 下限（热源隔离、RF 净空） | C032 |

## L2 可布性（评分项）

| kind | 字段 | 用途 |
|---|---|---|
| `clear` | `mm` | 走线到焊盘的最小间距（默认 0.16mm ≈ 6.3mil） |
| `probe` | `mm` | 引脚出口探测距离（默认 1.0mm） |
| `escape_margin` | `pitch_mm`, `min_clear_mm` | 细间距器件的额外留铜。**按 pitch 自动匹配**，0.4mm → 约 0.234mm（9.2mil） |
| `long_net` | `mm` | 超过这个长度的网络算长网络（切平面风险） |
| `density_cell` | `mm` | 密度分桶边长 |

## L3 美观（最后才看）

| kind | 字段 | 用途 |
|---|---|---|
| `grid` | `mm` | 器件坐标吸附栅格 |
| `align_tol` | `mm` | 成行成列判定容差 |

## electrical（显式电气规则，可选，不属于四级布局约束）

这一块不参与候选生成与评分，只是**把上游冻结的制造厂阈值原样带给下游电气门禁**
（`pcb-layout-rules` 的 `electrical.js`，E006 过孔环距）。来源是 `req.json` 的
`electrical_rules`，由 `constraints derive` 传播，只在阈值非空时才生成。

```json
"electrical": {
  "viaAnnularMin": {
    "value": 5,
    "unit": "mil",
    "source": "frozen",
    "evidence": "用户 2026-12-15 冻结：制造厂规格最小环距 5mil",
    "confirmed_by": "user@2026-12-15"
  }
}
```

| 字段 | 要求 | 违规码 |
|---|---|---|
| `value` | 正有限数值。**`null` ≠ `0`** —— 要表达"未提供"就把整个 `viaAnnularMin` 删掉 | C034 |
| `unit` | 必须是 `"mil"`（下游按 mil 判环距，不在此层换算） | C034 |
| `source` | 必须是 `"user"` 或 `"frozen"`。模型推测、默认过孔尺寸反推一律不采信 | C034 |
| `evidence` | 非空出处：用户原话 / 制造厂规格 / 冻结记录 | C034 |
| `confirmed_by` | 非空人工确认（名字+日期）。Agent 不许自己确认 | C033 |

`padAnnularMin`（E010 通孔焊盘环距）与上面**完全同构**，同样由 `req.json` 的
`electrical_rules.pad_annular_*` 传播而来，只是错误码不同：

```json
"electrical": {
  "padAnnularMin": {
    "value": 6,
    "unit": "mil",
    "source": "frozen",
    "evidence": "用户 2026-12-16 冻结：制造厂规格通孔焊盘最小环距 6mil",
    "confirmed_by": "user@2026-12-16"
  }
}
```

| 字段 | 要求 | 违规码 |
|---|---|---|
| `value` | 正有限数值，**`null` ≠ `0`** | C036 |
| `unit` | 必须是 `"mil"` | C036 |
| `source` | 必须是 `"user"` 或 `"frozen"` | C036 |
| `evidence` | 非空出处 | C036 |
| `confirmed_by` | 非空人工确认（与 viaAnnularMin 共用 `req.json` 的同一个字段） | C035 |

整个 `electrical` 字段可以缺省 —— 缺省时 E006 保持 fail-closed（除非有完整 PCB DRC
环距覆盖证明），E010 一律 fail-closed（客户端规则配置没有 pad annular 字段，
DRC 通过不能冒充环距合格）。这是设计意图，不是遗漏。

兼容旧平铺写法 `electrical.viaAnnularMinMil` + `electrical.viaAnnularMinSource`
（`electrical.js` 同样消费）；平铺写法缺 source 也报 C034。新工程请用上面的对象写法。

## 裁决规则

1. **L0 绝对优先。** L0 与 L1/L2/L3 冲突时，L0 赢；候选作废，不许放宽 L0。
2. **L0 内部冲突不许自动妥协。** 同一器件被锁到两个面或两个互斥位置 → C006，报告给人。
3. **L1 先于 L2。** 功能需求没满足的布局，再好布线也不要。
4. **L2 先于 L3。** 美观永远排在能布通之后。
5. **选优用字典序。** 排序键依次为：L0 违规数 → L1 罚分数 → blocked_pads → −mean_free → hpwl → density_max → long_nets → −美观分。
6. **unparsed 必须清零。** 文本约束机器判不了，留着就报 C005。

## 例子：空气质检仪那几条

```json
{
  "levels": {
    "L0": [
      { "id": "mate-J2", "kind": "at_fixed", "ref": "J2", "x": 41.5, "y": 34.65, "rot": 0,
        "tolerance_mm": 2, "category": "display_connector",
        "source": "req.mechanical.screen.mate", "confirmed_by": "user@2026-12-11",
        "why": "屏接口必须在正面，位置由屏决定" },
      { "id": "sensor-back", "kind": "side_fixed", "ref": "U3", "side": "bottom",
        "category": "sensor", "source": "req.mechanical.keepouts[4]", "confirmed_by": "user@2026-12-11",
        "why": "气体传感器必须在背面（进气格栅朝壳侧壁）" },
      { "id": "button-edge", "kind": "edge_fixed", "ref": "SW1", "edge": "x1", "max_offset_mm": 1.5,
        "category": "button", "source": "req.mechanical.buttons", "confirmed_by": "user@2026-12-11",
        "why": "按键必须在板边，外壳按键柱才能顶到" },
      { "id": "typec-out", "kind": "opening_outward", "ref": "J1", "edge": "y1", "max_offset_mm": 1.5,
        "rot_allowed": [0, 180], "category": "external_port",
        "source": "req.mechanical.keepouts[0]", "confirmed_by": "user@2026-12-11",
        "why": "Type-C 在沉板凹槽内，开口必须对外" },
      { "id": "typec-slot", "kind": "keepout", "side": "both",
        "geometry": { "type": "rect", "x1": 21.03, "y1": 0, "x2": 30.27, "y2": 6.33 },
        "source": "req.mechanical.keepouts[0]", "confirmed_by": "user@2026-12-11",
        "why": "沉板 U 形槽内禁器件与走线" },
      { "id": "antenna-clear", "kind": "keepout", "side": "bottom",
        "geometry": { "type": "rect", "x1": 22.25, "y1": 42.05, "x2": 29.05, "y2": 51.3 },
        "category": "antenna", "source": "req.mechanical.keepouts[5]", "confirmed_by": "user@2026-12-11",
        "why": "2.4G 天线本体及朝板外 5.3mm 全层禁铜" },
      { "id": "height-top", "kind": "height_max", "side": "top", "mm": 1.7,
        "source": "req.mechanical.max_height_mm.front", "confirmed_by": "user@2026-12-11" }
    ],
    "L1": [
      { "id": "decouple-u7", "kind": "near", "ref": "C9", "target": "U7", "max_dist_mm": 6,
        "why": "去耦紧贴 buck 输入" },
      { "id": "sensor-heat", "kind": "min_dist", "ref": "U3", "target": "U7", "min_dist_mm": 8,
        "why": "传感器与热源隔离" }
    ],
    "L2": [
      { "id": "clear", "kind": "clear", "mm": 0.16 },
      { "id": "probe", "kind": "probe", "mm": 1.0 },
      { "id": "fine-0.4", "kind": "escape_margin", "pitch_mm": 0.4, "min_clear_mm": 0.234,
        "why": "0.4mm 连接器引脚唯一出口是长轴尖端，实测贴脸铜 5.2mil 不够，需要 9.2mil" },
      { "id": "long-net", "kind": "long_net", "mm": 40 },
      { "id": "density-cell", "kind": "density_cell", "mm": 5 }
    ],
    "L3": [
      { "id": "grid", "kind": "grid", "mm": 0.5 },
      { "id": "align-tol", "kind": "align_tol", "mm": 0.1 }
    ]
  },
  "unparsed": []
}
```

**注意 `fine-0.4` 这条**：12-10 那块板 7 个网络布不通，根因就是 0.4mm 连接器周围只有 5.2~5.3 mil 贴脸铜，
而布线需要 9.2 mil。把它写成 L2 的 `escape_margin`，布局阶段就会把这类器件的出口算进评分，
而不是等布线撞墙了才发现。
