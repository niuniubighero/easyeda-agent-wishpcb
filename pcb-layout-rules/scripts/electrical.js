'use strict';
/**
 * electrical.js — 原生证据驱动的电气验收门禁（E001–E009）。
 *
 * 只读 `.wishpcb/runs/<run-id>/exec/` 证据，不启动客户端、不访问网络、不改工程。
 * 证据缺失一律按“未获取”阻断；未知不等于通过。
 */
const fs = require('fs');
const path = require('path');

const RULES = {
  E001: { level: 'error', text: 'SCH DRC 错误未清零' },
  E002: { level: 'error', text: 'PCB DRC 不完整或违规未清零' },
  E003: { level: 'error', text: '仍有未布线网络' },
  E004: { level: 'error', text: '原理图/PCB 网表存在差异' },
  E005: { level: 'error', text: '真实铜拓扑存在浮铜、跨网短接或断路' },
  E006: { level: 'error', text: '过孔环距不满足设计规则' },
  E007: { level: 'error', text: '覆铜未重建或未读回真实填充' },
  E008: { level: 'error', text: '铜对象读回不完整或被截断' },
  E009: { level: 'error', text: '关键电源回路连续性证据不足或不通过' },
  E010: { level: 'error', text: '通孔焊盘环距不满足显式阈值，或证据不足以判定' },
};

const EXPLAIN = {
  E001: '原理图 DRC 是网表正确性的第一道门。warning 策略必须显式配置，缺省不放行。',
  E002: 'PCB_Drc.checkDetailed 可能返回 INCOMPLETE_RESULT；这不是“0 违规”，必须判失败。',
  E003: 'route-result 必须给出终态与真实可解析的未布线数量。manual-required / unknown 都不是已完成；飞线计数取自 PCB_Document.getRatlines 的完整分页（权威计数为 total，翻页必须到 hasMore=false），且 getCalculatingRatlineStatus 必须为 active —— 空 items 不等于 0 飞线。',
  E004: '原理图与 PCB 网表必须逐焊盘一致，差异数组长度必须为 0。',
  E005: '用真实铜对象建网连通图：空网络=浮铜，不同网坐标接触=跨网，焊盘分裂成多个连通分量=断路。',
  E006: '过孔环距 = (外径 - 孔径) / 2，必须达到当前设计规则；规则缺失时不得猜默认值。',
  E007: '只有覆铜边框不够，必须读回 PCB_PrimitivePoured 的实际填充区域。',
  E008: 'counts 必须等于实际数组长度，且不得带 truncated 标记。',
  E009: '关键电源回路必须引用需求/设计中的明确对象；没有对应需求时标 not-applicable，不得把未知当通过。',
  E010: '通孔焊盘环距 = (min(shapeWidth, shapeHeight) − holeMaxDim) / 2，这是**保守下界**（用最小外形边对最大孔维度）。只对 mount=through-hole 且 metallization=true 的焊盘判定；阈值只能来自 constraints.electrical.padAnnularMin（req.electrical_rules 的 pad_annular_* 三件套 + 人确认），source 必须是 user/frozen。mount=unknown、偏心孔、POLYGON 外形、几何 getError、字段缺失一律"无法判定"并阻断，不估算；没有显式阈值时 fail-closed（P3.2 已实测默认 JLCPCB 两层板配置的 DRC groups 里没有环距组）。本项不覆盖 via 环距，那是 E006。',
};

function arg(name) { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : null; }
function has(name) { return process.argv.includes(`--${name}`); }

function readJsonSafe(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    let s = fs.readFileSync(file, 'utf8');
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    return JSON.parse(s);
  } catch (e) { return null; }
}

function resolveEvidence(opts) {
  if (opts.evidence) {
    const p = path.resolve(opts.evidence);
    return fs.existsSync(path.join(p, 'exec')) ? p : path.dirname(p);
  }
  const project = path.resolve(opts.project || '.');
  const current = readJsonSafe(path.join(project, '.wishpcb', 'current.json'));
  if (current && current.runDir) return path.resolve(project, '.wishpcb', current.runDir);
  return null;
}

function containsIncomplete(value) {
  const s = JSON.stringify(value || {});
  return /INCOMPLETE_RESULT/i.test(s);
}

function drcErrors(result) {
  if (result === null || result === undefined) return null;
  if (Array.isArray(result)) return result.length;
  if (Array.isArray(result.violations)) return result.violations.length;
  if (Array.isArray(result.errors)) return result.errors.length;
  if (typeof result.errorCount === 'number') return result.errorCount;
  if (typeof result.count === 'number') return result.count;
  return null;
}

function drcWarnings(result) {
  if (!result || typeof result !== 'object') return 0;
  if (Array.isArray(result.warnings)) return result.warnings.length;
  if (typeof result.warningCount === 'number') return result.warningCount;
  return 0;
}

const RING_RULE_RE = /(annular|pad\s*hole\s*ring|hole\s*ring|via\s*ring|环距|孔环)/i;

function readJsonStatus(file) {
  if (!file || !fs.existsSync(file)) return { exists: false, data: null, error: null };
  try {
    let s = fs.readFileSync(file, 'utf8');
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    return { exists: true, data: JSON.parse(s), error: null };
  } catch (e) {
    return { exists: true, data: null, error: e.message };
  }
}

