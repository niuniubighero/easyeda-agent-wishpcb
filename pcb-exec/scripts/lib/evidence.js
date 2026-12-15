'use strict';
/**
 * evidence.js — run 级证据目录与 current 指针。
 *
 * 为什么要有 runId：备份、临时导出和旧证据都可能比正式产物字母序更靠前。
 * flow 只读 current.json 指向的那一份证据，绝不递归“找最新 PCB”。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKIP_DIR = /^(\.git|\.wishpcb|node_modules|_?archive.*|_?trash|backup.*|old.*|tmp|temp)$/i;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeJsonAtomic(file, data) {
  mkdirp(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
  return file;
}

function hashTree(root, { skip = SKIP_DIR, include = null } = {}) {
  const files = [];
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (e.isDirectory()) {
        if (!skip || !skip.test(e.name)) walk(abs);
      } else if (e.isFile() && (!include || include(rel))) {
        let st = null;
        try { st = fs.statSync(abs); } catch (err) { st = null; }
        files.push({
          path: rel,
          size: st ? st.size : null,
          mtimeMs: st ? st.mtimeMs : null,
          sha256: st ? sha256File(abs) : null,
        });
      }
    }
  };
  walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { root, fileCount: files.length, files, sha256: sha256(files.map((f) => `${f.path}:${f.sha256}:${f.size}`).join('\n')) };
}

function makeRunId() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `run-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function resolveRunDir(projectRoot, out) {
  if (out) {
    const abs = path.resolve(out);
    mkdirp(abs);
    return { runDir: abs, runId: path.basename(abs), managedByProject: false };
  }
  const runId = makeRunId();
  const runDir = path.join(path.resolve(projectRoot), '.wishpcb', 'runs', runId);
  mkdirp(runDir);
  return { runDir, runId, managedByProject: true };
}

function currentFile(projectRoot) {
  return path.join(path.resolve(projectRoot), '.wishpcb', 'current.json');
}

function loadCurrent(projectRoot) {
  const file = currentFile(projectRoot);
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const manifestPath = path.resolve(path.dirname(file), data.manifestPath || '');
  const manifestExists = fs.existsSync(manifestPath);
  const manifestSha256 = manifestExists ? sha256File(manifestPath) : null;
  return {
    ...data,
    file,
    runDir: path.resolve(path.dirname(file), data.runDir || ''),
    manifestPath,
    manifestExists,
    manifestSha256,
    manifestHashMatches: manifestExists && manifestSha256 === data.manifestSha256,
    manifest: manifestExists ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null,
  };
}

function writeEvidence(runDir, rel, data) {
  const file = path.join(runDir, rel);
  writeJsonAtomic(file, data);
  return file;
}

function appendOperation(runDir, record) {
  const file = path.join(runDir, 'exec', 'operations.jsonl');
  mkdirp(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
  return file;
}

function finalizeManifest(ctx) {
  const { runDir, runId, projectRoot, profile, strategy, status, startedAt, plan, installation, session, identity, capabilities, findings } = ctx;
  // 延迟 require：planner 依赖本模块的 sha256，顶层互相 require 会形成加载期循环。
  // effect 一律由 planner.effectOf 给出（route.apply 的 read/write 取决于 strategy），
  // 下游 pcb-flow 直接读这个字段，不许再按操作名猜第二套判定。
  const planner = require('./planner');
  const evidence = hashTree(runDir, {
    skip: null,
    include: (rel) => rel !== 'manifest.json' && rel !== 'manifest.sha256',
  });
  const manifest = {
    schema: 'pcb-exec/manifest/1',
    runId,
    runDir,
    profile,
    strategy,
    status,
    projectRoot: path.resolve(projectRoot),
    startedAt,
    finishedAt: new Date().toISOString(),
    client: installation ? {
      distribution: installation.distribution,
      product: installation.product,
      executable: installation.executable,
      version: installation.version,
      buildId: installation.buildId,
    } : null,
    session: session || null,
    identity: identity || null,
    capabilities: capabilities ? { ok: capabilities.ok, missing: capabilities.missing, optionalMissing: capabilities.optionalMissing } : null,
    plan: plan ? {
      path: plan.path,
      sha256: plan.sha256,
      operations: (plan.data.operations || []).map((o) => ({ opId: o.opId, op: o.op, effect: planner.effectOf(plan.data, o) })),
    } : null,
    evidence,
    findings: findings || [],
  };
  const manifestPath = writeJsonAtomic(path.join(runDir, 'manifest.json'), manifest);
  const manifestSha256 = sha256File(manifestPath);
  fs.writeFileSync(`${manifestPath}.sha256`, `${manifestSha256}\n`);
  return { manifest, manifestPath, manifestSha256 };
}

function updateCurrent(projectRoot, manifestResult, { profile, status, managedByProject }) {
  if (!managedByProject) return null;
  const rel = (p) => path.relative(path.join(path.resolve(projectRoot), '.wishpcb'), p).split(path.sep).join('/');
  const data = {
    schema: 'pcb-exec/current/1',
    runId: manifestResult.manifest.runId,
    runDir: rel(manifestResult.manifest.runDir),
    manifestPath: rel(manifestResult.manifestPath),
    manifestSha256: manifestResult.manifestSha256,
    profile,
    status,
    updatedAt: new Date().toISOString(),
  };
  const file = currentFile(projectRoot);
  writeJsonAtomic(file, data);
  return { file, data };
}

module.exports = {
  SKIP_DIR,
  appendOperation,
  appendEvidence: appendOperation,
  currentFile,
  finalizeManifest,
  hashTree,
  loadCurrent,
  makeRunId,
  mkdirp,
  resolveRunDir,
  sha256,
  sha256File,
  updateCurrent,
  writeEvidence,
  writeJsonAtomic,
};
