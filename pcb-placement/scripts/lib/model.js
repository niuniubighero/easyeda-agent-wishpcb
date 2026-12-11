'use strict';
/**
 * model.js — 把 dump（客户端读出的权威铜皮）+ 布局坐标归一成 mm 模型，
 * 并提供"按 delta 预测新布局下每个焊盘落点"的能力。
 *
 * 变换约定（写死，不猜）：
 *   - 顶面器件：绕器件原点逆时针旋转 drot，再平移 (dx, dy)。
 *   - 底面器件：**只允许平移**。底面涉及镜像约定，本层不做旋转预测；
 *     需要转底面器件时，先在客户端转一次、重新 dump，再用 `verify` 复核。
 *
 * 为什么要有 predict + verify 两条路：预测只用于**评分排序**，
 * 真正落板后必须用客户端重新 dump 回来的铜皮复核（`placement.js verify`）。
 * 预测与实际不一致时以 dump 为准，不许拿预测结果当既成事实。
 */

const fs = require('fs');
const path = require('path');
const G = require('./geom');

const TOP = 'top';
const BOTTOM = 'bottom';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sideOfLayer(layer) {
  return Number(layer) === 2 ? BOTTOM : TOP;
}

/**
 * 读 dump，产出 mm 模型。
 * dump 结构（实测自 air-quality-monitor/pcb-dump.json）：
 *   { units:'mil', components:[{ref,layer,x,y,rot,footprint:{name},pads:[padId]}],
 *     pads:{ padId:{id,net,layer,number,x,y,rot,pad:['RECT',w,h,ang],hole} } }
 */
function loadModel(dumpFile) {
  const raw = readJson(dumpFile);
  if (!raw || !Array.isArray(raw.components) || typeof raw.pads !== 'object') {
    throw new Error(`dump 结构不对（缺 components/pads）：${dumpFile}`);
  }
  const k = raw.units === 'mm' ? 1 : G.MM_PER_MIL;

  const comps = [];
  const pads = [];
  let missingPadRefs = 0;
  for (const c of raw.components) {
    const side = sideOfLayer(c.layer);
    const comp = {
      ref: c.ref,
      side,
      x: Number(c.x) * k,
      y: Number(c.y) * k,
      rot: Number(c.rot) || 0,
      footprint: (c.footprint && c.footprint.name) || null,
      pads: [],
    };
    for (const id of c.pads || []) {
      const p = raw.pads[id];
      if (!p) { missingPadRefs += 1; continue; }
      const shape = Array.isArray(p.pad) ? p.pad : ['RECT', 0, 0, 0];
      const pad = {
        id: p.id,
        ref: c.ref,
        number: String(p.number),
        net: p.net || '',
        side: sideOfLayer(p.layer),
        // 通孔件两面都有铜，禁布/限高判定必须按两面算
        sides: p.hole ? [TOP, BOTTOM] : [sideOfLayer(p.layer)],
        x: Number(p.x) * k,
        y: Number(p.y) * k,
        w: Number(shape[1]) * k,
        h: Number(shape[2]) * k,
        rot: Number(p.rot) || 0,
        hole: p.hole ? Number(p.hole) * k : null,
      };
      comp.pads.push(pad);
      pads.push(pad);
    }
    comps.push(comp);
  }
  // 归属自检：component.pads 引用的 ID 必须都能在 pads 表里找到。
  // 找不到通常是客户端 API 把 primitiveId 截断成短 ID（'e8' 对不回 '0ca0…e8'），
  // 静默 skip 会让 pads=0、score 全 0 还显示"通过"——这是最危险的假阴性，必须硬失败。
  if (missingPadRefs > 0) {
    throw new Error(
      `dump 焊盘归属不全：${missingPadRefs} 个 component.pads 引用的 ID 在 pads 表里找不到（${path.basename(dumpFile)}）。`
      + '典型原因是客户端 API 返回截断短 ID（如 "e8" 对不回 "0ca0a7c90fdfc4cbe8"）。'
      + '用带消歧的 dump 脚本重新导出（短ID后缀 + net + padNumber 三元组，或空间邻近），见 docs/pitfalls。',
    );
  }
  return { units: 'mm', source: path.basename(dumpFile), comps, pads };
}

/** 焊盘铜皮的轴对齐包围盒。 */
function padBox(pad) {
  const b = G.aabb(G.rectCorners(pad.x, pad.y, pad.w, pad.h, pad.rot));
  return b;
}

/** 器件的铜皮包围盒（并集）。没焊盘返回 null。 */
function compBox(comp) {
  return G.aabb(comp.pads.flatMap((p) => G.rectCorners(p.x, p.y, p.w, p.h, p.rot)));
}

