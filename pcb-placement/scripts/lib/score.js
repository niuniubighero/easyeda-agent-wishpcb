'use strict';
/**
 * score.js — 候选布局评分。
 *
 * 字典序（不许改成加权求和）：
 *   1. L0 违规数（>0 直接淘汰）
 *   2. L1 罚分数（功能电气优先于好布线）
 *   3. blocked_pads（引脚一个出口都没有的焊盘数）—— 直接预测 ESCAPE-BLOCKED
 *   4. -mean_free（平均可用出口方向数，越多越好）
 *   5. hpwl（总半周线长，越短越好）
 *   6. density_max（最挤的分桶）
 *   7. long_nets（长网络数，切平面风险）
 *   8. -l3_composite（美观，最后才看）
 *
 * L2 全部是**秒级代理指标**，用来在跑真布线之前筛掉明显不行的候选。
 * 真布线验证由外部 route.py + drc_full.py 完成，本层只负责排序与淘汰。
 */

const G = require('./geom');
const M = require('./model');
const C = require('./constraints');

const DIRS = [];
for (let k = 0; k < 8; k += 1) {
  const a = (k * Math.PI) / 4;
  DIRS.push([Math.cos(a), Math.sin(a)]);
}

function keepoutsFor(c, side) {
  return ((c.levels && c.levels.L0) || [])
    .filter((r) => r && r.kind === 'keepout' && (!r.side || r.side === 'both' || r.side === side))
    .map((r) => ({ shape: G.normShape(r.geometry), exempt: new Set(Array.isArray(r.exclude_refs) ? r.exclude_refs : []) }))
    .filter((k) => k.shape);
}

/** 组件内最小焊盘间距（mm）。用来识别细间距器件。 */
function compPitch(comp) {
  let best = Infinity;
  const ps = comp.pads;
  for (let i = 0; i < ps.length; i += 1) {
    for (let j = i + 1; j < ps.length; j += 1) {
      const d = Math.hypot(ps[i].x - ps[j].x, ps[i].y - ps[j].y);
      if (d > 1e-6 && d < best) best = d;
    }
  }
  return Number.isFinite(best) ? best : null;
}

/**
 * 引脚出口探测：每个带网络的焊盘沿 8 个方向各走 probe 距离，
 * 撞到别的焊盘（按 clear 外扩）、出板、进禁布区就算被堵。
 * 8 个方向全堵 → blocked（对应布线器的 ESCAPE-BLOCKED）。
 */
function escapeStats(model, c) {
  const cfg = C.l2(c);
  const outline = G.normShape(c.board && c.board.outline);
  const edgeClear = Number((c.board && c.board.edge_clear_mm) || 0.3);
  const step = 0.1;
  const steps = Math.max(1, Math.round(cfg.probe / step));

  const boxes = { top: [], bottom: [] };
  for (const p of model.pads) {
    for (const s of p.sides) boxes[s].push({ pad: p, box: M.padBox(p) });
  }
  const kos = { top: keepoutsFor(c, 'top'), bottom: keepoutsFor(c, 'bottom') };
  const pitchByRef = new Map(model.comps.map((comp) => [comp.ref, compPitch(comp)]));

  const blocked = [];
  let freeSum = 0;
  let counted = 0;
  let minFree = 8;

  for (const p of model.pads) {
    if (!p.net) continue; // NC 焊盘不需要出口，但仍然当障碍
    const pitch = pitchByRef.get(p.ref);
    const extra = pitch ? C.escapeMargin(c, pitch) : null;
    const clear = extra ? Math.max(cfg.clear, extra) : cfg.clear;
    const reach = Math.max(p.w, p.h) / 2;
    const blockers = new Set();
    let free = 0;

    for (const [dx, dy] of DIRS) {
      let ok = true;
      for (let i = 1; i <= steps && ok; i += 1) {
        const x = p.x + dx * (reach + i * step);
        const y = p.y + dy * (reach + i * step);
        if (outline && G.distToShapeEdge(x, y, outline) > -edgeClear) { ok = false; blockers.add('<板边>'); break; }
        for (const s of p.sides) {
          if (!ok) break;
          for (const o of boxes[s]) {
            if (o.pad === p) continue;
            if (G.pointInRect(x, y, o.box, clear)) { ok = false; blockers.add(o.pad.ref); break; }
          }
          if (!ok) break;
          for (const ko of kos[s]) {
            if (ko.exempt.has(p.ref)) continue; // 豁免器件的焊盘出口不被自己的禁布区堵
            if (G.pointInShape(x, y, ko.shape, clear)) { ok = false; blockers.add('<禁布区>'); break; }
          }
        }
      }
      if (ok) free += 1;
    }

    counted += 1;
    freeSum += free;
    if (free < minFree) minFree = free;
    if (free === 0) {
      const list = [...blockers];
      blocked.push({
        ref: p.ref,
        pad: p.number,
        net: p.net,
        x: Number(p.x.toFixed(3)),
        y: Number(p.y.toFixed(3)),
        blockers: list,
        // 只被自己器件的焊盘堵死 → 挪位置没用，得改朝向或给它留铜
        ownBlocked: list.length > 0 && list.every((r) => r === p.ref),
      });
    }
  }

  return {
    pads: counted,
    blockedCount: blocked.length,
    blocked,
    meanFree: counted ? Number((freeSum / counted).toFixed(3)) : 0,
    minFree: counted ? minFree : 0,
  };
}

