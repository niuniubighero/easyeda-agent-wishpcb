'use strict';
/**
 * sch-drc.js — 把 SCH_Drc.check 的 verbose 违例数组归一成 exec/sch-drc.json 的 result。
 *
 * 2026-12-16 实测（lceda-pro 4.1.128，doc api + 试点探针）：
 *   SCH_Drc.check(strict, userInterface, includeVerboseError)
 *   includeVerboseError=false（默认）→ 门禁布尔；true → 违例数组
 *   [{ type:'error'|'warn', rule, primitives:[{primitiveId,sheet,designator,name}] }]
 *   strict=true 时 warning 也计入门禁不通过，但数组里 type 仍区分 error/warn。
 *
 * 归一目标与 pcb-drc 同构：{ violations, warnings, complete, raw }，
 * electrical.js 的 drcErrors/drcWarnings 可直接解析（violations/warnings 数组）。
 *
 * fail-closed 纪律：
 *   - 布尔（true/false）一律原样保留 → E001 判「格式无法解析」阻断，**不得把布尔 true 当通过**；
 *   - null/undefined → null → E001 缺证据阻断；
 *   - 数组里混入非对象/缺 type 的条目 → 计入 violations（保守），不静默丢弃；
 *   - 保留 raw 原始数组供复核。
 */

const SCHEMA = 'pcb-exec/sch-drc/1';

function normalize(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'boolean') return raw; // 布尔不可解析 → 下游 fail-closed
  if (Array.isArray(raw)) {
    const violations = [];
    const warnings = [];
    for (const it of raw) {
      if (it && typeof it === 'object' && it.type === 'warn') warnings.push(it);
      else violations.push(it); // error 或形状不明 → 保守计违例
    }
    return { violations, warnings, complete: true, raw };
  }
  if (typeof raw === 'object') {
    // 已是 {violations/errors,...} 形状：原样透传（兼容旧证据/其它客户端形状）
    return raw;
  }
  return raw;
}

module.exports = { normalize, SCHEMA };