function explicitThreshold(container, allowedSources) {
  if (!container || typeof container !== 'object') return null;
  const obj = container.viaAnnularMin && typeof container.viaAnnularMin === 'object' ? container.viaAnnularMin : null;
  const value = obj ? obj.value : container.viaAnnularMinMil;
  const source = obj ? obj.source : (container.viaAnnularMinSource || container.viaAnnularMinMilSource);
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (!allowedSources.includes(source)) return null;
  return { value, source };
}

function resolveViaAnnularMin(opts, designRules, lock, constraints) {
  if (typeof opts.viaAnnularMinMil === 'number' && Number.isFinite(opts.viaAnnularMinMil)) {
    return { value: opts.viaAnnularMinMil, source: opts.viaAnnularSource || 'user' };
  }
  const fromConstraints = explicitThreshold(constraints && constraints.electrical ? constraints.electrical : null, ['user', 'frozen'])
    || explicitThreshold(constraints, ['user', 'frozen']);
  if (fromConstraints) return fromConstraints;
  const fromLock = explicitThreshold(lock, ['user', 'frozen']);
  if (fromLock) return fromLock;
  if (designRules && typeof designRules.viaAnnularMinMil === 'number' && Number.isFinite(designRules.viaAnnularMinMil) && designRules.viaAnnularMinMil >= 0) {
    return {
      value: designRules.viaAnnularMinMil,
      source: (designRules.viaAnnularMin && designRules.viaAnnularMin.source) || designRules.viaAnnularMinSource || 'client-rule-configuration',
    };
  }
  return null;
}

function pcbDrcRingCoverage(pcbDrcFile) {
  if (!pcbDrcFile) return { covered: false, clean: false, reason: '缺 exec/pcb-drc.json' };
  const result = pcbDrcFile.result;
  if (!result || typeof result !== 'object') return { covered: false, clean: false, reason: 'PCB DRC 结果格式无法解析' };
  if (containsIncomplete(pcbDrcFile)) return { covered: false, clean: false, reason: 'PCB DRC 结果包含 INCOMPLETE_RESULT' };
  if (result.state === 'incomplete' || result.state === 'notChecked' || result.state === 'checking') {
    return { covered: false, clean: false, reason: `PCB DRC 状态为 ${result.state}` };
  }
  if (!['passed', 'failed'].includes(result.state)) return { covered: false, clean: false, reason: `PCB DRC 状态未知：${result.state || '缺失'}` };
  if (typeof result.failedItems !== 'number' || result.failedItems !== 0) return { covered: false, clean: false, reason: `PCB DRC failedItems=${result.failedItems}，不能证明完整覆盖` };
  const groups = Array.isArray(result.groups) ? result.groups : [];
  if (!groups.length) return { covered: false, clean: false, reason: 'PCB DRC 结果未包含 groups，无法证明覆盖环距规则' };
  const ringGroups = groups.filter((g) => g && RING_RULE_RE.test(String(g.name || '')));
  if (!ringGroups.length) return { covered: false, clean: false, reason: 'PCB DRC groups 中未找到 annular / Pad Hole Ring / 环距规则组' };
  const violations = Array.isArray(result.violations) ? result.violations : [];
  if (typeof result.totalCount === 'number' && result.totalCount !== violations.length) {
    return { covered: false, clean: false, reason: `PCB DRC totalCount=${result.totalCount} 与 violations.length=${violations.length} 不一致` };
  }
  const related = violations.filter((v) => v && RING_RULE_RE.test([v.ruleName, v.errorType, v.explanation].join(' ')));
  const groupCount = ringGroups.reduce((n, g) => n + (Number(g.count) || 0), 0);
  const clean = related.length === 0 && groupCount === 0;
  return {
    covered: true,
    clean,
    reason: clean ? null : `PCB DRC 已覆盖环距规则，但存在 ${related.length || groupCount} 条相关违规`,
    ringGroups,
    relatedViolationCount: related.length,
    ringGroupCount: groupCount,
  };
}

// ---------------------------------------------------------------- E010 通孔焊盘环距
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * E010 的阈值只有一个合法来源：constraints.electrical.padAnnularMin
 * （由 req.json 的 electrical_rules.pad_annular_* 三件套经 constraints derive 传播）。
 * 四件套缺一即视为"没有阈值" → 走 fail-closed 分支，不用 lock / design-rules / 默认值兜底。
 */
function resolvePadAnnularMin(constraints) {
  const container = constraints && constraints.electrical && typeof constraints.electrical === 'object'
    ? constraints.electrical : null;
  const t = container ? container.padAnnularMin : null;
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  const value = num(t.value);
  if (value === null || value <= 0) return null;
  if (t.unit !== 'mil') return null;
  if (!['user', 'frozen'].includes(t.source)) return null;
  if (typeof t.evidence !== 'string' || !t.evidence.trim()) return null;
  if (typeof t.confirmed_by !== 'string' || !t.confirmed_by.trim()) return null;
  return { value, source: t.source, evidence: t.evidence, confirmed_by: t.confirmed_by };
}

/**
 * 孔的最大维度（mil）。保守取法：
 *   ROUND → 直径；RECT（方孔）→ 边长；SLOT → max(槽宽, 槽长)；ROUND_RECT → max(宽, 长)。
 * 环距用 (min(shapeWidth, shapeHeight) − holeMaxDim) / 2，即"最小外形边 × 最大孔维度"，
 * 是真实环距的**下界**：真实值只会更大，不会更小，所以判过就不会漏。
 */
