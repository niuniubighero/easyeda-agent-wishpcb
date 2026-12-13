'use strict';
/**
 * guarded-invoke.js — 所有注册操作的统一执行壳。
 *
 * 顺序固定：能力校验 → 文档激活 → 客户端代码 → 业务结果 → 保存/屏障 →
 * 磁盘稳定 → 哈希读回 → 证据落盘。任何一步失败都停下，不带病推进。
 */
const fs = require('fs');
const path = require('path');
const clientDocument = require('../client/document');
const clientSave = require('../client/save');
const clientReadback = require('../client/readback');
const evidence = require('./evidence');
const backup = require('./backup');
const planner = require('./planner');

const schematicOps = require('../ops/schematic');
const pcbOps = require('../ops/pcb');
const routeOps = require('../ops/route');
const pourOps = require('../ops/pour');
const readbackOps = require('../ops/readback');

const REGISTRY = Object.assign({}, schematicOps, pcbOps, routeOps, pourOps, readbackOps);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function finding(code, msg, fix, ev = []) {
  return { code, level: 'error', msg, fix, evidence: ev };
}

function capabilitiesMissing(ctx, op) {
  const def = planner.OPERATIONS[op.op] || {};
  const missing = [];
  for (const group of def.caps || []) {
    for (const m of (ctx.capabilities.missing || []).filter((x) => x.group === group)) missing.push(m);
  }
  return missing.map((m) => finding('X001', `操作 ${op.op} 缺少必需 API：${m.class}.${m.method}`, '升级客户端或改用 legacy 流程', ['exec/capabilities.json']));
}

function selectDocument(ctx, kind, uuid) {
  const id = ctx.identity;
  if (!id) return null;
  if (kind === 'pcb') {
    if (uuid) return id.pcbs.find((p) => p.uuid === uuid) || null;
    return id.pcbs[0] || null;
  }
  if (uuid) {
    for (const s of id.schematics) {
      if (s.uuid === uuid) return { uuid: (s.pages[0] || {}).uuid || s.uuid, name: s.name, schematicUuid: s.uuid };
      const page = s.pages.find((p) => p.uuid === uuid);
      if (page) return { uuid: page.uuid, name: page.name, schematicUuid: s.uuid };
    }
    return null;
  }
  const s = id.schematics[0];
  if (!s) return null;
  return { uuid: (s.pages[0] || {}).uuid || s.uuid, name: s.name, schematicUuid: s.uuid };
}

async function activate(ctx, kind, uuid) {
  const doc = selectDocument(ctx, kind, uuid);
  if (!doc || !doc.uuid) return { ok: false, findings: [finding('X003', `工程中找不到目标 ${kind} 文档`, '检查计划里的 UUID 或先创建文档', ['exec/session.json'])], doc: null };
  const key = `${kind}:${doc.uuid}`;
  if (ctx.activated.has(key)) return { ok: true, findings: [], doc };
  const res = ctx.bridge.invoke(ctx.session, clientDocument.source({ uuid: doc.uuid }), { operation: 'document.activate', timeoutMs: ctx.timeoutMs });
  ctx.invocations.push({ op: 'document.activate', ...res });
  if (!res.ok) return { ok: false, findings: [finding(res.code || 'X006', `激活 ${kind} 文档失败：${res.message}`, '确认文档属于当前工程且客户端可编辑', ['exec/operations.jsonl'])], doc };
  ctx.activated.set(key, doc);
  return { ok: true, findings: [], doc };
}

async function saveBarrier(ctx, target, barrier) {
  const res = ctx.bridge.invoke(ctx.session, clientSave.source({ target, barrier, projectId: ctx.identity && ctx.identity.projectUuid, timeoutMs: ctx.saveTimeoutMs || 60000 }), { operation: 'document.saveBarrier', timeoutMs: ctx.timeoutMs });
  ctx.invocations.push({ op: 'document.saveBarrier', target, barrier, ...res });
  if (!res.ok) return { ok: false, findings: [finding(res.code || 'X006', `保存/屏障失败：${res.message}`, '先解决客户端保存错误；save=true 不等于落盘', ['exec/operations.jsonl'])] };
  return { ok: true, findings: [], value: res.value };
}

async function readback(ctx, groups, extra = {}) {
  const args = Object.assign({ groups }, extra);
  const res = ctx.bridge.invoke(ctx.session, clientReadback.source(args), { operation: 'readback', timeoutMs: ctx.readbackTimeoutMs || ctx.timeoutMs });
  ctx.invocations.push({ op: 'readback', groups, ...res });
  if (!res.ok) return { ok: false, findings: [finding(res.code || 'X006', `读回失败：${res.message}`, '客户端状态未知时必须人工确认，不得继续写', ['exec/operations.jsonl'])], value: null };
  evidence.writeEvidence(ctx.runDir, 'exec/readback.json', res.value);
  return { ok: true, findings: [], value: res.value };
}

