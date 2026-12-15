# 飞线证据契约（manual-assisted 的 completed 从哪来）

**结论先说：** manual-assisted 下唯一可以判 `completed` 的证据是
「飞线计算处于 `active` + `getRatlines` 完整翻页到 `hasMore=false` + 权威计数为 0」。
空 `items` 不等于 0 飞线，`null` / `undefined` / API 不支持 / 飞线计算未开 一律是 `unknown`，阻断。

## 权威接口（安装版 `lceda-pro 4.1.128.eafc08c8` 的 `doc api` 查询结果，2026-12-15）

```text
PCB_Document.getRatlines(options?: IPCB_RatlineQueryOptions)   visibility: beta, isAsync: true
  remarks: 纯只读：不写入选区，也不触发界面事件。ADD since EDA v4.1.93
  params : options { net?: string, cursor?: string, limit?: number（默认 200） }
  returns: { items: Array<IPCB_Ratline>; nextCursor?: string; hasMore: boolean; total?: number }

IPCB_Ratline（全部字段 required）
  primitiveId: string   net: string   startId: string   endId: string
  start: { x: number, y: number }   end: { x: number, y: number }
  length: number   locked: boolean

PCB_Document.getCalculatingRatlineStatus()   visibility: public, isAsync: true
  returns: EPCB_DocumentRatlineCalculatingActiveStatus = 'active' | 'inactive'

PCB_Document.startCalculatingRatline()  → boolean（remarks：在启动时将会触发一次飞线计算）
PCB_Document.stopCalculatingRatline()   → boolean
```

`start/stopCalculatingRatline` 会改变文档状态，**本层不调用**：只在只读采样里查询状态。
飞线计算没开时判 `unknown`，让用户在客户端自己打开，不代按开关。

参数约束（实测报错，不是文档推断）：

- `limit` 必须是 1..1000 的整数 → 否则 `INVALID_PARAM: limit 必须是 1..1000 的整数`
- `cursor` 必须是非负整数（字符串形式可） → 否则 `INVALID_PARAM: cursor 必须是非负整数`
- `net` 过滤后的 `total` 只统计该网络，**不能当全板未布线数**

## 真实采样（系统临时目录合成工程，只读）

未布通工程 `p34-ratline-sample`（两只 0603 已摆放、`pcb.mode = placed-only`、零铜）：

```jsonc
getRatlines({})                    // {"items":[2 条 IPCB_Ratline],"hasMore":false,"total":2}
getRatlines({limit:1})             // {"items":[1],"hasMore":true,"nextCursor":"1","total":2}
getRatlines({limit:1,cursor:"1"})  // {"items":[1],"hasMore":false,"total":2}
getRatlines({limit:1,cursor:"99"}) // {"items":[],"hasMore":false,"total":2}   ← 陷阱
getRatlines({net:"LINK"})          // {"items":[1],"hasMore":false,"total":1}
getRatlines({net:"NO_SUCH_NET"})   // {"items":[],"hasMore":false,"total":0}
getCalculatingRatlineStatus()      // "active"
```

单条飞线的真实结构（原样，未改字段名）：

```json
{
  "primitiveId": "ratf9ff5b1523137722e7ce30b208f745605fe8",
  "net": "LINK",
  "startId": "f9ff5b1523137722e7",
  "endId": "ce30b208f745605fe8",
  "start": { "x": 179.66000000000003, "y": 150 },
  "end": { "x": 320.34, "y": 150 },
  "length": 140.67999999999998,
  "locked": false
}
```

已布通工程 `p34-ratline-routed`（同样两只 0603，LINK/RETURN 用声明的 track + via 全连）：

```jsonc
getRatlines({})             // {"items":[],"hasMore":false,"total":0}
getRatlines({limit:1})      // {"items":[],"hasMore":false,"total":0}
getRatlines({net:"LINK"})   // {"items":[],"hasMore":false,"total":0}
getCalculatingRatlineStatus()  // "active"
pcb_PrimitiveLine.getAll().length  // 4
pcb_PrimitivePad.getAll().length   // 4
```

未激活任何 PCB 画布（同一 headless 会话，只 open 工程、没 openDocument）：

```jsonc
getRatlines({})               // {"ok":false,"error":{"code":"UNSUPPORTED",
                              //  "message":"扩展 API 不可用（extensionApi.PCB_Document.getRatlines）：
                              //               Error: 指定的主题消息在对应的画布内没有相关订阅"}}
getCalculatingRatlineStatus() // TypeError: Cannot read properties of null (reading 'status')
```

## 三条从采样里长出来的硬规则

1. **`items` 空 ≠ 0 飞线。** `cursor:"99"` 越界时客户端返回 `items:[]`、`hasMore:false`，
   而 `total` 仍是 2。权威计数优先取 `total`；只有客户端没给 `total` 时，
   才允许用「完整翻页（`hasMore=false`）后的累计 `items` 条数」。
2. **飞线计算必须 `active`。** `inactive` 时列表不刷新，空结果只说明"没在算"。
   状态不是 `active`（含读取失败、字段缺失）→ `unknown`。
3. **翻页必须走完。** `hasMore=true` 或分页之间 `total` 不一致 → 计数不完整/自相矛盾，
   不得判 `completed`；已知有条目时判 `manual-required`，否则 `unknown`。

## `exec/route-result.json`（schema `pcb-exec/route/2`）

```jsonc
{
  "schema": "pcb-exec/route/2",
  "strategy": "manual-assisted",          // 或 "auto"
  "status": "completed | manual-required | unknown",
  "jobId": null,                          // auto 时为作业 ID
  "unroutedCount": 2,                     // 权威计数；unknown 时为 null，绝不写 0
  "unroutedCountSource": "total",         // 或 "items" / "items(截断下限)"；unknown 时 null
  "ratlineCalculatingStatus": "active",   // getCalculatingRatlineStatus 的原样返回
  "ratlinePages": 1,                      // 实际翻了几页
  "ratlineTotal": 2,                      // 客户端 total（没有则 null）
  "ratlineAccumulated": 2,                // 累计读到的 items 条数
  "ratlineHasMore": false,
  "ratlineTruncated": false,              // 翻页被 maxPages/游标异常截断
  "ratlineNets": ["LINK", "RETURN"],      // 未布线网络名（最多 50 个）
  "ratlines": [ /* IPCB_Ratline 原样样本，最多 50 条 */ ],
  "reason": null,                         // manual-required/unknown 时说明依据
  "note": "仍有 2 条飞线（来源：total）；manual-required 不是完成"
}
```

读取失败（超时、`UNSUPPORTED`、业务失败）时仍写这份证据，并追加
`readError: { code, message, timeout }`；`status` 保持 `unknown`，run 状态不得标 `passed`，
且**不自动重放**（飞线读取本身只读，修复后可重跑）。

下游消费：`pcb-layout-rules` 的 `electrical.js` E003（`status`、`unroutedCount`、
`ratlineCalculatingStatus`、`ratlineTruncated`、`unroutedCountSource` 都要过），
`pcb-flow` 的 F029（`strategy` 与 `--route` 一致、`status` 必须 `completed`）。
两处都不许把 `manual-required` / `unknown` 当完成。

## 能力协商

`getRatlines` 与 `getCalculatingRatlineStatus` 已从 OPTIONAL 提升到 `REQUIRED.route`：
manual-assisted 的终态完全依赖它们，缺任一个就是无法判定，按 X001 阻断，不静默降级。