function holeMaxDim(p) {
  const d = num(p.holeDiameter);
  const l = num(p.holeLength);
  switch (p.holeType) {
    case 'ROUND':
    case 'RECT':
      return d;
    case 'SLOT':
    case 'ROUND_RECT':
      return d !== null && l !== null ? Math.max(d, l) : null;
    default:
      return null;
  }
}

/**
 * 单个金属化通孔焊盘的环距判定。
 * 返回 { ok:true, ring, holeMaxDim } 或 { ok:false, reason }（无法判定 → 上层阻断，不估算）。
 */
function padAnnularRing(p) {
  if (p.shapeSupported !== true) {
    return { ok: false, reason: `shapeSupported=${JSON.stringify(p.shapeSupported)}（外形 ${JSON.stringify(p.shapeKind)} 不支持尺寸推导）` };
  }
  if (!['ROUND', 'RECT', 'SLOT', 'ROUND_RECT'].includes(p.holeType)) {
    return { ok: false, reason: `holeType=${JSON.stringify(p.holeType)} 不在 ROUND/RECT/SLOT/ROUND_RECT 内` };
  }
  const w = num(p.shapeWidth);
  const h = num(p.shapeHeight);
  if (w === null || h === null || w <= 0 || h <= 0) {
    return { ok: false, reason: `shapeWidth/shapeHeight 缺失或非正数（${JSON.stringify(p.shapeWidth)}×${JSON.stringify(p.shapeHeight)}）` };
  }
  const hd = holeMaxDim(p);
  if (hd === null || !(hd > 0)) {
    return { ok: false, reason: `孔尺寸无法解析（holeDiameter=${JSON.stringify(p.holeDiameter)}, holeLength=${JSON.stringify(p.holeLength)}）` };
  }
  const ox = num(p.holeOffsetX);
  const oy = num(p.holeOffsetY);
  if (ox === null || oy === null) {
    return { ok: false, reason: `holeOffsetX/Y 未获取（${JSON.stringify(p.holeOffsetX)}, ${JSON.stringify(p.holeOffsetY)}），无法确认孔是否居中` };
  }
  if (ox !== 0 || oy !== 0) {
    return { ok: false, reason: `孔偏心（holeOffsetX=${ox}, holeOffsetY=${oy}），居中假设不成立，环距无法用 (min边−孔)/2 计算` };
  }
  if (p.getError && typeof p.getError === 'object') {
    const geoKeys = Object.keys(p.getError).filter((k) => /Pad|Hole|Shape|X|Y|Rotation/i.test(k));
    if (geoKeys.length) {
      return { ok: false, reason: `几何 getter 读取失败（${geoKeys.join(', ')}：${geoKeys.map((k) => p.getError[k]).join(' | ')}）` };
    }
  }
  const ring = (Math.min(w, h) - hd) / 2;
  if (!Number.isFinite(ring)) return { ok: false, reason: '环距计算结果非有限数' };
  return { ok: true, ring, holeMaxDim: hd, minSide: Math.min(w, h) };
}

/** PCB DRC 里明确报出的 pad annular / ring 类违规（复用 E006 的 RING_RULE_RE）。 */
function padAnnularDrcViolations(pcbDrcFile) {
  if (!pcbDrcFile) return { violations: [], parseable: false, reason: '缺 exec/pcb-drc.json' };
  const result = pcbDrcFile.result;
  if (!result || typeof result !== 'object' || !Array.isArray(result.violations)) {
    return { violations: [], parseable: false, reason: 'PCB DRC 结果格式无法解析' };
  }
  const hits = result.violations.filter((v) => v && RING_RULE_RE.test([v.ruleName, v.errorType, v.explanation].join(' ')));
  return { violations: hits, parseable: true, reason: null };
}

function dist2(a, b) { return (a.x - b.x) ** 2 + (a.y - b.y) ** 2; }
class DSU {
  constructor() { this.p = new Map(); }
  find(x) { if (!this.p.has(x)) this.p.set(x, x); let r = x; while (this.p.get(r) !== r) r = this.p.get(r); while (this.p.get(x) !== x) { const n = this.p.get(x); this.p.set(x, r); x = n; } return r; }
  union(a, b) { const ra = this.find(a); const rb = this.find(b); if (ra !== rb) this.p.set(ra, rb); }
}

