'use strict';
/**
 * backup.js — 写入前的可验证备份。
 *
 * 安装版 CLI 没有专用工程导出/备份 API（实测 doc api --search backup 为空）。
 * `.eprj3` 是双向同步目录，因此权威备份 = 持久化屏障 + 磁盘稳定 + 目录快照 + 哈希复核。
 * 拿不到可验证备份时拒绝写入，不用“应该已经保存了”蒙混。
 */
const fs = require('fs');
const path = require('path');
const client = require('../client/backup');
const { hashTree, mkdirp, sha256File, writeJsonAtomic } = require('./evidence');

function sleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* 同步等待；备份窗口很短，不引入依赖 */ }
}

function copyDir(src, dest) {
  mkdirp(dest);
  let count = 0;
  const skip = /^(\.git|\.wishpcb|node_modules)$/i;
  const walk = (s, d) => {
    for (const e of fs.readdirSync(s, { withFileTypes: true })) {
      if (e.isDirectory() && skip.test(e.name)) continue;
      const sp = path.join(s, e.name);
      const dp = path.join(d, e.name);
      if (e.isDirectory()) { mkdirp(dp); walk(sp, dp); } else if (e.isFile()) { fs.copyFileSync(sp, dp); count += 1; }
    }
  };
  walk(src, dest);
  return count;
}

async function waitForStableDisk(projectRoot, { intervalMs = 120, timeoutMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let prev = hashTree(projectRoot);
  while (Date.now() < deadline) {
    sleep(intervalMs);
    const next = hashTree(projectRoot);
    if (next.sha256 === prev.sha256) return { ok: true, hash: next, attempts: 2 };
    prev = next;
  }
  return { ok: false, hash: prev, attempts: Math.max(2, Math.floor(timeoutMs / intervalMs)) };
}

async function waitForStableDiskAsync(projectRoot, opts = {}) {
  const intervalMs = opts.intervalMs || 120;
  const timeoutMs = opts.timeoutMs || 3000;
  const deadline = Date.now() + timeoutMs;
  let prev = hashTree(projectRoot);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const next = hashTree(projectRoot);
    if (next.sha256 === prev.sha256) return { ok: true, hash: next, attempts: 2 };
    const before = new Map(prev.files.map((f) => [f.path, f.sha256]));
    next.unstablePaths = next.files.filter((f) => before.get(f.path) !== f.sha256).map((f) => f.path);
    prev = next;
    if (Date.now() >= deadline) return { ok: false, hash: prev, attempts: Math.max(2, Math.floor(timeoutMs / intervalMs)), unstablePaths: prev.unstablePaths || [] };
  }
}

async function create(ctx) {
  const findings = [];
  const backupDir = path.join(ctx.runDir, 'backup', 'project');
  const startedAt = new Date().toISOString();

  const barrierMissing = !!(ctx.capabilities && Array.isArray(ctx.capabilities.missing) && ctx.capabilities.missing.some((m) => m.group === 'barriers'));
  if (ctx.session && ctx.capabilities && !barrierMissing) {
    const res = ctx.bridge.invoke(ctx.session, client.source({ projectId: ctx.identity && ctx.identity.projectUuid }), { operation: 'project.persistBarrier', timeoutMs: ctx.timeoutMs });
    if (!res.ok) {
      findings.push({ code: 'X004', level: 'error', msg: `持久化屏障失败：${res.message}`, fix: '先解决客户端落盘错误，再重新备份', evidence: ['exec/operations.jsonl'] });
      return { ok: false, findings, backup: null };
    }
    if (res.value && res.value.timeout) {
      findings.push({ code: 'X004', level: 'error', msg: '持久化屏障超时，磁盘状态未知', fix: '加大超时或人工确认客户端已落盘后重跑', evidence: ['exec/operations.jsonl'] });
      return { ok: false, findings, backup: null };
    }
  }

  const stable = await waitForStableDiskAsync(ctx.projectRoot, ctx.backupWait || {});
  if (!stable.ok) {
    findings.push({ code: 'X004', level: 'error', msg: `工程目录在备份窗口内仍在变化，无法形成稳定基线：${(stable.unstablePaths || []).join(', ') || '未知文件'}`, fix: '关闭其他写入进程后重跑', evidence: ['exec/backup.json'] });
    return { ok: false, findings, backup: null };
  }

  const source = stable.hash;
  let copied = 0;
  try {
    copied = copyDir(ctx.projectRoot, backupDir);
  } catch (e) {
    findings.push({ code: 'X004', level: 'error', msg: `备份复制失败：${e.message}`, fix: '检查磁盘空间与权限', evidence: [] });
    return { ok: false, findings, backup: null };
  }

  const backupHash = hashTree(backupDir, { skip: null });
  if (backupHash.fileCount !== source.fileCount || backupHash.sha256 !== source.sha256) {
    findings.push({
      code: 'X004',
      level: 'error',
      msg: `备份哈希不匹配：源 ${source.sha256.slice(0, 12)}… / 备份 ${backupHash.sha256.slice(0, 12)}…`,
      fix: '删除不可信备份并重新生成；不得在无可验证备份时写入',
      evidence: ['exec/backup.json'],
    });
    return { ok: false, findings, backup: null };
  }

  const backup = {
    schema: 'pcb-exec/backup/1',
    backupDir,
    copiedFiles: copied,
    sourceSha256: source.sha256,
    backupSha256: backupHash.sha256,
    sourceFileCount: source.fileCount,
    startedAt,
    finishedAt: new Date().toISOString(),
    method: 'persistence-barrier+stable-disk-copy+sha256',
    note: '安装版 CLI 无专用工程导出 API；.eprj3 双向同步目录经稳定哈希复核后作为权威备份。',
  };
  writeJsonAtomic(path.join(ctx.runDir, 'exec', 'backup.json'), backup);
  return { ok: true, findings: [], backup };
}

module.exports = { copyDir, create, sha256File, waitForStableDisk, waitForStableDiskAsync };
