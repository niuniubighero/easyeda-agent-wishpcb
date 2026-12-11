'use strict';
/**
 * propose.js — 把布线失败翻译成**布局修改提案**。
 *
 * 这是整个系统缺的那一环：12-10 那块板七轮全量重布、布局零次调整，
 * 剩余 7 个网络全是 0.4mm 连接器引脚唯一出口被堵 —— 换个朝向就通，
 * 但没有任何机制会提出这件事。
 *
 * 提案来源有两条，互相独立：
 *   1. 本层自己的几何预测（escapeStats）—— 主来源，不信布线器自报；
 *   2. route.py / drc_full.py 的失败日志 —— 只当证据。
 *
 * 每个提案都必须过 L0：被冻结的器件（屏接口/气体传感器/按键/Type-C…）
 * 一律不许动，动了就标 l0_safe=false 并给出原因，由上层丢弃。
 */

const G = require('./geom');
const M = require('./model');
const C = require('./constraints');
const S = require('./score');

const FAIL_PATTERNS = [
  { kind: 'escape-blocked', re: /ESCAPE-BLOCKED\s+net=(\S+)\s+pad=(\S+)\s+at\s+\(([-\d.]+),\s*([-\d.]+)\)\s+L(\S+)/ },
  { kind: 'escape-quant', re: /ESCAPE-QUANT\s+net=(\S+)\s+pad=(\S+)\s+at\s+\(([-\d.]+),\s*([-\d.]+)\)\s+L(\S+)/ },
  { kind: 'stub-dirty', re: /STUB-DIRTY\s+net=(\S+)\s+pad=(\S+)\s+at\s+\(([-\d.]+),\s*([-\d.]+)\)\s+L(\S+)/ },
  { kind: 'no-via-site', re: /^(\S+)\s+pad\s+(\S+):\s+no via site within reach/ },
  { kind: 'split', re: /SPLIT\s+net=(\S+)\s+(\d+)\s+of\s+(\d+)\s+pads escaped/ },
  { kind: 'via-crowd', re: /VIA-CROWD\s+net=(\S+)\s+at\s+\(([-\d.]+),\s*([-\d.]+)\)/ },
  { kind: 'blocked', re: /^(\S+)\s+(\S+)->(\S+)\s+start_blocked=(\S+)\s+goal_blocked=(\S+)\s+why=(\S+)/ },
];

/** route.py 的坐标是 mil；本层内部 mm。 */
function parseFails(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    for (const p of FAIL_PATTERNS) {
      const m = line.match(p.re);
      if (!m) continue;
      const rec = { kind: p.kind, raw: line };
      if (p.kind === 'escape-blocked' || p.kind === 'escape-quant' || p.kind === 'stub-dirty') {
        rec.net = m[1]; rec.pad = m[2];
        rec.x = Number(m[3]) * G.MM_PER_MIL; rec.y = Number(m[4]) * G.MM_PER_MIL;
        rec.layer = m[5];
      } else if (p.kind === 'no-via-site') {
        rec.net = m[1]; rec.pad = m[2];
      } else if (p.kind === 'split') {
        rec.net = m[1]; rec.escaped = Number(m[2]); rec.total = Number(m[3]);
      } else if (p.kind === 'via-crowd') {
        rec.net = m[1];
        rec.x = Number(m[2]) * G.MM_PER_MIL; rec.y = Number(m[3]) * G.MM_PER_MIL;
      } else if (p.kind === 'blocked') {
        rec.net = m[1]; rec.from = m[2]; rec.to = m[3];
        rec.startBlocked = m[4] === 'True'; rec.goalBlocked = m[5] === 'True'; rec.why = m[6];
      }
      out.push(rec);
      break;
    }
  }
  return out;
}

/** drc_full.py 的文本输出。 */
function parseDrc(text) {
  const t = String(text || '');
  const open = [];
  const openSec = t.split(/===\s*OPEN NETS\s*:\s*(\d+)\s*===/);
  if (openSec.length >= 3) {
    for (const line of openSec[2].split(/\r?\n/)) {
      const m = line.trim().match(/^(\S+)\s+(\d+)\s+pads,\s+(\d+)\s+(.*)$/);
      if (m) open.push({ net: m[1], pads: Number(m[2]), groups: Number(m[3]), why: m[4] });
    }
  }
  const plane = [];
  for (const m of t.matchAll(/the pour is cut into (\d+) separate power nets/g)) {
    plane.push({ islands: Number(m[1]) });
  }
  const verdict = (t.match(/VERDICT:\s*(PASS|FAIL)/) || [])[1] || null;
  return { openNets: open, planeSplits: plane, verdict };
}

