'use strict';
/**
 * docs-sync.js — DESIGN.md / BOM.csv / CHECKLIST.md 三文档同步门禁。
 *
 * 只查同步与证据引用，不重写评审结论：
 * R017 文档齐全，R018 版本一致，R019 CHECKLIST 每项有证据或签字。
 */
const fs = require('fs');
const path = require('path');

function readTextSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
}

function findFile(roots, re) {
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    const walk = (dir, depth) => {
      if (depth > 3) return null;
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
      for (const e of ents) {
        if (e.name === '.git' || e.name === 'node_modules' || e.name === '.wishpcb') continue;
        const p = path.join(dir, e.name);
        if (e.isFile() && re.test(e.name)) return p;
        if (e.isDirectory()) { const hit = walk(p, depth + 1); if (hit) return hit; }
      }
      return null;
    };
    const hit = walk(root, 0);
    if (hit) return hit;
  }
  return null;
}

function docVersion(text) {
  if (!text) return null;
  const m = /(?:^|\n)\s*(?:version|版本)\s*[:：]\s*([0-9][0-9A-Za-z.\-+]*)/i.exec(text)
    || /(?:^|\n)\s*v([0-9]+\.[0-9]+\.[0-9A-Za-z.\-+]*)/.exec(text);
  return m ? (m[1] || m[0]).trim() : null;
}

function checklistItems(text) {
  return String(text || '').split(/\r?\n/)
    .map((line, idx) => ({ line, idx: idx + 1 }))
    .filter((x) => /^\s*[-*]\s*\[[ xX]\]/.test(x.line));
}

function verify(opts) {
  const project = path.resolve(opts.project || '.');
  const deliver = opts.deliver ? path.resolve(opts.deliver) : null;
  const roots = deliver ? [deliver, project] : [project];
  const findings = [];
  const add = (code, msg, fix, evidence = []) => findings.push({ code, level: 'error', msg, fix, evidence });

  const designMd = findFile(roots, /^DESIGN\.md$/i);
  const bom = findFile(roots, /^BOM\.csv$/i);
  const checklist = findFile(roots, /^CHECKLIST\.md$/i);

  const missing = [];
  if (!designMd) missing.push('DESIGN.md');
  if (!bom) missing.push('BOM.csv');
  if (!checklist) missing.push('CHECKLIST.md');
  if (missing.length) add('R017', `三文档不齐：缺 ${missing.join('、')}`, '补齐后再进入交付评审', missing);

  const designText = readTextSafe(designMd);
  const checklistText = readTextSafe(checklist);
  const expectedVersion = opts.version || (opts.design && (opts.design.version || opts.design.schemaVersion)) || null;
  if (expectedVersion) {
    const designVersion = docVersion(designText);
    if (!designVersion) add('R018', 'DESIGN.md 未声明版本', `写入 version: ${expectedVersion}`, [designMd]);
    else if (designVersion !== expectedVersion) add('R018', `DESIGN.md 版本 ${designVersion} 与 design.json ${expectedVersion} 不一致`, '按当前 design.json 更新文档', [designMd]);
    const checkVersion = docVersion(checklistText);
    if (!checkVersion) add('R018', 'CHECKLIST.md 未声明版本', `写入 version: ${expectedVersion}`, [checklist]);
    else if (checkVersion !== expectedVersion) add('R018', `CHECKLIST.md 版本 ${checkVersion} 与 design.json ${expectedVersion} 不一致`, '按当前设计更新清单', [checklist]);
  }

  const items = checklistItems(checklistText);
  if (checklist && !items.length) add('R019', 'CHECKLIST.md 没有可检查项', '把门禁、人工验证和 P1 接受项逐条列入 CHECKLIST', [checklist]);
  for (const item of items) {
    const checked = /^\s*[-*]\s*\[[xX]\]/.test(item.line);
    if (!checked) continue;
    const hasEvidence = /(evidence|证据)\s*[:：]\s*\S+/i.test(item.line) || /(签字|signed|approver)\s*[:：]\s*\S+/i.test(item.line) || /\.wishpcb\/runs\/[^\s]+/i.test(item.line);
    if (!hasEvidence) add('R019', `CHECKLIST.md L${item.idx} 已勾选但没有证据或签字：${item.line.trim().slice(0, 100)}`, '补 exec/ 证据路径、pkg 哈希或人工签字', [checklist]);
  }

  const p1 = opts.p1Issues || [];
  for (const issue of p1) {
    if (!checklistText || !new RegExp(`\\b${String(issue.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(checklistText)) {
      add('R019', `P1 问题 ${issue.id} 未进入 CHECKLIST.md`, '记录影响、处置和用户知晓', [checklist]);
    }
  }

  return { ok: findings.length === 0, findings, files: { designMd, bom, checklist } };
}

function arg(name) { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : null; }
function main() {
  if (process.argv[2] === 'verify') {
    const project = arg('project');
    if (!project) { console.error('需要 --project'); return 2; }
    const res = verify({ project, deliver: arg('deliver'), version: arg('version') });
    if (process.argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
    else for (const f of res.findings) console.log(`✗ ${f.code} ${f.msg}`);
    return res.ok ? 0 : 1;
  }
  console.error('用法：node docs-sync.js verify --project <dir> [--deliver <dir>] [--version <v>] [--json]');
  return 2;
}

module.exports = { verify, findFile, docVersion, checklistItems };
if (require.main === module) process.exit(main());
