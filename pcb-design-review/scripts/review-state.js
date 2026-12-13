'use strict';
/**
 * review-state.js — 评审状态机门禁。
 *
 * 流程只认文件化状态：pending → reviewing → passed/rejected，
 * rejected → fixing → recheck → passed/rejected。
 * issue 只能 open → fixed → verified；fixed 不等于通过。
 */
const fs = require('fs');
const path = require('path');
const V = require('./lib/verdict');

const STAGE_FILES = {
  S3: 'sch-review.json',
  S3_5: 'layout-review.json',
  S4_5: 'layout-review.json',
  layout: 'layout-review.json',
  aesthetics: 'aesthetics-review.json',
  S5: 'final-review.json',
  final: 'final-review.json',
};

function resolveRunDir(project) {
  const currentFile = path.join(project, '.wishpcb', 'current.json');
  const current = V.readJsonSafe(currentFile);
  if (!current || !current.runDir) return { current: null, runDir: null };
  const runDir = path.resolve(path.dirname(currentFile), current.runDir);
  return { current, runDir };
}

function stageFile(stage) {
  return STAGE_FILES[stage] || STAGE_FILES[String(stage).replace('.', '_')] || null;
}

function verify(opts) {
  const project = path.resolve(opts.project || '.');
  const stage = opts.stage || 'S5';
  const findings = [];
  const push = (code, msg, fix, evidence = []) => findings.push({ code, level: 'error', msg, fix, evidence });
  const { current, runDir } = resolveRunDir(project);
  if (!runDir || !fs.existsSync(runDir)) {
    push('R021', '找不到 .wishpcb/current.json 指向的原生证据 run', '先运行 pcb-exec run 生成证据', ['.wishpcb/current.json']);
    return { ok: false, findings, stage, runDir: null };
  }

  const manifestPath = path.resolve(path.dirname(path.join(project, '.wishpcb', 'current.json')), current.manifestPath || '');
  const manifest = V.readJsonSafe(manifestPath);
  if (!manifest) push('R021', 'manifest.json 缺失或不可读', '重新运行 pcb-exec', [manifestPath]);
  else if (current.manifestSha256 && V.sha256File(manifestPath) !== current.manifestSha256) push('R021', 'current.json 的 manifest 哈希不匹配', '证据被篡改或写入中断；重新生成 run', ['.wishpcb/current.json']);

  const requiredExec = ['exec/session.json', 'exec/capabilities.json', 'exec/operations.jsonl'];
  if (stage === 'S3') requiredExec.push('exec/sch-drc.json');
  if (stage === 'S5') requiredExec.push('exec/pcb-drc.json', 'exec/netlist-diff.json', 'exec/copper.json', 'exec/pour.json', 'exec/route-result.json', 'exec/project-export.json');
  for (const rel of requiredExec) {
    const f = path.join(runDir, rel);
    if (!fs.existsSync(f)) push('R021', `原始执行证据缺失：${rel}`, '重新运行对应的 pcb-exec 操作并导出证据', [rel]);
  }
  if (manifest && manifest.evidence && Array.isArray(manifest.evidence.files)) {
    for (const item of manifest.evidence.files) {
      const f = path.join(runDir, item.path);
      if (!fs.existsSync(f)) push('R021', `manifest 记录的证据文件缺失：${item.path}`, '重新生成 run；不要手工删除证据', [item.path]);
      else if (item.sha256 && V.sha256File(f) !== item.sha256) push('R021', `manifest 记录的证据哈希不匹配：${item.path}`, '证据被篡改或写入中断；重新生成 run', [item.path]);
    }
  }

  const fileName = stageFile(stage);
  if (!fileName) push('R022', `未知评审阶段 ${stage}`, '使用 S3 / layout / aesthetics / S5');
  const verdictPath = path.join(runDir, 'review', fileName || 'final-review.json');
  const verdict = V.readJsonSafe(verdictPath);
  const ledgerPath = path.join(runDir, 'review', 'ledger.json');
  const ledger = V.readJsonSafe(ledgerPath);
  const expected = {
    stage,
    reviewPackageSha256: opts.reviewPackageSha256 || null,
    inputHashes: opts.inputHashes || null,
  };

  findings.push(...V.validateVerdict(verdict, expected).map((f) => ({ ...f, evidence: [...(f.evidence || []), path.relative(project, verdictPath)] })));
  if (ledger) findings.push(...V.validateLedger(ledger).map((f) => ({ ...f, evidence: [...(f.evidence || []), path.relative(project, ledgerPath)] })));

  if (verdict) {
    if (verdict.status !== 'passed') push('R020', `评审状态为 ${verdict.status}，未通过`, '按 findings 修复后进入 fixing → recheck，由 fresh reviewer 复核', [verdictPath]);
    const p0 = V.p0Open(ledger);
    if (p0.length) push('R020', `还有 ${p0.length} 个 P0 未 verified：${p0.map((i) => i.id).join(',')}`, 'P0 必须 fixed 后由同一评审包哈希的 fresh verdict 标记 verified', [ledgerPath]);
    const p1 = V.p1Unaccepted(ledger);
    if (p1.length) push('R023', `还有 ${p1.length} 个 P1 未修复且无用户书面接受：${p1.map((i) => i.id).join(',')}`, '修复 P1，或在 CHECKLIST.md 记录影响与用户接受', [ledgerPath]);
    const esc = V.escalations(ledger);
    if (esc.length) push('R020', `同一根因返工两轮仍未关闭：${esc.map((i) => `${i.id}/${i.rootCause || '未分类'}`).join(',')}`, '停止自动返工，升级人工决策', [ledgerPath]);
    const verdictIssues = (verdict.findings || []).filter((f) => f.severity === 'error').length;
    if (verdict.ok === false || verdictIssues > 0) {
      if (verdict.status === 'passed') push('R020', 'verdict 标为 passed 但仍含 error findings', '修正 verdict；error 未清零不得通过', [verdictPath]);
    }
  }

  const errors = findings.filter((f) => f.level === 'error');
  return { ok: !errors.length, findings, stage, runDir, verdictPath, ledgerPath, escalations: V.escalations(ledger) };
}

function arg(name) { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : null; }
function main() {
  const cmd = process.argv[2];
  if (cmd === 'verify') {
    const project = arg('project');
    if (!project) { console.error('需要 --project <工程目录>'); return 2; }
    const res = verify({ project, stage: arg('stage') || 'S5', reviewPackageSha256: arg('package-hash'), inputHashes: arg('input-hashes') ? JSON.parse(arg('input-hashes')) : null });
    if (process.argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(`评审状态机：${res.findings.length} 条阻断`);
      for (const f of res.findings) console.log(`✗ ${f.code} ${f.msg}`);
    }
    return res.ok ? 0 : 1;
  }
  console.error('用法：node review-state.js verify --project <dir> [--stage S3|layout|aesthetics|S5] [--package-hash <sha>] [--json]');
  return 2;
}

module.exports = { verify, resolveRunDir, stageFile };
if (require.main === module) process.exit(main());