/** 把带坐标的失败记录对回焊盘 → 器件。 */
function mapToRefs(model, records, tolMm = 0.4) {
  const mapped = [];
  const unmapped = [];
  for (const r of records) {
    if (r.x === undefined) { unmapped.push(r); continue; }
    let best = null;
    let bestD = Infinity;
    for (const p of model.pads) {
      if (r.net && p.net && p.net !== r.net) continue;
      const d = Math.hypot(p.x - r.x, p.y - r.y);
      if (d < bestD) { bestD = d; best = p; }
    }
    if (best && bestD <= tolMm) mapped.push({ ...r, ref: best.ref, padId: best.id, dev: Number(bestD.toFixed(3)) });
    else unmapped.push(r);
  }
  return { mapped, unmapped };
}

function actionCost(d) {
  return Math.abs(d.dx || 0) + Math.abs(d.dy || 0);
}

/**
 * 生成提案。
 * @param {object} model 基准模型（mm）
 * @param {object} c     constraints
 * @param {object} opts  { failsText, drcText, stepMm, maxPerRef }
 */
function propose(model, c, opts = {}) {
  const step = Number(opts.stepMm || 0.5);
  const frozen = C.frozenRefs(c);
  const base = S.scoreCandidate(model, [], c);
  const baseBlocked = base.l2.escape.blocked;
  const byRef = new Map();
  for (const b of baseBlocked) {
    if (!byRef.has(b.ref)) byRef.set(b.ref, { blocked: [], nets: new Set(), blockers: new Set() });
    const g = byRef.get(b.ref);
    g.blocked.push(b);
    g.nets.add(b.net);
    for (const x of b.blockers) g.blockers.add(x);
  }

  const records = parseFails(opts.failsText);
  const drc = parseDrc(opts.drcText);
  const { mapped, unmapped } = mapToRefs(model, records);
  const evidenceByRef = new Map();
  for (const r of mapped) {
    if (!evidenceByRef.has(r.ref)) evidenceByRef.set(r.ref, []);
    evidenceByRef.get(r.ref).push(r.raw);
  }
  // 布线器报了、但本层几何预测没判 blocked 的器件也要看 —— 可能是布线器参数问题
  for (const ref of evidenceByRef.keys()) {
    if (!byRef.has(ref)) byRef.set(ref, { blocked: [], nets: new Set(), blockers: new Set() });
  }

  const proposals = [];
  const findings = [];

  for (const [ref, g] of byRef) {
    const comp = model.comps.find((x) => x.ref === ref);
    if (!comp) continue;
    const evidence = evidenceByRef.get(ref) || [];
    if (!g.blocked.length && !evidence.length) continue;

    if (frozen.has(ref)) {
      // 冻结器件不许挪/转，但留铜环不动器件本体，是 L0 安全的唯一布局动作。
      // 12-10 空气质检仪：0.4mm 的 J2/U1 出口被堵，7 轮重布死磕布线器参数，
      // 根因是引脚间留铜不足（5.2mil < 9.2mil）—— 系统必须自己给出 keepout_ring。
      const pitch = S.compPitch(comp);
      const fine = pitch !== null && pitch <= 0.65;
      if (fine && (g.blocked.length || evidence.length)) {
        const box = M.compBox(comp);
        const r = Number(Math.max(1.0, 2.5 * pitch).toFixed(2));
        const why = g.blocked.length
          ? `几何预测有 ${g.blocked.length} 个引脚出口被堵`
          : `布线器实测 ${evidence.length} 条失败记录对回该器件焊盘（当前几何预测未判堵，但实际布不通）`;
        proposals.push({
          id: `P-${ref}-keepout-ring`,
          kind: 'keepout_ring',
          placement: true,
          ref,
          l0_safe: true,
          frozen: true,
          params: { radius_mm: r, around: box },
          cost: 0,
          rationale: `${ref} 被 L0 冻结不许挪动，且是 ${pitch.toFixed(2)}mm 细间距器件、${why} —— 唯一 L0 安全的布局动作是在它周围加 ${r}mm 留铜环（写进 constraints 的 L2 escape_margin 或 L0 keepout，exclude_refs 豁免自身），把邻居推远`,
          evidence,
        });
        continue;
      }
      proposals.push({
        id: `P-${ref}-frozen`,
        kind: 'rejected',
        placement: false,
        ref,
        l0_safe: false,
        reason: `${ref} 被 L0 冻结（屏接口/传感器/按键/对外接口等），不允许移动或旋转`,
        evidence,
      });
      continue;
    }

    const actions = [];
    if (comp.side === M.TOP) {
      for (const drot of [90, 180, 270]) actions.push({ ref, dx: 0, dy: 0, drot, kind: 'rotate' });
    }
    for (const [dx, dy] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
      actions.push({ ref, dx, dy, drot: 0, kind: 'nudge' });
    }

    let best = null;
    for (const a of actions) {
      const sc = S.scoreCandidate(model, [a], c);
      if (sc.l0.violations > 0) continue;
      if (sc.l1.penalties > base.l1.penalties) continue;
      const gain = base.l2.escape.blockedCount - sc.l2.escape.blockedCount;
      const freeGain = sc.l2.escape.meanFree - base.l2.escape.meanFree;
      if (gain <= 0 && freeGain <= 1e-9) continue;
      const cost = actionCost(a) + 5 * Math.max(0, sc.l1.penalties - base.l1.penalties);
      const cand = { a, sc, gain, freeGain, cost };
      if (!best
        || cand.gain > best.gain
        || (cand.gain === best.gain && cand.freeGain > best.freeGain)
        || (cand.gain === best.gain && cand.freeGain === best.freeGain && cand.cost < best.cost)) {
        best = cand;
      }
    }

    if (best) {
      proposals.push({
        id: `P-${ref}-${best.a.kind}`,
        kind: best.a.kind,
        placement: true,
        ref,
        l0_safe: true,
        params: { dx: best.a.dx, dy: best.a.dy, drot: best.a.drot },
        deltas: [best.a],
        cost: Number(best.cost.toFixed(3)),
        predicted: {
          blockedBefore: base.l2.escape.blockedCount,
          blockedAfter: best.sc.l2.escape.blockedCount,
          meanFreeBefore: base.l2.escape.meanFree,
          meanFreeAfter: best.sc.l2.escape.meanFree,
          l1Before: base.l1.penalties,
          l1After: best.sc.l1.penalties,
        },
        rationale: g.blocked.some((b) => b.ownBlocked)
          ? `${ref} 有 ${g.blocked.length} 个引脚被自己器件的相邻焊盘堵死，改朝向让出口转向空旷侧`
          : `${ref} 有 ${g.blocked.length} 个引脚被邻近器件（${[...g.blockers].filter((x) => !x.startsWith('<')).join('、') || '板边/禁布区'}）堵死，挪开让出通道`,
        evidence,
      });
      continue;
    }

    // 挪不动也转不动：给细间距器件加留铜环
    const pitch = S.compPitch(comp);
    const fine = pitch !== null && pitch <= 0.65;
    if (fine) {
      const box = M.compBox(comp);
      const r = Number(Math.max(1.0, 2.5 * pitch).toFixed(2));
      proposals.push({
        id: `P-${ref}-keepout-ring`,
        kind: 'keepout_ring',
        placement: true,
        ref,
        l0_safe: true,
        params: { radius_mm: r, around: box },
        cost: 0,
        rationale: `${ref} 是 ${pitch.toFixed(2)}mm 细间距器件，引脚出口被堵且移动/旋转都无法改善 —— 在它周围加 ${r}mm 留铜环（写进 constraints 的 L2 escape_margin 或 L0 keepout）`,
        evidence,
      });
    } else {
      findings.push({
        code: 'P001',
        level: 'warn',
        msg: `${ref} 有失败记录，但没有任何布局动作能改善（挪动/旋转后 blocked 数与平均出口数都不变）`,
        ref,
        evidence,
      });
    }
  }

  // 非布局归因：明确说清"这不是布局问题"，避免系统为了改布局而改布局
  const viaCrowd = records.filter((r) => r.kind === 'via-crowd');
  if (viaCrowd.length) {
    findings.push({
      code: 'P002',
      level: 'info',
      msg: `${viaCrowd.length} 条 VIA-CROWD：同网络过孔间距不足，属于布线器参数（VIA_MIN_PITCH），不是布局问题`,
    });
  }
  if (drc.planeSplits.length) {
    findings.push({
      code: 'P003',
      level: 'warn',
      msg: `平面被切出孤岛（${drc.planeSplits.map((p) => p.islands).join('/')} 个）：先看层分配与平面过孔保留区，仍不行再谈布局`,
      fix: '把跨平面的信号网络降级到外层；不要靠挪器件解决平面割裂',
    });
  }
  if (drc.openNets.length) {
    findings.push({
      code: 'P004',
      level: 'info',
      msg: `drc_full 报 ${drc.openNets.length} 个开路网络：${drc.openNets.slice(0, 6).map((o) => o.net).join('、')}`,
    });
  }
  if (unmapped.length) {
    findings.push({
      code: 'P005',
      level: 'warn',
      msg: `${unmapped.length} 条失败记录无法对回焊盘（坐标超出 ${0.4}mm 容差或无坐标），这些不能作为布局依据`,
      items: unmapped.slice(0, 10).map((r) => r.raw),
    });
  }

  const placementProposals = proposals.filter((p) => p.placement && p.l0_safe);
  if (!placementProposals.length) {
    findings.push({
      code: 'P000',
      level: 'warn',
      msg: '没有任何可执行的布局提案 —— 失败归因不在布局（或相关器件全被 L0 冻结）。不要为了改布局而改布局',
    });
  }

  placementProposals.sort((a, b) => (a.cost - b.cost) || (b.evidence.length - a.evidence.length));

  return {
    schema: 'pcb-placement/proposals/1',
    base: {
      blockedPads: base.l2.escape.blockedCount,
      meanFree: base.l2.escape.meanFree,
      l0: base.l0.violations,
      l1: base.l1.penalties,
    },
    router: { records: records.length, mapped: mapped.length, unmapped: unmapped.length, drc },
    proposals,
    findings,
  };
}

module.exports = { parseFails, parseDrc, mapToRefs, propose, FAIL_PATTERNS };