function topologyFindings(copper, toleranceMil = 10) {
  const findings = [];
  const tol = Number.isFinite(toleranceMil) ? Math.abs(toleranceMil) : 10;
  const tol2 = tol * tol;
  const cell = Math.max(tol, 1);
  const grid = new Map();
  const points = [];
  const floatingSeen = new Set();
  const crossSeen = new Set();

  const pointKey = (x, y) => `${Math.floor(x / cell)}:${Math.floor(y / cell)}`;
  const addPoint = (net, kind, id, x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const p = { index: points.length, net: net === undefined || net === null ? '' : String(net), kind, id: id === undefined ? null : String(id), x, y };
    points.push(p);
    const k = pointKey(x, y);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(p);
    return p;
  };
  const addLineLike = (kind, o) => {
    const a = addPoint(o.net, kind, o.id, o.startX, o.startY);
    const b = addPoint(o.net, kind, o.id, o.endX, o.endY);
    if (a && b) dsu.union(a.index, b.index);
  };

  const dsu = new DSU();
  // 防御：字段缺失或不是数组时按空数组处理（结构非法由 E008/E010 报错），
  // 否则 for..of 会抛 TypeError，整个门禁连 JSON 都输出不了。
  const arr = (v) => (Array.isArray(v) ? v : []);
  for (const o of arr(copper.lines)) addLineLike('line', o);
  for (const o of arr(copper.arcs)) {
    if (Number.isFinite(o.startX) && Number.isFinite(o.startY) && Number.isFinite(o.endX) && Number.isFinite(o.endY)) addLineLike('arc', o);
    else addPoint(o.net, 'arc', o.id, o.x, o.y);
  }
  for (const o of arr(copper.vias)) addPoint(o.net, 'via', o.id, o.x, o.y);
  for (const o of arr(copper.pads)) addPoint(o.net, 'pad', o.id, o.x, o.y);

  for (const p of points) {
    if (!p.net) {
      const key = `${p.kind}:${p.id || p.index}`;
      if (!floatingSeen.has(key)) {
        floatingSeen.add(key);
        findings.push({ code: 'E005', level: 'error', msg: `发现无网络的${p.kind}对象 ${p.id || ''}`.trim(), fix: '删除浮铜或指定正确网络', evidence: ['exec/copper.json'] });
      }
    }
    const gx = Math.floor(p.x / cell);
    const gy = Math.floor(p.y / cell);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const bucket = grid.get(`${gx + dx}:${gy + dy}`);
        if (!bucket) continue;
        for (const q of bucket) {
          if (q.index <= p.index) continue;
          if (dist2(p, q) > tol2) continue;
          dsu.union(p.index, q.index);
          if (p.net && q.net && p.net !== q.net) {
            const pair = [p.net, q.net].sort().join('|');
            if (!crossSeen.has(pair)) {
              crossSeen.add(pair);
              findings.push({ code: 'E005', level: 'error', msg: `网络 ${p.net} 与 ${q.net} 的对象在 (${p.x},${p.y}) 附近接触`, fix: '拉开间距或修正错连', evidence: ['exec/copper.json'] });
            }
          }
        }
      }
    }
  }

  const pouredNets = new Set(((copper.poured || [])).filter((p) => (p.fillCount || 0) > 0).map((p) => String(p.net || '')));
  const pourBorderNets = new Set((copper.pours || []).map((p) => String(p.net || '')));
  const padsByNet = new Map();
  for (const p of points) {
    if (p.kind !== 'pad' || !p.net) continue;
    if (!padsByNet.has(p.net)) padsByNet.set(p.net, []);
    padsByNet.get(p.net).push(p);
  }
  for (const [net, pads] of padsByNet.entries()) {
    if (pads.length < 2) continue;
    if (pouredNets.has(net) || pourBorderNets.has(net)) continue;
    const roots = new Set(pads.map((p) => dsu.find(p.index)));
    if (roots.size > 1) {
      findings.push({ code: 'E005', level: 'error', msg: `网络 ${net} 的焊盘分裂为 ${roots.size} 个连通分量`, fix: '补走线/过孔，或确认覆铜已真实填充并连接', evidence: ['exec/copper.json', 'exec/pour.json'] });
    }
  }
  return findings;
}

