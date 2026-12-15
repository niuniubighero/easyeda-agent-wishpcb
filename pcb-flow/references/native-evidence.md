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

写操作只能通过白名单计划执行：

```text
sch.exportEvidence / pcb.importChanges / pcb.dump / layout.apply /
route.apply / pcb.rebuildPour / pcb.exportEvidence / project.export
```

每次写入必须记录：

1. 计划与脚本哈希
2. session / project / document UUID
3. 备份前后哈希
4. 顶层 CLI `ok` 与业务 `value.ok`
5. 保存后的磁盘稳定哈希
6. 读回证据路径

`save=true` 不等于落盘；超时进入 `UNKNOWN`，不得自动重放副作用。
