# 评审状态机与三文档同步

## verdict

原生评审使用 `pcb-design-review/verdict/2`：

```json
{
  "schema": "pcb-design-review/verdict/2",
  "stage": "S3 | layout | aesthetics | S5",
  "status": "pending | reviewing | passed | rejected | fixing | recheck",
  "reviewer": "fresh-reviewer-id",
  "executor": "implementer-id",
  "reviewPackageSha256": "...",
  "inputHashes": { "design": "...", "lock": "...", "bom": "...", "pcbFile": "...", "manifest": "..." },
  "startedAt": "...",
  "finishedAt": "...",
  "statusHistory": [{ "status": "pending", "at": "..." }, { "status": "reviewing", "at": "..." }, { "status": "passed", "at": "..." }],
  "findings": [],
  "ok": true
}
```

`reviewer` 不得与 `executor` 相同。`inputHashes` 或 `reviewPackageSha256` 变化后，旧 verdict 自动失效。

## issue ledger

```json
{
  "schema": "pcb-design-review/ledger/1",
  "issues": [
    {
      "id": "I1",
      "priority": "P0 | P1",
      "rootCause": "...",
      "status": "open | fixed | verified",
      "rounds": 0,
      "userAccepted": false,
      "history": [{ "status": "open", "at": "...", "by": "..." }]
    }
  ]
}
```

合法边只有：

```text
open → fixed → verified
```

`fixed` 不等于通过。只有引用同一评审包与输入哈希的 fresh reviewer verdict 才能把问题标为 `verified`。P0 未 verified 不得放行；P1 可保留，但必须有影响说明、用户接受标记和 CHECKLIST 条目。同一根因返工两轮仍未关闭时，必须停止自动返工并升级人工决策。

## 三文档同步

| 代码 | 判据 |
|---|---|
| R017 | `DESIGN.md`、`BOM.csv`、`CHECKLIST.md` 齐全 |
| R018 | 文档版本与 `design.json` / 交付包一致 |
| R019 | CHECKLIST 每个已勾选必检项引用 `.wishpcb/runs` 证据、pkg 哈希或人工签字；P1 必须入清单 |

## 命令

```bash
node review-state.js verify --project <工程> --stage S3|layout|aesthetics|S5 [--package-hash <sha>] [--input-hashes <json>] [--json]
node docs-sync.js verify --project <工程> [--deliver <交付包>] [--version <version>] [--json]
node review.js verify --project <工程> --native [--json]
```
