# native-v2 执行证据契约

`pcb-exec` 是唯一原生写入适配器。它产出 run 级证据，`pcb-flow` 只读 `.wishpcb/current.json` 指向的当前 run。

## 目录

```text
.wishpcb/
  current.json
  runs/<run-id>/
    manifest.json
    plan.json
    backup/project/...
    export/project/...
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
      project-export.json
    review/
      sch-review.json
      layout-review.json
      final-review.json
      ledger.json
```

## current.json

```json
{
  "schema": "pcb-exec/current/1",
  "runId": "...",
  "runDir": "runs/<run-id>",
  "manifestPath": "runs/<run-id>/manifest.json",
  "manifestSha256": "...",
  "profile": "native-v2",
  "status": "passed | failed | unknown"
}
```

`flow.js` 必须校验 manifest 哈希与状态。`.wishpcb` 不参与普通交接物扫描，备份文件绝不能被当作权威 PCB。

## manifest.plan.operations（effect 是写操作判定的唯一权威）

```json
{
  "schema": "pcb-exec/manifest/1",
  "strategy": "manual-assisted",
  "status": "passed",
  "plan": {
    "path": ".../operation-plan.json",
    "sha256": "...",
    "operations": [
      { "opId": "route", "op": "route.apply", "effect": "read" }
    ]
  }
}
```

`effect` 由 `pcb-exec` 的 `planner.effectOf(plan, op)` 写入，**flow 不复制第二套判定**：

| 操作 | effect |
|---|---|
| `route.apply` + `strategy=manual-assisted` | `read`（只读飞线证据导出，没有备份是正常的） |
| `route.apply` + `strategy=auto` | `write`（必须备份 + 保存 + 读回 + 磁盘哈希） |
| `pcb.importChanges` / `layout.apply` / `pcb.rebuildPour` | `write` |
| `sch.exportEvidence` / `pcb.dump` / `pcb.exportEvidence` / `project.export` | `read` |

F023 的备份要求**只针对 `effect === "write"` 的操作**。旧 manifest 没有 `effect` 字段时，
flow 按 `manifest.strategy` 回退：`route.apply` 在 `auto` 下算写、在 `manual-assisted` 下算读；
策略缺失或未知时保守按写处理。**绝不因为操作名叫 `route.apply` 就要求备份** ——
2026-12-15 真机实测过这个误报：默认 manual-assisted 的只读 run 明明 passed，却被 F023 判成
`native.valid=false`，S3/S4/S4.5/S5 门禁全部不跑，整条真实布线链被堵死。

`effect` 与操作名不一致时以 `effect` 为准（它来自 planner）；未知操作名在没有 `effect` 时
保守按写处理，宁可多要一份备份也不放宽。

## route-result.json（schema `pcb-exec/route/2`）

```json
{
  "schema": "pcb-exec/route/2",
  "strategy": "manual-assisted",
  "status": "completed | manual-required | unknown",
  "jobId": null,
  "unroutedCount": 0,
  "unroutedCountSource": "total | items | items(截断下限)",
  "ratlineCalculatingStatus": "active",
  "ratlinePages": 1,
  "ratlineTotal": 0,
  "ratlineAccumulated": 0,
  "ratlineHasMore": false,
  "ratlineTruncated": false,
  "ratlineNets": [],
  "ratlines": [],
  "reason": null,
  "note": "..."
}
```

计数来自真实飞线读回（`PCB_Document.getRatlines` 完整分页 + `getCalculatingRatlineStatus`），
不是布线作业的返回值：**作业 `completed` 只说明引擎停了**。`unroutedCount` 无法解析时写 `null`
并把 `status` 定为 `unknown`，绝不写 0。真实采样与判定规则见
`pcb-exec/references/ratline-evidence.md`。

`flow.js` 的 F029 只看三件事：文件在不在、`strategy` 与 `--route` 是否一致、`status` 是否
`completed`。计数与飞线状态是否可信由 `electrical.js` 的 E003 判 —— 本层不复制判据。

## 写入门禁

操作只能通过白名单计划执行（白名单 ≠ 全是写操作）：

```text
只读：sch.exportEvidence / pcb.dump / pcb.exportEvidence / project.export
      route.apply（strategy=manual-assisted，只读飞线证据导出）
写入：pcb.importChanges / layout.apply / pcb.rebuildPour
      route.apply（strategy=auto，自动布线）
```

每次**写入**必须记录：

1. 计划与脚本哈希
2. session / project / document UUID
3. 备份前后哈希
4. 顶层 CLI `ok` 与业务 `value.ok`
5. 保存后的磁盘稳定哈希
6. 读回证据路径

`save=true` 不等于落盘；超时进入 `UNKNOWN`，不得自动重放副作用。