async function executeOperation(ctx, op) {
  const def = REGISTRY[op.op];
  const meta = planner.OPERATIONS[op.op];
  const effect = planner.effectOf(ctx.plan.data, op);
  const startedAt = new Date().toISOString();
  ctx.invocations = [];
  const record = {
    opId: op.opId,
    op: op.op,
    effect,
    startedAt,
    finishedAt: null,
    status: 'pending',
    beforeSha256: null,
    afterSha256: null,
    invocations: [],
    findings: [],
  };

  const finish = (status, findings = []) => {
    record.status = status;
    record.finishedAt = new Date().toISOString();
    record.findings = findings;
    record.invocations = ctx.invocations.map((i) => ({
      op: i.operation || i.op,
      ok: i.ok === true,
      code: i.ok ? null : (i.code || null),
      timeout: i.timeout === true,
      status: i.status || null,
      scriptSha256: i.scriptSha256 || null,
      exit: i.exit === undefined ? null : i.exit,
      durationMs: i.durationMs || null,
    }));
    evidence.appendOperation(ctx.runDir, record);
    return { ok: status === 'passed', findings, record };
  };

  if (!def || !meta) return finish('failed', [finding('X009', `未注册操作：${op.op}`, '只允许白名单操作')]);
  if (!ctx.capabilities || !ctx.capabilities.ok) return finish('failed', [finding('X001', '能力清单未通过，不能执行注册操作', '先看 exec/capabilities.json', ['exec/capabilities.json'])]);
  const capFindings = capabilitiesMissing(ctx, op);
  if (capFindings.length) return finish('failed', capFindings);

  if (effect === 'write') {
    if (!ctx.allowWrite) return finish('dry-run', []);
    if (!ctx.backup || !ctx.backup.ok) return finish('failed', [finding('X004', '没有可验证备份，拒绝写入', '先修复备份后重跑', ['exec/backup.json'])]);
    record.beforeSha256 = evidence.hashTree(ctx.projectRoot).sha256;
  }

  let result;
  try {
    result = await def.run(Object.assign({}, ctx, { helpers: {
      activate,
      saveBarrier,
      readback,
      sleep,
      finding,
      invoke: (code, operation, timeoutMs) => {
        const res = ctx.bridge.invoke(ctx.session, code, { operation, timeoutMs: timeoutMs || ctx.timeoutMs });
        ctx.invocations.push({ operation, ...res });
        return res;
      },
      writeEvidence: (rel, data) => evidence.writeEvidence(ctx.runDir, rel, data),
      projectFile: (rel) => path.join(ctx.projectRoot, rel),
      backup,
    } }), op.args || {});
  } catch (e) {
    return finish('failed', [finding(e.code || 'X006', `操作异常：${e.message}`, '查看 exec/operations.jsonl 与客户端日志')]);
  }
  if (!result || result.ok !== true) {
    const resFindings = (result && result.findings) || [finding('X006', '操作未返回结果', '检查操作实现')];
    const unknown = (result && result.status === 'unknown') || resFindings.some((f) => f.code === 'X005');
    return finish(unknown ? 'unknown' : 'failed', resFindings);
  }

  if (effect === 'write') {
    const stable = await backup.waitForStableDiskAsync(ctx.projectRoot, ctx.stableWait || {});
    if (!stable.ok) return finish('failed', [finding('X004', '写入后磁盘未在限定时间内稳定，状态未知', '人工确认客户端状态后重跑或恢复备份', ['exec/backup.json'])]);
    record.afterSha256 = stable.hash.sha256;
    if (def.requireDiskChange !== false && record.beforeSha256 === record.afterSha256) {
      return finish('failed', [finding('X006', '客户端报告成功但磁盘哈希未变化；save=true 不等于落盘', '读回并核验文件，必要时恢复备份', ['exec/operations.jsonl', 'exec/readback.json'])]);
    }
  }

  return finish('passed', result.findings || []);
}

async function executePlan(ctx) {
  const ops = planner.topoSort(ctx.plan.data.operations || []);
  const findings = [];
  let status = 'passed';
  for (const op of ops) {
    const res = await executeOperation(ctx, op);
    findings.push(...res.findings);
    if (!res.ok) {
      status = res.record.status === 'unknown' ? 'unknown' : 'failed';
      break;
    }
  }
  return { status, findings };
}

module.exports = { REGISTRY, activate, executeOperation, executePlan, readback, saveBarrier };