/** 布局文件归一：{ref:[x,y,rot,side,...]} → Map。单位由调用方给。 */
function loadPlace(placeFile, unit) {
  const raw = readJson(placeFile);
  const src = raw && raw.pcb && raw.pcb.place ? raw.pcb.place : raw;
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw new Error(`布局文件结构不对（要 {ref:[x,y,rot,side]} 或 design.json 的 pcb.place）：${placeFile}`);
  }
  const k = unit === 'mil' ? G.MM_PER_MIL : 1;
  const out = new Map();
  for (const [ref, v] of Object.entries(src)) {
    if (!Array.isArray(v) || v.length < 3) continue;
    out.set(ref, {
      ref,
      x: Number(v[0]) * k,
      y: Number(v[1]) * k,
      rot: Number(v[2]) || 0,
      side: v[3] === BOTTOM ? BOTTOM : TOP,
      extra: v.slice(4),
    });
  }
  return out;
}

/** 按 delta 预测新模型（纯函数，不改 base）。 */
function applyDeltas(model, deltas) {
  const byRef = new Map(deltas.map((d) => [d.ref, d]));
  const comps = [];
  const pads = [];
  for (const c of model.comps) {
    const d = byRef.get(c.ref) || { dx: 0, dy: 0, drot: 0 };
    const drot = c.side === TOP ? (d.drot || 0) : 0;
    if (c.side !== TOP && d.drot) {
      throw new Error(`底面器件 ${c.ref} 不允许预测旋转（本层不做底面镜像约定）`);
    }
    const comp = { ...c, x: c.x + (d.dx || 0), y: c.y + (d.dy || 0), rot: c.rot + drot, pads: [] };
    for (const p of c.pads) {
      const [rx, ry] = drot ? G.rot([p.x - c.x, p.y - c.y], drot) : [p.x - c.x, p.y - c.y];
      const pad = {
        ...p,
        x: c.x + rx + (d.dx || 0),
        y: c.y + ry + (d.dy || 0),
        rot: p.rot + drot,
      };
      comp.pads.push(pad);
      pads.push(pad);
    }
    comps.push(comp);
  }
  return { ...model, comps, pads };
}

/**
 * 预测 vs 实际（客户端重新 dump 的铜皮）逐焊盘比对。
 * 返回最大偏差与不一致清单。tol 单位 mm。
 */
function comparePads(predicted, actual, tol) {
  const act = new Map();
  for (const p of actual.pads) act.set(`${p.ref}#${p.number}`, p);
  let maxDev = 0;
  const bad = [];
  for (const p of predicted.pads) {
    const a = act.get(`${p.ref}#${p.number}`);
    if (!a) { bad.push({ ref: p.ref, pad: p.number, why: '实际 dump 里找不到这个焊盘' }); continue; }
    const dev = Math.hypot(p.x - a.x, p.y - a.y);
    if (dev > maxDev) maxDev = dev;
    if (dev > tol) {
      bad.push({
        ref: p.ref, pad: p.number, dev: Number(dev.toFixed(4)),
        predicted: [Number(p.x.toFixed(3)), Number(p.y.toFixed(3))],
        actual: [Number(a.x.toFixed(3)), Number(a.y.toFixed(3))],
      });
    }
  }
  return { maxDev: Number(maxDev.toFixed(4)), tol, mismatches: bad };
}

/**
 * 把 mm 模型写回 dump 格式（mil），供 route.py / drc_full.py 消费。
 * 真布线验证的入口：applyDeltas(base, deltas) → toDump → 写进候选工作目录。
 */
function toDump(model) {
  const K = 1 / G.MM_PER_MIL;
  const pads = {};
  const components = model.comps.map((c) => ({
    ref: c.ref,
    layer: c.side === BOTTOM ? 2 : 1,
    x: c.x * K,
    y: c.y * K,
    rot: c.rot,
    footprint: { name: c.footprint || '' },
    pads: c.pads.map((p) => {
      pads[p.id] = {
        id: p.id,
        net: p.net || '',
        layer: p.side === BOTTOM ? 2 : 1,
        number: String(p.number),
        x: p.x * K,
        y: p.y * K,
        rot: p.rot,
        pad: ['RECT', p.w * K, p.h * K, 0],
        hole: p.hole === null || p.hole === undefined ? null : p.hole * K,
      };
      return p.id;
    }),
  }));
  return { units: 'mil', components, pads };
}

module.exports = {
  TOP, BOTTOM, readJson, loadModel, loadPlace, padBox, compBox, applyDeltas, comparePads, toDump,
};
