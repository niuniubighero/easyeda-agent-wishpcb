'use strict';
/**
 * candidates.js — 布局多候选生成。
 *
 * 现状（12-09/12-10）：布局是 `pcb-plan.py` 手写的一份坐标，`mode=placed-only`，
 * 检查器只报 `GEOMETRY OK 0 conflicts` —— 一次性产物，没有版本、没有择优。
 * 本模块把"一个坐标集"变成"N 个候选 + 每个候选的评分入口"。
 *
 * 硬规则：
 *   - 被 L0 冻结的器件（屏接口/气体传感器/按键/Type-C/天线…）**永不动**。
 *   - 底面器件只平移，不预测旋转（镜像约定不在本层猜）。
 *   - L0 违规的候选直接丢弃，不写盘。
 *   - 同一个 seed 必须给出同一批候选（可复现）。
 */

const fs = require('fs');
const path = require('path');
const G = require('./geom');
const M = require('./model');
const C = require('./constraints');

const SCHEMA = 'pcb-placement/candidate/1';

function movable(model, c) {
  const frozen = C.frozenRefs(c);
  return model.comps.filter((x) => !frozen.has(x.ref));
}

function mutate(rng, pool, stepMm) {
  const roll = rng();
  if (roll < 0.4) {
    const comp = pool[Math.floor(rng() * pool.length)];
    if (comp.side === M.TOP) {
      return [{ ref: comp.ref, dx: 0, dy: 0, drot: [90, 180, 270][Math.floor(rng() * 3)], kind: 'rotate' }];
    }
    return [{ ref: comp.ref, dx: 0, dy: 0, drot: 0, kind: 'nudge' }];
  }
  if (roll < 0.8) {
    const comp = pool[Math.floor(rng() * pool.length)];
    const dirs = [[stepMm, 0], [-stepMm, 0], [0, stepMm], [0, -stepMm]];
    const [dx, dy] = dirs[Math.floor(rng() * dirs.length)];
    return [{ ref: comp.ref, dx, dy, drot: 0, kind: 'nudge' }];
  }
  const sameSide = pool.filter((x) => x.side === pool[0].side);
  if (sameSide.length < 2) return [];
  const a = sameSide[Math.floor(rng() * sameSide.length)];
  const b = sameSide[Math.floor(rng() * sameSide.length)];
  if (a.ref === b.ref) return [];
  return [
    { ref: a.ref, dx: b.x - a.x, dy: b.y - a.y, drot: 0, kind: 'swap' },
    { ref: b.ref, dx: a.x - b.x, dy: a.y - b.y, drot: 0, kind: 'swap' },
  ];
}

function keyOf(deltas) {
  return deltas.map((d) => `${d.ref}:${d.dx}:${d.dy}:${d.drot}`).sort().join('|');
}

/** 把 base 布局（mm）+ deltas 变成新的布局 Map。 */
function applyToPlace(place, deltas) {
  const byRef = new Map(deltas.map((d) => [d.ref, d]));
  const out = new Map();
  for (const [ref, p] of place) {
    const d = byRef.get(ref) || { dx: 0, dy: 0, drot: 0 };
    const drot = p.side === M.TOP ? (d.drot || 0) : 0;
    out.set(ref, {
      ...p,
      x: p.x + (d.dx || 0),
      y: p.y + (d.dy || 0),
      rot: (((p.rot + drot) % 360) + 360) % 360,
    });
  }
  return out;
}

function writePlace(file, place, unit) {
  const k = unit === 'mil' ? 1 / G.MM_PER_MIL : 1;
  const obj = {};
  for (const [ref, p] of place) {
    const v = [Number((p.x * k).toFixed(2)), Number((p.y * k).toFixed(2)), p.rot, p.side];
    if (p.extra && p.extra.length) v.push(...p.extra);
    obj[ref] = v;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 1)}\n`);
}

/**
 * @param {object} o
 * @param {Map} o.place   基准布局（mm）
 * @param {object} o.model dump 模型（mm）
 * @param {object} o.c     constraints
 * @param {number} o.n     目标候选数
 * @param {number} o.seed
 * @param {string} o.outDir
 * @param {string} o.unit  写盘单位（mm/mil）
 */
function generate(o) {
  const { place, model, c } = o;
  const n = Number(o.n || 8);
  const seed = Number(o.seed || 1);
  const stepMm = Number(o.stepMm || 0.5);
  const rng = G.mulberry32(seed);
  const pool = movable(model, c);
  const seen = new Set();
  const made = [];
  const rejected = { l0: 0, duplicate: 0, empty: 0 };

  if (!pool.length) {
    return { schema: SCHEMA, seed, requested: n, written: [], rejected, note: '所有器件都被 L0 冻结，没有可动的' };
  }

  let guard = 0;
  while (made.length < n && guard < n * 40) {
    guard += 1;
    const count = 1 + Math.floor(rng() * 3);
    const deltas = [];
    for (let i = 0; i < count; i += 1) deltas.push(...mutate(rng, pool, stepMm));
    if (!deltas.length) { rejected.empty += 1; continue; }
    const key = keyOf(deltas);
    if (seen.has(key)) { rejected.duplicate += 1; continue; }
    seen.add(key);

    let mutated;
    try {
      mutated = M.applyDeltas(model, deltas);
    } catch (e) {
      rejected.empty += 1;
      continue;
    }
    const l0 = C.evalL0(mutated, c, o.evalOpts || {}).filter((x) => x.level === 'error');
    if (l0.length) { rejected.l0 += 1; continue; }

    const id = `layout_v${String(made.length + 1).padStart(2, '0')}`;
    const dir = path.join(o.outDir, id);
    const newPlace = applyToPlace(place, deltas);
    writePlace(path.join(dir, 'pcb-place.json'), newPlace, o.unit || 'mm');
    fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
      schema: SCHEMA,
      id,
      seed,
      unit: o.unit || 'mm',
      base_place: o.basePlaceFile ? path.basename(o.basePlaceFile) : null,
      deltas,
    }, null, 1)}\n`);
    made.push({ id, dir, deltas });
  }

  return { schema: SCHEMA, seed, requested: n, written: made, rejected, movable: pool.map((x) => x.ref) };
}

module.exports = { SCHEMA, movable, applyToPlace, writePlace, generate, keyOf };