function check(opts) {
  const findings = [];
  const notes = [];
  const add = (code, msg, fix, evidence = [], extra = {}) => findings.push({ code, level: RULES[code].level, msg, fix, evidence, ...extra });
  const runDir = resolveEvidence(opts);
  if (!runDir) {
    add('E002', '找不到原生执行证据（.wishpcb/current.json 或 --evidence）', '先运行 pcb-exec run 生成 exec/ 证据；legacy 模式不得假装电气通过', ['.wishpcb/current.json']);
    return { ok: false, findings, evidenceDir: null };
  }
  const execDir = path.join(runDir, 'exec');
  const read = (name) => readJsonSafe(path.join(execDir, name));
  const schDrcFile = read('sch-drc.json');
  const pcbDrcFile = read('pcb-drc.json');
  const netlistDiff = read('netlist-diff.json');
  const copperFile = read('copper.json');
  const pourFile = read('pour.json');
  const routeFile = read('route-result.json');
  const designRulesStatus = readJsonStatus(path.join(execDir, 'design-rules.json'));
  const designRules = designRulesStatus.data;
  const design = readJsonSafe(opts.design) || null;
  const lock = readJsonSafe(opts.lock) || null;
  const constraints = readJsonSafe(opts.constraints) || null;
  const strictWarnings = opts.warningPolicy === 'error';

  // E001
  if (!schDrcFile) add('E001', '缺 exec/sch-drc.json，原理图 DRC 未获取', '运行 pcb-exec 的 sch.exportEvidence');
  else if (containsIncomplete(schDrcFile.result)) add('E001', 'SCH DRC 返回不完整结果', '重新执行完整 DRC；INCOMPLETE_RESULT 不得视为通过');
  else {
    const errs = drcErrors(schDrcFile.result);
    if (errs === null) add('E001', 'SCH DRC 结果格式无法解析', '保留客户端完整原始结果');
    else if (errs > 0) add('E001', `SCH DRC 还有 ${errs} 条错误`, '逐条修复原理图');
    else if (strictWarnings && drcWarnings(schDrcFile.result) > 0) add('E001', `SCH DRC 有 ${drcWarnings(schDrcFile.result)} 条 warning，且当前配置把 warning 当阻断`, '修复 warning 或显式调整 warning 策略');
  }

  if (opts.stage === 'S3') {
    const earlyErrors = findings.filter((f) => f.level === 'error');
    return { ok: !earlyErrors.length, findings, errors: earlyErrors, warns: findings.filter((f) => f.level === 'warn'), notes, evidenceDir: runDir, stage: 'S3' };
  }

  // E002
  if (!pcbDrcFile) add('E002', '缺 exec/pcb-drc.json，PCB DRC 未获取', '运行 pcb-exec 的 pcb.exportEvidence');
  else if (containsIncomplete(pcbDrcFile.result) || (pcbDrcFile.result && pcbDrcFile.result.complete === false) || (pcbDrcFile.result && pcbDrcFile.result.state === 'incomplete') || (pcbDrcFile.result && typeof pcbDrcFile.result.failedItems === 'number' && pcbDrcFile.result.failedItems > 0)) add('E002', 'PCB DRC 返回 INCOMPLETE_RESULT、state=incomplete 或 failedItems>0', '重新执行完整 DRC；不得把不完整结果当 0 违规');
  else {
    const errs = drcErrors(pcbDrcFile.result);
    if (errs === null) add('E002', 'PCB DRC 结果格式无法解析', '保留客户端完整原始结果');
    else if (errs > 0) add('E002', `PCB DRC 还有 ${errs} 条违规`, '按 DRC 明细逐条修复');
  }

  // E003
  // route-result 的 completed 必须带着真实飞线证据：飞线计算 active、翻页未被截断、
  // 权威计数来源明确且为 0。manual-required / unknown 一律不是完成。
  if (!routeFile) add('E003', '缺 exec/route-result.json，布线状态未获取', '运行 route.apply 或人工布线后重新导出证据');
  else if (routeFile.status === 'manual-required') add('E003', `布线策略仍为 manual-required，尚未完成布线（未布线飞线数 ${typeof routeFile.unroutedCount === 'number' ? routeFile.unroutedCount : '未获取'}）`, '先跑 placement.js propose 判断是否布局问题；完成人工/辅助布线后重新导出 route-result');
  else if (routeFile.status !== 'completed') add('E003', `布线终态为 ${routeFile.status || 'unknown'}${routeFile.reason ? `：${routeFile.reason}` : ''}`, '按 route-result 的 reason / 失败网络与日志修复后重跑；未获取不得当作 0');
  else if (typeof routeFile.unroutedCount !== 'number' || !Number.isFinite(routeFile.unroutedCount)) add('E003', 'route-result 缺少可解析的 unroutedCount，未布线数量未获取', '读回飞线（PCB_Document.getRatlines 完整分页 + total）后重新生成证据');
  else if (routeFile.unroutedCount > 0) add('E003', `仍有 ${routeFile.unroutedCount} 条未布线飞线`, '先跑 placement.js propose 判断是否布局问题，再修布线');
  else if (routeFile.ratlineCalculatingStatus !== 'active') add('E003', `飞线计算状态为 ${routeFile.ratlineCalculatingStatus === undefined ? '未记录' : (routeFile.ratlineCalculatingStatus === null ? '未获取' : routeFile.ratlineCalculatingStatus)}，0 飞线不可信`, '在客户端开启飞线计算（getCalculatingRatlineStatus 必须为 active）后重新导出 route-result');
  else if (routeFile.ratlineTruncated === true) add('E003', '飞线分页被截断（hasMore 仍为 true），计数不完整', '提高 ratlineMaxPages/ratlineLimit 后重新导出 route-result');
  else if (typeof routeFile.unroutedCountSource !== 'string' || !routeFile.unroutedCountSource) add('E003', 'route-result 标记 completed 但没有 unroutedCount 来源（total 或完整翻页的 items）', '重新运行 route.apply，保留 getRatlines 的 total 与分页信息');

  // E004
  if (!netlistDiff) add('E004', '缺 exec/netlist-diff.json，网表差异未获取', '运行 pcb-exec readback 生成网表对比');
  else {
    const diff = Array.isArray(netlistDiff.diff) ? netlistDiff.diff : netlistDiff.diff;
    if (!Array.isArray(diff)) add('E004', 'netlist-diff 格式非法', '保留客户端返回的差异数组');
    else if (diff.length) add('E004', `原理图/PCB 网表存在 ${diff.length} 条差异`, '重新导入原理图变更或修正 PCB 网络');
  }

  const copper = copperFile || null;
  // E005
  if (!copper) add('E005', '缺 exec/copper.json，真实铜拓扑未获取', '运行 pcb.dump / pcb.exportEvidence');
  else findings.push(...topologyFindings(copper, opts.toleranceMil || 10));

  // E006：当前仅覆盖 via 环距，不覆盖 through-hole pad annular。
  if (designRulesStatus.exists && designRulesStatus.error) {
    add('E006', `exec/design-rules.json 损坏：${designRulesStatus.error}`, '重新运行 pcb-exec 导出设计规则；损坏证据不得按通过处理', ['exec/design-rules.json']);
  } else {
    const ringCoverage = pcbDrcRingCoverage(pcbDrcFile);
    const threshold = resolveViaAnnularMin(opts, designRules, lock, constraints);
    const hasVias = !!(copper && Array.isArray(copper.vias));
    const viaCount = hasVias ? copper.vias.length : null;

    if (ringCoverage.covered && !ringCoverage.clean) {
      add('E006', ringCoverage.reason, '按 PCB DRC 环距违规明细修复；即使 copper.vias 为空或缺少几何字段，也不得忽略 DRC 已抓到的环距问题', ['exec/pcb-drc.json']);
    } else if (!copper) {
      add('E006', '缺 exec/copper.json，无法确认是否存在过孔；不得把证据缺失误判为无过孔', '运行 pcb.dump / pcb.exportEvidence 导出真实铜对象', ['exec/copper.json']);
    } else if (!hasVias) {
      add('E006', 'exec/copper.json 缺少 copper.vias 数组，无法确认是否存在过孔', '重新完整读回铜对象；不得把字段缺失误判为无过孔', ['exec/copper.json']);
    } else if (viaCount === 0) {
      notes.push({
        code: 'E006',
        status: 'not-applicable',
        source: threshold ? threshold.source : 'none',
        thresholdMil: threshold ? threshold.value : null,
        msg: '当前 E006 仅检查 via 环距；真实铜证据中 copper.vias 长度为 0，因此本项不适用。该判定不覆盖 through-hole pad annular。',
        evidence: ['exec/copper.json'],
      });
    } else if (threshold) {
      notes.push({
        code: 'E006',
        status: 'geometric-check',
        source: threshold.source,
        thresholdMil: threshold.value,
        viaCount,
        evidence: ['exec/copper.json', 'exec/design-rules.json'],
      });
      for (const v of copper.vias) {
        const ring = (Number(v.diameter) - Number(v.holeDiameter)) / 2;
        if (!Number.isFinite(ring)) { add('E006', `过孔 ${v.id || ''} 缺外径/孔径`, '读回完整过孔几何', ['exec/copper.json']); break; }
        if (ring + 1e-9 < threshold.value) {
          add('E006', `过孔 ${v.id || ''} 环距 ${ring}mil 小于 ${threshold.source} 阈值 ${threshold.value}mil`, '加大过孔外径或减小孔径', ['exec/copper.json']);
        }
      }
    } else if (ringCoverage.covered && ringCoverage.clean) {
      notes.push({
        code: 'E006',
        status: 'passed-by-pcb-drc',
        source: 'pcbDrc',
        msg: '独立 viaAnnularMinMil 未获取，但完整 PCB DRC 已覆盖环距规则且无相关违规；本项按 PCB DRC 证据通过。',
        viaCount,
        ringGroups: (ringCoverage.ringGroups || []).map((g) => ({ name: g.name, count: g.count })),
        evidence: ['exec/pcb-drc.json'],
      });
    } else {
      const designReason = designRules && designRules.viaAnnularMin && designRules.viaAnnularMin.reason
        ? designRules.viaAnnularMin.reason
        : '缺显式 viaAnnularMinMil（design-rules/constraints/lock 均未提供 user/frozen/client 阈值）';
      add('E006', `过孔环距规则未获取：${designReason}；PCB DRC 覆盖证明不可用：${ringCoverage.reason}`, '提供 user/frozen 的显式 viaAnnularMinMil，或导出包含 groups 且覆盖环距规则的完整 PCB DRC 结果；不得用默认过孔尺寸推算，也不得猜制造厂阈值', ['exec/design-rules.json', 'exec/pcb-drc.json']);
    }
  }

  // E007
  if (!pourFile && !copper) add('E007', '缺覆铜读回证据', '运行 pcb.rebuildPour / pcb.exportEvidence');
  else {
    const borders = (pourFile && pourFile.borders) || (copper && copper.pours) || [];
    const poured = (pourFile && pourFile.poured) || (copper && copper.poured) || [];
    if (borders.length) {
      for (const b of borders) {
        const hit = poured.find((p) => String(p.pourPrimitiveId || '') === String(b.id || '') && (p.fillCount || 0) > 0);
        if (!hit) add('E007', `覆铜边框 ${b.id || b.name || ''} 没有真实填充`, '重建覆铜并读回 PCB_PrimitivePoured');
      }
    }
  }

  // E008
  if (copper) {
    const c = copper.counts || {};
    const pairs = [['lines', copper.lines], ['vias', copper.vias], ['pads', copper.pads], ['components', copper.components], ['pours', copper.pours], ['poured', copper.poured]];
    for (const [name, arr] of pairs) {
      if (typeof c[name] === 'number' && Array.isArray(arr) && c[name] !== arr.length) add('E008', `${name} 数量 ${c[name]} 与读回数组长度 ${arr.length} 不一致`, '重新完整读回，禁止截断');
    }
    if (copper.truncated === true) add('E008', '铜对象读回被标记为 truncated', '分页完整读取后重新生成证据');
  }

  // E009
  const loops = (design && (design.power_loops || design.powerLoops || (design.power && design.power.loops))) || null;
  if (!loops) {
    findings.push({ code: 'E009', level: 'warn', msg: '设计文件未声明关键电源回路，按 not-applicable 处理', fix: '若存在关键电源需求，应在 design.json 中结构化 power_loops', evidence: ['design.json'], status: 'not-applicable' });
  } else if (!Array.isArray(loops) || !loops.length) {
    add('E009', 'power_loops 非法或为空', '按 {name,nets,returnPath} 结构化关键电源回路');
  } else if (!copper) {
    add('E009', '缺铜拓扑证据，无法验证关键电源回路', '先运行 pcb.exportEvidence');
  } else {
    const asArr = (v) => (Array.isArray(v) ? v : []);
    const netSet = new Set([...asArr(copper.pads), ...asArr(copper.lines), ...asArr(copper.vias)].map((o) => String(o.net || '')));
    for (const loop of loops) {
      const nets = loop.nets || [];
      if (!nets.length) { add('E009', `电源回路 ${loop.name || '未命名'} 未声明 nets`, '补齐回路网络'); continue; }
      const missing = nets.filter((n) => !netSet.has(String(n)));
      if (missing.length) add('E009', `电源回路 ${loop.name || '未命名'} 的网络在真实铜中缺失：${missing.join(',')}`, '检查布线/铺铜/网表导入');
      if (!loop.returnPath) add('E009', `电源回路 ${loop.name || '未命名'} 未声明回流路径`, '补齐输入/输出/回流路径证据');
    }
  }

  // E010：through-hole pad annular（通孔焊盘环距）。保守 fail-closed，不覆盖 via 环距（E006）。
  {
    const padThreshold = resolvePadAnnularMin(constraints);
    const padList = copper && Array.isArray(copper.pads) ? copper.pads : null;
    const padEvidence = ['exec/copper.json'];

    if (!copper || !padList) {
      // a. 证据缺失：不得假设"没有通孔焊盘"
      add('E010', !copper
        ? '缺 exec/copper.json，无法确认是否存在通孔焊盘'
        : 'exec/copper.json 的 pads 不是数组，无法确认是否存在通孔焊盘',
      '运行 pcb.dump / pcb.exportEvidence 导出真实铜对象；不得把证据缺失误判为无通孔焊盘', padEvidence);
    } else {
      const unknownMount = padList.filter((p) => p && p.mount === 'unknown');
      const missingMount = padList.filter((p) => p && p.mount === undefined);
      if (unknownMount.length || missingMount.length) {
        // b. mount 未知：旧证据或 getter 失败，绝不默认当 SMD 跳过
        const sample = [...unknownMount, ...missingMount].slice(0, 5).map((p) => `${p.designator || ''}.${p.number || ''}(${p.id || ''})`).join(', ');
        add('E010', `${unknownMount.length + missingMount.length} 个焊盘的 mount 为 unknown/缺失（${sample}），无法区分 SMD 与 through-hole`,
          '重新运行 pcb.dump / pcb.exportEvidence 导出带 getState_Hole 的焊盘几何；旧证据不得默认当 SMD 跳过', padEvidence);
      } else {
        const thPads = padList.filter((p) => p && p.mount === 'through-hole');
        const plated = thPads.filter((p) => p.metallization === true);
        const nonPlated = thPads.filter((p) => p.metallization === false);
        const metalUnknown = thPads.filter((p) => p.metallization !== true && p.metallization !== false);

        // d. metallization 未获取 → 阻断（getter 失败不得当作非金属化而跳过）
        if (metalUnknown.length) {
          add('E010', `${metalUnknown.length} 个通孔焊盘的 metallization 未获取（${metalUnknown.slice(0, 5).map((p) => `${p.designator || ''}.${p.number || ''}`).join(', ')}），无法判断是否金属化孔壁`,
            '重新导出 copper 证据，确保 getState_Metallization 有值；未获取不得当作非金属化跳过', padEvidence);
        }
        // d. 非金属化孔：逐个记 not-applicable note，不阻断（无真实样本）
        for (const p of nonPlated) {
          notes.push({
            code: 'E010', status: 'not-applicable', scope: 'non-plated-hole',
            pad: p.id || null, designator: p.designator || null, net: p.net || null, padType: p.padType === undefined ? null : p.padType,
            msg: '非金属化孔（metallization=false）不参与环距判定；本分支无真实样本，仅按 not-applicable 记录，不阻断。',
            evidence: padEvidence,
          });
        }

        if (!plated.length && !metalUnknown.length) {
          // c. 没有"金属化 + 通孔"的焊盘 → not-applicable（不是 error）
          notes.push({
            code: 'E010', status: 'not-applicable',
            throughHolePads: thPads.length, nonPlatedPads: nonPlated.length,
            thresholdMil: padThreshold ? padThreshold.value : null,
            source: padThreshold ? padThreshold.source : 'none',
            msg: thPads.length
              ? `真实铜证据中有 ${thPads.length} 个通孔焊盘，但没有 metallization=true 的，E010 不适用。本判定不覆盖 via 环距（由 E006 负责）。`
              : '真实铜证据中没有 mount=through-hole 且 metallization=true 的焊盘，E010 不适用。本判定不覆盖 via 环距（由 E006 负责）。',
            evidence: padEvidence,
          });
        } else if (plated.length && padThreshold) {
          // e. 有显式阈值 → 逐个金属化通孔焊盘做几何判定
          notes.push({
            code: 'E010', status: 'geometric-check',
            source: padThreshold.source, thresholdMil: padThreshold.value,
            evidence: padThreshold.evidence, confirmedBy: padThreshold.confirmed_by,
            platedThroughHolePads: plated.length, nonPlatedPads: nonPlated.length,
            msg: '环距 = (min(shapeWidth, shapeHeight) − holeMaxDim) / 2，保守下界；holeMaxDim：ROUND/RECT 取直径或边长，SLOT/ROUND_RECT 取 max(宽, 长)。',
          });
          for (const p of plated) {
            const label = `${p.designator || ''}.${p.number || ''}(${p.id || ''})`.replace(/^\./, '');
            const geo = padAnnularRing(p);
            if (!geo.ok) {
              add('E010', `通孔焊盘 ${label} 环距无法判定：${geo.reason}`,
                '补齐真实焊盘几何（shapeSupported/holeType/holeDiameter/holeOffset）后重新导出；不得估算，也不得跳过', padEvidence);
              continue;
            }
            if (geo.ring + 1e-9 < padThreshold.value) {
              add('E010', `通孔焊盘 ${label} 环距 ${geo.ring.toFixed(3)}mil 小于 ${padThreshold.source} 阈值 ${padThreshold.value}mil（min边 ${geo.minSide}mil − 孔 ${geo.holeMaxDim}mil，除以 2）`,
                '加大焊盘外形或减小孔径；阈值来源见 constraints.electrical.padAnnularMin', padEvidence,
              {
                pad: p.id || null, designator: p.designator || null, net: p.net || null,
                padType: p.padType === undefined ? null : p.padType,
                ringMil: Number(geo.ring.toFixed(4)), thresholdMil: padThreshold.value,
                thresholdSource: padThreshold.source, holeType: p.holeType || null,
              });
            } else if (p.padType === 1 || p.padType === 2) {
              // padType=1 测试点 / 2 标识点：无真实样本，不豁免，只记录
              notes.push({
                code: 'E010', status: 'pad-type-recorded', pad: p.id || null, designator: p.designator || null,
                padType: p.padType, ringMil: Number(geo.ring.toFixed(4)), thresholdMil: padThreshold.value,
                msg: `padType=${p.padType}（${p.padType === 1 ? '测试点' : '标识点'}）照常判定，未豁免；豁免只能由用户改规则，代码不默认放行。`,
                evidence: padEvidence,
              });
            }
          }
        } else if (plated.length) {
          // f. 无显式阈值：DRC 明确报了环距违规 → 阻断；否则沿用 P3.2 结论 fail-closed
          const drc = padAnnularDrcViolations(pcbDrcFile);
          if (drc.violations.length) {
            add('E010', `PCB DRC 明确报出 ${drc.violations.length} 条 pad annular / ring 类违规，而缺显式 pad_annular_min_mil 阈值`,
              '按 DRC 明细修复，并在 req.json 的 electrical_rules 提供 pad_annular_min_mil 三件套（source/evidence + 人确认）', ['exec/pcb-drc.json', ...padEvidence]);
          } else {
            add('E010', `有 ${plated.length} 个金属化通孔焊盘，但缺显式 pad_annular_min_mil 阈值（PCB DRC 覆盖证明${drc.parseable ? '也未提供环距违规' : `不可用：${drc.reason}`}）`,
              '在 req.json 的 electrical_rules 填 pad_annular_min_mil + pad_annular_source(user|frozen) + pad_annular_evidence + confirmed_by，重跑 constraints derive；默认 JLCPCB 两层板配置的 DRC groups 无环距组（P3.2 实测），不得用 DRC 通过冒充环距合格', padEvidence);
          }
        }
      }
    }
  }

  const errors = findings.filter((f) => f.level === 'error');
  return { ok: !errors.length, findings, errors, warns: findings.filter((f) => f.level === 'warn'), notes, evidenceDir: runDir };
}

