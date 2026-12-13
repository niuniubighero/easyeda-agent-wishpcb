'use strict';
/**
 * verdict.js — 评审 verdict 与 issue ledger 的结构校验。
 *
 * 只校验格式、哈希、来源和状态；不生成评审结论，也不替评审者判断设计。
 */
const fs = require('fs');
const crypto = require('crypto');

const VERDICT_SCHEMA = 'pcb-design-review/verdict/2';
const LEDGER_SCHEMA = 'pcb-design-review/ledger/1';
const REVIEW_STATES = ['pending', 'reviewing', 'passed', 'rejected', 'fixing', 'recheck'];
const REVIEW_TRANSITIONS = {
  pending: ['reviewing'],
  reviewing: ['passed', 'rejected'],
  rejected: ['fixing'],
  fixing: ['recheck'],
  recheck: ['passed', 'rejected'],
  passed: [],
};
const ISSUE_STATES = ['open', 'fixed', 'verified'];
const LEGAL_ISSUE_TRANSITIONS = { open: ['fixed'], fixed: ['verified'], verified: [] };

function sha256Text(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
function sha256File(file) { return sha256Text(fs.readFileSync(file)); }

function readJsonSafe(file) {
  if (!file || !fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function finding(code, msg, fix, evidence = []) {
  return { code, level: 'error', msg, fix, evidence, confidence: 'high' };
}

function normalizeFinding(f, idx) {
  const severity = f.severity === 'warn' ? 'warn' : 'error';
  return {
    severity,
    priority: f.priority || (severity === 'error' ? 'P0' : 'P1'),
    code: f.code || `REVIEW_${idx + 1}`,
    confidence: f.confidence || 'medium',
    evidence: Array.isArray(f.evidence) ? f.evidence : [],
    msg: f.msg || '',
    fix: f.fix || '',
    issueId: f.issueId || null,
  };
}

function validateVerdict(v, expected = {}) {
  const findings = [];
  if (!v || typeof v !== 'object') return [finding('R022', '评审 verdict 缺失或不是 JSON', '由 fresh reviewer 产出 verdict')];
  if (v.schema !== VERDICT_SCHEMA) findings.push(finding('R022', `verdict schema 必须是 ${VERDICT_SCHEMA}，实际 ${v.schema || '缺失'}`, '使用当前评审模板'));
  if (!REVIEW_STATES.includes(v.status)) findings.push(finding('R022', `非法评审状态 ${v.status}`, `只允许 ${REVIEW_STATES.join(' / ')}`));
  if (!Array.isArray(v.statusHistory) || !v.statusHistory.length) {
    findings.push(finding('R022', 'verdict 缺 statusHistory，无法证明合法评审状态流转', '记录 pending → reviewing → passed/rejected，以及 rejected → fixing → recheck'));
  } else {
    let prev = null;
    for (const h of v.statusHistory) {
      const cur = h && h.status;
      if (!REVIEW_STATES.includes(cur)) findings.push(finding('R022', `statusHistory 含非法状态 ${cur}`, `只允许 ${REVIEW_STATES.join(' / ')}`));
      else if (prev && !(REVIEW_TRANSITIONS[prev] || []).includes(cur)) findings.push(finding('R020', `评审状态存在非法跳转 ${prev} → ${cur}`, '只能按 pending→reviewing→passed/rejected 或 rejected→fixing→recheck→passed/rejected 流转'));
      if (cur) prev = cur;
    }
    if (prev && prev !== v.status) findings.push(finding('R020', `statusHistory 终态 ${prev} 与 verdict.status ${v.status} 不一致`, '修正状态或补充流转记录'));
  }
  if (expected.stage && v.stage !== expected.stage) findings.push(finding('R022', `verdict 阶段 ${v.stage || '缺失'} 与要求 ${expected.stage} 不一致`, '重新执行对应阶段盲审'));
  if (!v.reviewer) findings.push(finding('R022', 'verdict 缺 reviewer', '评审者身份必须可追溯'));
  if (!v.executor) findings.push(finding('R022', 'verdict 缺 executor', '必须能证明评审者不是执行者'));
  if (v.reviewer && v.executor && v.reviewer === v.executor) findings.push(finding('R022', '评审者与执行者相同，属于自评', '用无继承上下文的 fresh reviewer 重审'));
  if (!v.reviewPackageSha256) findings.push(finding('R020', 'verdict 缺评审包哈希', '评审必须绑定 pkg.json 的 SHA-256'));
  else if (expected.reviewPackageSha256 && v.reviewPackageSha256 !== expected.reviewPackageSha256) findings.push(finding('R020', 'verdict 绑定的评审包已变化', '重新生成评审包并重审'));
  if (!v.inputHashes || typeof v.inputHashes !== 'object') findings.push(finding('R020', 'verdict 缺输入哈希', '记录 design/BOM/lock/证据哈希后才能判断 fresh'));
  else if (expected.inputHashes) {
    for (const [k, hash] of Object.entries(expected.inputHashes)) {
      if (v.inputHashes[k] !== hash) findings.push(finding('R020', `输入 ${k} 已变化，旧 verdict 失效`, '重新执行盲审'));
    }
  }
  if (!Array.isArray(v.findings)) findings.push(finding('R022', 'verdict 缺 findings 数组', '即使通过也要写空数组'));
  return findings;
}

function validateLedger(ledger) {
  const findings = [];
  if (!ledger) return findings;
  if (ledger.schema !== LEDGER_SCHEMA) findings.push(finding('R020', `ledger schema 必须是 ${LEDGER_SCHEMA}`, '使用当前 ledger 模板'));
  for (const issue of ledger.issues || []) {
    if (!issue.id) findings.push(finding('R020', 'ledger issue 缺 id', '每个问题必须可追踪'));
    if (!ISSUE_STATES.includes(issue.status)) findings.push(finding('R020', `issue ${issue.id} 状态非法：${issue.status}`, `只允许 ${ISSUE_STATES.join(' → ')}`));
    let prev = null;
    for (const h of issue.history || []) {
      if (prev && !(LEGAL_ISSUE_TRANSITIONS[prev] || []).includes(h.status)) {
        findings.push(finding('R020', `issue ${issue.id} 存在非法状态跳转 ${prev} → ${h.status}`, '只能 open → fixed → verified'));
      }
      prev = h.status;
    }
  }
  return findings;
}

function p0Open(ledger) {
  return ((ledger && ledger.issues) || []).filter((i) => i.priority === 'P0' && i.status !== 'verified');
}

function p1Unaccepted(ledger) {
  return ((ledger && ledger.issues) || []).filter((i) => i.priority === 'P1' && i.status !== 'verified' && !i.userAccepted);
}

function escalations(ledger) {
  return ((ledger && ledger.issues) || []).filter((i) => i.status !== 'verified' && Number(i.rounds || 0) >= 2);
}

module.exports = {
  VERDICT_SCHEMA,
  LEDGER_SCHEMA,
  REVIEW_STATES,
  REVIEW_TRANSITIONS,
  ISSUE_STATES,
  LEGAL_ISSUE_TRANSITIONS,
  escalations,
  finding,
  normalizeFinding,
  p0Open,
  p1Unaccepted,
  readJsonSafe,
  sha256File,
  sha256Text,
  validateLedger,
  validateVerdict,
};