/** 网络半周线长（HPWL）。空网络跳过。 */
function hpwl(model, c) {
  const cfg = C.l2(c);
  const byNet = new Map();
  for (const p of model.pads) {
    if (!p.net) continue;
    if (!byNet.has(p.net)) byNet.set(p.net, []);
    byNet.get(p.net).push(p);
  }
  let total = 0;
  const long = [];
  for (const [net, ps] of byNet) {
    const b = G.aabb(ps.map((p) => [p.x, p.y]));
    const len = (b.x2 - b.x1) + (b.y2 - b.y1);
    total += len;
    if (len > cfg.longNet) long.push({ net, hpwl: Number(len.toFixed(2)) });
  }
  return { nets: byNet.size, total: Number(total.toFixed(2)), longNets: long, longCount: long.length };
}

/** 焊盘密度：按 cell 分桶统计每面焊盘数。 */
function density(model, c) {
  const cell = C.l2(c).densityCell;
  const buckets = new Map();
  for (const p of model.pads) {
    for (const s of p.sides) {
      const key = `${s}:${Math.floor(p.x / cell)}:${Math.floor(p.y / cell)}`;
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
  }
  const counts = [...buckets.values()].sort((a, b) => a - b);
  const max = counts.length ? counts[counts.length - 1] : 0;
  const p95 = counts.length ? counts[Math.floor((counts.length - 1) * 0.95)] : 0;
  return { cell, buckets: buckets.size, max, p95 };
}

/** 美观：栅格偏差、成行成列、朝向一致、疏密均匀。 */
function aesthetics(model, c) {
  const cfg = C.l3(c);
  const comps = model.comps;

  const gridDev = comps.length
    ? comps.reduce((s, x) => {
      const dx = Math.abs(x.x / cfg.grid - Math.round(x.x / cfg.grid)) * cfg.grid;
      const dy = Math.abs(x.y / cfg.grid - Math.round(x.y / cfg.grid)) * cfg.grid;
      return s + Math.max(dx, dy);
    }, 0) / comps.length
    : 0;

  let aligned = 0;
  for (const a of comps) {
    const hit = comps.some((b) => b !== a && b.side === a.side
      && (Math.abs(a.x - b.x) <= cfg.alignTol || Math.abs(a.y - b.y) <= cfg.alignTol));
    if (hit) aligned += 1;
  }
  const alignFrac = comps.length ? aligned / comps.length : 0;

  const rotCount = new Map();
  for (const x of comps) {
    const k = `${x.side}:${((x.rot % 360) + 360) % 360}`;
    rotCount.set(k, (rotCount.get(k) || 0) + 1);
  }
  const modeCount = Math.max(0, ...rotCount.values());
  const orientFrac = comps.length ? modeCount / comps.length : 0;

  const nn = [];
  for (const a of comps) {
    let best = Infinity;
    for (const b of comps) {
      if (a === b || a.side !== b.side) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d > 1e-6 && d < best) best = d;
    }
    if (Number.isFinite(best)) nn.push(best);
  }
  const mean = nn.length ? nn.reduce((s, v) => s + v, 0) / nn.length : 0;
  const variance = nn.length ? nn.reduce((s, v) => s + (v - mean) ** 2, 0) / nn.length : 0;
  const spacingCv = mean > 0 ? Math.sqrt(variance) / mean : 0;

  const gridScore = Math.max(0, 1 - gridDev / cfg.grid);
  const cvScore = Math.max(0, 1 - Math.min(1, spacingCv));
  const composite = Number((0.25 * gridScore + 0.3 * alignFrac + 0.2 * orientFrac + 0.25 * cvScore).toFixed(4));

  return {
    gridDev: Number(gridDev.toFixed(4)),
    alignFrac: Number(alignFrac.toFixed(4)),
    orientFrac: Number(orientFrac.toFixed(4)),
    spacingCv: Number(spacingCv.toFixed(4)),
    composite,
  };
}

