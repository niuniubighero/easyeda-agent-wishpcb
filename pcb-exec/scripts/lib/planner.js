'use strict';
/**
 * planner.js — 操作计划白名单校验。
 *
 * pcb-exec 不接受任意 JavaScript，也不接受任意操作名。计划先过这里，
 * 不合格就不允许启动客户端，更不允许写工程。
 */
const fs = require('fs');
const path = require('path');
const { sha256 } = require('./evidence');

const SCHEMA = 'pcb-exec/plan/1';
const STRATEGIES = ['manual-assisted', 'auto'];

const READBACK_GROUPS = {
  'sch.exportEvidence': ['schDrc', 'netlist', 'schTexts'],
  'pcb.dump': ['copper'],
  'pcb.exportEvidence': ['pcbDrc', 'netlist', 'copper', 'designRules', 'boardOutline', 'silkscreen', 'mech'],
};

const GROUP_CAPS = {
  schDrc: ['drc'],
  pcbDrc: ['drc'],
  netlist: ['netlist'],
  copper: ['copper'],
  designRules: ['designRules'],
  boardOutline: ['boardOutline'],
  silkscreen: ['silkscreen'],
  schTexts: ['schTexts'],
  mech: ['mech'],
};

const OPERATIONS = {
  'sch.exportEvidence': { effect: 'read', caps: (plan, op) => groupsCaps(op, READBACK_GROUPS['sch.exportEvidence']) },
  'pcb.importChanges': { effect: 'write', caps: ['layout', 'save'] },
  'pcb.dump': { effect: 'read', caps: (plan, op) => groupsCaps(op, READBACK_GROUPS['pcb.dump']) },
  'layout.apply': { effect: 'write', caps: ['layout', 'save'] },
  'route.apply': { effect: (plan) => (plan.strategy === 'auto' ? 'write' : 'read'), caps: ['route', 'save'] },
  'pcb.rebuildPour': { effect: 'write', caps: ['pour', 'save'] },
  'pcb.exportEvidence': { effect: 'read', caps: (plan, op) => groupsCaps(op, READBACK_GROUPS['pcb.exportEvidence']) },
  'project.export': { effect: 'read', caps: ['identity'] },
};

function groupsCaps(op, defaultGroups) {
  const groups = Array.isArray(op.args && op.args.groups) ? op.args.groups : defaultGroups;
  const caps = new Set();
  for (const g of groups) for (const c of GROUP_CAPS[g] || []) caps.add(c);
  return [...caps];
}

function capsFor(plan, op) {
  const def = OPERATIONS[op.op];
  if (!def) return [];
  return typeof def.caps === 'function' ? def.caps(plan, op) : (def.caps || []);
}

const TOP_FIELDS = new Set(['schema', 'profile', 'strategy', 'projectRoot', 'expectedIdentity', 'operations', 'client', 'timeoutMs']);
const OP_FIELDS = new Set(['opId', 'op', 'args', 'dependsOn', 'timeoutMs']);

function isInside(child, parent) {
  const abs = path.isAbsolute(child) ? path.resolve(child) : path.resolve(parent, child);
  const rel = path.relative(path.resolve(parent), abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hasCycle(ops) {
  const graph = new Map(ops.map((o) => [o.opId, o.dependsOn || []]));
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === 'visiting') return true;
    if (state.get(id) === 'done') return false;
    state.set(id, 'visiting');
    for (const dep of graph.get(id) || []) if (visit(dep)) return true;
    state.set(id, 'done');
    return false;
  };
  return [...graph.keys()].some((id) => visit(id));
}

