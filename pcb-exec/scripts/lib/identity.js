'use strict';
/**
 * identity.js — 工程/文档身份快照与双锁校验。
 *
 * 写之前必须证明：CLI 会话是自有会话、当前工程是计划里的工程、目标文档 UUID 没变、
 * 磁盘源文件哈希没变。任何一项变化都按 X003 阻断，不猜“应该是同一个”。
 */
const path = require('path');
const client = require('../client/identity');
const { hashTree } = require('./evidence');

function normalize(value) {
  const project = value && value.project ? value.project : null;
  const doc = value && value.document ? value.document : null;
  const schematics = Array.isArray(value && value.schematics) ? value.schematics : [];
  const pcbs = Array.isArray(value && value.pcbs) ? value.pcbs : [];
  return {
    projectUuid: project && (project.uuid || project.projectUuid) || null,
    projectName: project && (project.name || project.friendlyName) || null,
    projectPath: project && (project.path || project.projectPath) || null,
    documentType: doc ? doc.documentType : null,
    documentUuid: doc ? doc.uuid : null,
    tabId: doc ? doc.tabId : null,
    documentProjectUuid: doc ? doc.parentProjectUuid : null,
    schematics: schematics.map((s) => ({
      uuid: s.uuid,
      name: s.name,
      pages: Array.isArray(s.page) ? s.page.map((p) => ({ uuid: p.uuid, name: p.name })) : [],
    })),
    pcbs: pcbs.map((p) => ({ uuid: p.uuid, name: p.name })),
    editorVersion: value ? value.editorVersion : null,
    isClient: value ? value.isClient : null,
  };
}

function snapshot(ctx) {
  const res = ctx.bridge.invoke(ctx.session, client.source(), { operation: 'identity.snapshot', timeoutMs: ctx.timeoutMs });
  if (!res.ok) {
    const err = new Error(res.message || '身份快照失败');
    err.code = res.code || 'X006';
    err.details = res;
    throw err;
  }
  return normalize(res.value || {});
}

function diskIdentity(projectRoot) {
  return hashTree(path.resolve(projectRoot));
}

function verify(actual, expected, disk) {
  const findings = [];
  const push = (msg, fix, evidence) => findings.push({ code: 'X003', level: 'error', msg, fix, evidence });
  if (!actual || !actual.projectUuid) push('无法读取当前工程 UUID', '确认会话已打开目标工程后重跑', ['exec/session.json']);
  if (expected) {
    if (expected.projectUuid && actual.projectUuid !== expected.projectUuid) {
      push(`工程 UUID 不匹配：期望 ${expected.projectUuid}，实际 ${actual.projectUuid}`, '停止写入，确认打开的是目标工程', ['exec/session.json#projectUuid']);
    }
    if (expected.documentProjectUuid && actual.documentProjectUuid && actual.documentProjectUuid !== expected.documentProjectUuid) {
      push(`当前文档所属工程不匹配：${actual.documentProjectUuid}`, '激活目标工程中的文档', ['exec/session.json#documentProjectUuid']);
    }
    if (expected.pcbUuid && !actual.pcbs.some((p) => p.uuid === expected.pcbUuid)) {
      push(`工程内找不到期望 PCB UUID ${expected.pcbUuid}`, '重新导出身份或修正计划', ['exec/session.json#pcbs']);
    }
    if (expected.schematicUuid && !actual.schematics.some((s) => s.uuid === expected.schematicUuid)) {
      push(`工程内找不到期望原理图 UUID ${expected.schematicUuid}`, '重新导出身份或修正计划', ['exec/session.json#schematics']);
    }
    if (expected.sourceSha256 && disk && disk.sha256 !== expected.sourceSha256) {
      push(`源文件哈希已变化：期望 ${expected.sourceSha256.slice(0, 12)}…，实际 ${disk.sha256.slice(0, 12)}…`, '工程在计划生成后被改过；重新生成计划并重新备份', ['exec/backup.json#sourceSha256']);
    }
  }
  return { ok: findings.length === 0, findings };
}

module.exports = { diskIdentity, normalize, snapshot, verify };
