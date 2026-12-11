'use strict';
/**
 * routecheck.js — Top-K 真布线验证。
 *
 * 几何评分（出口探测/HPWL/密度）只是代理指标；12-10 空气质检仪的教训是
 * 7 个 0.4mm 连接器网络在几何分看不出差别的布局里实际布不通。
 * 这里把 route.py（真布线器）+ drc_full.py（真 DRC）接进来，对 Top-K
 * 候选各跑一遍，用三个硬指标复核：
 *   1. violations — DRC 间距违规数（短路风险）
 *   2. openNets   — 未连通网络数（布不通）
 *   3. islands    — 3V3/GND 平面岛数（平面被切碎的代价，取 max）
 * 字典序排在几何 key 前面：真布线结果永远压过几何预测。
 *
 * 外部依赖（显式给路径，不猜环境）：
 *   - python 可执行文件（需带 numpy）
 *   - route.py / drc_full.py（工程目录里的那份，随板子演进）
 * 每个候选在独立工作目录跑：写预测 dump → route → drc，互不污染。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const M = require('./model');

/** 解析 drc_full.py 的文本输出 → 三指标。格式变化时宁可报 parse_error 也不给假 0。 */
function parseDrc(text) {
  const t = String(text || '');
  const viol = t.match(/===\s*VIOLATIONS\s*\([^)]*\)\s*:\s*(\d+)\s*===/);
  const open = t.match(/===\s*OPEN NETS\s*:\s*(\d+)\s*===/);
  const v33 = t.match(/islands holding a 3V3 point:\s*(\d+)/);
  const gnd = t.match(/islands holding a GND point:\s*(\d+)/);
  const verdict = (t.match(/VERDICT:\s*(PASS|FAIL)/) || [])[1] || null;
  const missing = [];
  if (!viol) missing.push('VIOLATIONS');
  if (!open) missing.push('OPEN NETS');
  if (!verdict) missing.push('VERDICT');
  if (missing.length) {
    return { parseError: `drc_full 输出缺 ${missing.join('/')}，格式可能变了`, violations: null, openNets: null, islands: null, verdict: null };
  }
  const islands = Math.max(v33 ? Number(v33[1]) : 1, gnd ? Number(gnd[1]) : 1);
  return {
    parseError: null,
    violations: Number(viol[1]),
    openNets: Number(open[1]),
    islands,
    v33Islands: v33 ? Number(v33[1]) : null,
    gndIslands: gnd ? Number(gnd[1]) : null,
    verdict,
  };
}

/**
 * 对一个候选跑真布线 + DRC。
 * @param {object} o { baseModel, deltas, workDir, routePy, drcPy, python, routeTimeoutMs }
 * @returns {object} { ok, violations, openNets, islands, verdict, seconds, error }
 */
function checkCandidate(o) {
  const t0 = Date.now();
  const wd = o.workDir;
  fs.mkdirSync(wd, { recursive: true });
  // 1. 预测布局落成 route.py 认识的 dump（mil）。route.py 硬读 cwd/pcb-dump.json。
  const predicted = M.applyDeltas(o.baseModel, o.deltas || []);
  fs.writeFileSync(path.join(wd, 'pcb-dump.json'), `${JSON.stringify(M.toDump(predicted))}\n`);
  // 2. 真布线
  try {
    const out = execFileSync(o.python, [o.routePy, '--out', 'pcb-tracks.json'], {
      cwd: wd,
      timeout: o.routeTimeoutMs || 900000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    fs.writeFileSync(path.join(wd, 'route.log'), out);
  } catch (e) {
    return { ok: false, error: `route.py 失败：${(e.stderr || e.message || '').toString().slice(-400)}`, seconds: (Date.now() - t0) / 1000 };
  }
  if (!fs.existsSync(path.join(wd, 'pcb-tracks.json'))) {
    return { ok: false, error: 'route.py 没产出 pcb-tracks.json', seconds: (Date.now() - t0) / 1000 };
  }
  // 3. 真 DRC
  let drcText;
  try {
    drcText = execFileSync(o.python, [o.drcPy, 'pcb-tracks.json', 'pcb-dump.json'], {
      cwd: wd, timeout: 300000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    // drc_full 有违规时 exit 1，stdout 仍完整 —— 先取 stdout，取不到才算失败
    drcText = e.stdout;
    if (!drcText) return { ok: false, error: `drc_full.py 失败：${(e.stderr || e.message || '').toString().slice(-400)}`, seconds: (Date.now() - t0) / 1000 };
  }
  fs.writeFileSync(path.join(wd, 'drc.log'), drcText);
  const m = parseDrc(drcText);
  if (m.parseError) return { ok: false, error: m.parseError, seconds: (Date.now() - t0) / 1000 };
  return { ok: true, ...m, seconds: Number(((Date.now() - t0) / 1000).toFixed(1)) };
}

module.exports = { parseDrc, checkCandidate };