function validate(data, opts = {}) {
  const findings = [];
  const push = (code, msg, fix) => findings.push({ code, level: 'error', msg, fix });
  const projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : (data && data.projectRoot ? path.resolve(data.projectRoot) : null);

  if (!data || typeof data !== 'object') {
    push('X009', '操作计划不是 JSON 对象', '按 pcb-exec/plan/1 重新生成计划');
    return { ok: false, findings, projectRoot, plan: null };
  }
  if (data.schema !== SCHEMA) push('X009', `计划 schema 必须是 ${SCHEMA}，实际 ${data.schema}`, '升级生成器或改用当前 schema');
  if (data.profile && data.profile !== 'native-v2') push('X009', `计划 profile 只支持 native-v2，实际 ${data.profile}`, '删除 legacy 计划中的原生操作');
  if (data.strategy && !STRATEGIES.includes(data.strategy)) push('X009', `非法布线策略 ${data.strategy}`, `只允许 ${STRATEGIES.join(' / ')}`);
  if (!projectRoot) push('X009', '缺少 projectRoot', '计划必须绑定唯一工程根');
  for (const k of Object.keys(data)) if (!TOP_FIELDS.has(k)) push('X009', `计划含未知字段 ${k}`, '删除未知字段，避免隐藏副作用');

  const ops = Array.isArray(data.operations) ? data.operations : [];
  if (!ops.length) push('X009', '操作计划为空', '至少声明一个注册操作');
  const ids = new Set();
  for (const op of ops) {
    if (!op || typeof op !== 'object') { push('X009', '存在非对象操作', '每个操作必须是 {opId,op,args}'); continue; }
    for (const k of Object.keys(op)) if (!OP_FIELDS.has(k)) push('X009', `操作 ${op.opId || op.op} 含未知字段 ${k}`, '删除未知字段');
    if (!op.opId) push('X009', `操作 ${op.op} 缺 opId`, '每个操作必须有唯一 opId');
    else if (ids.has(op.opId)) push('X009', `opId 重复：${op.opId}`, '改用唯一 opId');
    else ids.add(op.opId);
    if (!OPERATIONS[op.op]) push('X009', `非白名单操作：${op.op}`, `只允许 ${Object.keys(OPERATIONS).join(', ')}`);
    for (const dep of op.dependsOn || []) if (!ops.some((o) => o.opId === dep)) push('X009', `操作 ${op.opId} 依赖不存在的 ${dep}`, '修正 dependsOn');
    for (const p of [op.args && op.args.file, op.args && op.args.layoutFile, op.args && op.args.projectPath]) {
      if (p && projectRoot && !isInside(p, projectRoot)) push('X009', `操作 ${op.opId} 的路径越界：${p}`, '路径必须位于 projectRoot 内');
    }
    if (op.args && op.args.groups !== undefined) {
      const allowed = READBACK_GROUPS[op.op];
      if (!Array.isArray(op.args.groups)) push('X009', `操作 ${op.opId} 的 groups 必须是数组`, '删除 groups 或改成合法数组');
      else if (!allowed) push('X009', `操作 ${op.op} 不支持 groups 参数`, '删除 groups');
      else for (const g of op.args.groups) if (!allowed.includes(g)) push('X009', `操作 ${op.opId} 含非法 group：${g}`, `只允许 ${allowed.join(', ')}`);
    }
  }
  if (ops.length && hasCycle(ops.filter((o) => o && o.opId))) push('X009', 'dependsOn 存在环', '改成有向无环依赖');

  return { ok: findings.length === 0, findings, projectRoot, plan: data };
}

function load(file, opts = {}) {
  const abs = path.resolve(file);
  const text = fs.readFileSync(abs, 'utf8');
  let data = null;
  try { data = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text); } catch (e) {
    return { ok: false, findings: [{ code: 'X009', level: 'error', msg: `计划不是合法 JSON：${e.message}`, fix: '修正 JSON 后重跑' }], path: abs, sha256: sha256(text), data: null };
  }
  const result = validate(data, opts);
  return { ...result, path: abs, sha256: sha256(text), data };
}

function effectOf(plan, op) {
  const def = OPERATIONS[op.op];
  if (!def) return 'unknown';
  return typeof def.effect === 'function' ? def.effect(plan) : def.effect;
}

function topoSort(ops) {
  const out = [];
  const done = new Set();
  const visit = (op) => {
    if (done.has(op.opId)) return;
    for (const dep of op.dependsOn || []) {
      const d = ops.find((x) => x.opId === dep);
      if (d) visit(d);
    }
    done.add(op.opId);
    out.push(op);
  };
  ops.forEach(visit);
  return out;
}

module.exports = { SCHEMA, STRATEGIES, OPERATIONS, READBACK_GROUPS, GROUP_CAPS, capsFor, effectOf, load, topoSort, validate };