/** 单个候选的完整评分。 */
function scoreCandidate(baseModel, deltas, c, opts = {}) {
  const model = M.applyDeltas(baseModel, deltas);
  const l0 = C.evalL0(model, c, opts);
  const l1 = C.evalL1(model, c);
  const esc = escapeStats(model, c);
  const wire = hpwl(model, c);
  const den = density(model, c);
  const aes = aesthetics(model, c);

  const l0Errors = l0.filter((x) => x.level === 'error');
  const l1Penalties = l1.filter((x) => x.level === 'penalty');

  return {
    l0: { violations: l0Errors.length, findings: l0 },
    l1: { penalties: l1Penalties.length, findings: l1 },
    l2: { escape: esc, hpwl: wire, density: den },
    l3: aes,
    key: [
      l0Errors.length,
      l1Penalties.length,
      esc.blockedCount,
      -esc.meanFree,
      wire.total,
      den.max,
      wire.longCount,
      -aes.composite,
    ],
  };
}

/** 字典序比较：返回负数表示 a 更优。 */
function compareKey(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function rank(scored) {
  return [...scored].sort((x, y) => compareKey(x.score.key, y.score.key))
    .map((x, i) => ({ rank: i + 1, id: x.id, key: x.score.key, l0: x.score.l0.violations, l1: x.score.l1.penalties }));
}

/** 真布线 key：验证过的排前面，三指标字典序；没跑/失败的一律殿后（只信验证过的）。 */
function routeKey(x) {
  const r = x.route;
  if (r && r.ok) return [0, r.violations, r.openNets, r.islands];
  return [1, 0, 0, 0];
}

/**
 * 带真布线验证的排名。x.route 来自 routecheck.checkCandidate：
 * { ok, violations, openNets, islands } 或 { ok:false, error }。
 * 字典序：真布线三指标 → 几何 key。真布线结果永远压过几何预测。
 */
function rankWithRoute(scored) {
  return [...scored]
    .sort((x, y) => compareKey([...routeKey(x), ...x.score.key], [...routeKey(y), ...y.score.key]))
    .map((x, i) => ({
      rank: i + 1,
      id: x.id,
      key: [...routeKey(x), ...x.score.key],
      l0: x.score.l0.violations,
      l1: x.score.l1.penalties,
      routed: Boolean(x.route && x.route.ok),
    }));
}

module.exports = {
  compPitch, escapeStats, hpwl, density, aesthetics, scoreCandidate, compareKey, rank, rankWithRoute, routeKey, DIRS,
};