function main() {
  const cmd = process.argv[2];
  if (cmd === 'rules') {
    for (const [c, r] of Object.entries(RULES)) console.log(`${c}  ${r.level.padEnd(6)} ${r.text}`);
    return 0;
  }
  if (cmd === 'explain') {
    const code = process.argv[3];
    if (!RULES[code]) { console.error(`未知检查项 ${code}`); return 2; }
    console.log(`${code} — ${RULES[code].text}\n\n${EXPLAIN[code]}`);
    return 0;
  }
  if (cmd === 'check') {
    const opts = {
      project: arg('project'),
      evidence: arg('evidence'),
      design: arg('design'),
      lock: arg('lock'),
      constraints: arg('constraints'),
      stage: arg('stage'),
      toleranceMil: arg('tolerance') ? Number(arg('tolerance')) : 10,
      warningPolicy: arg('warning-policy') || (has('strict-warnings') ? 'error' : 'warn'),
      viaAnnularMinMil: arg('via-annular-min-mil') === null ? null : Number(arg('via-annular-min-mil')),
      viaAnnularSource: arg('via-annular-source') || 'user',
    };
    const res = check(opts);
    if (has('json')) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(`电气门禁：${res.errors ? res.errors.length : 0} 阻断 / ${res.warns ? res.warns.length : 0} 警告`);
      for (const f of res.findings) console.log(`${f.level === 'error' ? '✗' : '!'} ${f.code} ${f.msg}`);
    }
    return res.ok ? 0 : 1;
  }
  console.error('用法：node electrical.js check --project <工程> [--evidence <runDir>] [--design design.json] [--lock selection.lock.json] [--constraints constraints.json] [--via-annular-min-mil <mil> --via-annular-source user|frozen] [--stage S3] [--warning-policy error] [--json]');
  return 2;
}

module.exports = { RULES, EXPLAIN, RING_RULE_RE, check, pcbDrcRingCoverage, resolveEvidence, resolveViaAnnularMin, topologyFindings };
if (require.main === module) process.exit(main());
