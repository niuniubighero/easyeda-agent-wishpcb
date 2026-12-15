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

// ---------------------------------------------------------------- native dump 适配
/** pcb-exec 证据的 schema 前缀。只认这两个：dump 与 copper 的字段布局一致。 */
const NATIVE_SCHEMAS = new Set(['pcb-exec/pcb-dump/1', 'pcb-exec/copper/1']);

/** 这些 getter 出错会直接影响几何/归属，必须硬失败；其余（如 metallization）不阻断。 */
const GEOMETRY_ERROR_KEYS = new Set([
  'getState_Pad', 'getState_Hole', 'getState_X', 'getState_Y', 'getState_Rotation',
  'getState_Layer', 'getState_PadNumber', 'getState_PrimitiveId',
]);

function isNativeDump(raw) {
  return !!raw && typeof raw === 'object' && typeof raw.schema === 'string' && raw.schema.startsWith('pcb-exec/');
}

function fin(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function fail(dumpFile, msg) {
  throw new Error(`native dump 校验失败（${path.basename(dumpFile)}）：${msg}`);
}

/**
 * 把 pcb-exec 的 native 证据转成本层的内部模型。
 *
 * 归属只认客户端给的权威字段：`pads[].componentId`（来自
 * `PCB_Primitive.findPrimitives({types:['ComponentPad']})`）与 `components[].padIds`
 * （由同一份摘要按 componentId 反查）。**不用坐标邻近、不用 designator 猜、
 * 不用 `getState_Pads()`** —— 后者实测返回截断短 ID（"e7"/"e8"），对不回焊盘图元。
 * 归属用 Map 做 O(n) 查表，不做 O(n²) 扫描。
 */
function loadNativeModel(raw, dumpFile) {
  if (!NATIVE_SCHEMAS.has(raw.schema)) {
    fail(dumpFile, `不认识的 pcb-exec schema ${JSON.stringify(raw.schema)}，只支持 ${[...NATIVE_SCHEMAS].join(' / ')}`);
  }
  if (!Array.isArray(raw.pads)) fail(dumpFile, 'pads 必须是数组');
  if (!Array.isArray(raw.components)) fail(dumpFile, 'components 必须是数组');

  const unitsAssumed = raw.units === undefined;
  const k = raw.units === 'mm' ? 1 : G.MM_PER_MIL;

  // 焊盘索引：id → 原始记录（O(1) 查表）
  const padById = new Map();
  for (const p of raw.pads) {
    if (!p || typeof p !== 'object') fail(dumpFile, 'pads 里存在非对象元素');
    if (typeof p.id !== 'string' || !p.id) fail(dumpFile, 'pad 缺 id（primitiveId）');
    if (padById.has(p.id)) fail(dumpFile, `pad id 重复：${p.id}`);
    padById.set(p.id, p);
  }

  const comps = [];
  const pads = [];
  const ownerOfPad = new Map();

  for (const c of raw.components) {
    if (!c || typeof c !== 'object') fail(dumpFile, 'components 里存在非对象元素');
    const ref = typeof c.ref === 'string' && c.ref ? c.ref : (typeof c.designator === 'string' && c.designator ? c.designator : null);
    if (!ref) fail(dumpFile, `器件 ${JSON.stringify(c.id)} 缺 designator/ref，无法归属焊盘`);
    if (!fin(c.x) || !fin(c.y)) fail(dumpFile, `器件 ${ref} 缺 x/y 坐标`);
    const rot = c.rot !== undefined ? c.rot : c.rotation;
    if (!fin(rot)) fail(dumpFile, `器件 ${ref} 缺 rotation/rot`);

    // 归属：优先 components[].padIds，其次按 pads[].componentId 反查
    let ids = Array.isArray(c.padIds) ? c.padIds.filter((x) => typeof x === 'string') : [];
    if (!ids.length) {
      if (typeof c.id !== 'string' || !c.id) fail(dumpFile, `器件 ${ref} 既没有 padIds 也没有 id，无法建立焊盘归属`);
      ids = raw.pads.filter((p) => p && p.componentId === c.id).map((p) => p.id);
    }
    if (!ids.length) fail(dumpFile, `器件 ${ref} 没有任何归属焊盘（padIds 为空且没有 pad 的 componentId 指向它）`);

    const comp = {
      ref,
      side: sideOfLayer(c.layer),
      x: Number(c.x) * k,
      y: Number(c.y) * k,
      rot: Number(rot),
      footprint: (c.footprint && c.footprint.name) || c.footprintName || null,
      pads: [],
      native: true,
      componentId: typeof c.id === 'string' ? c.id : null,
    };

    for (const id of ids) {
      const p = padById.get(id);
      if (!p) fail(dumpFile, `器件 ${ref} 的焊盘 ${id} 在 pads 数组里找不到（归属断链）`);
      if (ownerOfPad.has(id) && ownerOfPad.get(id) !== ref) {
        fail(dumpFile, `焊盘 ${id} 同时归属 ${ownerOfPad.get(id)} 与 ${ref}`);
      }
      ownerOfPad.set(id, ref);
      const pad = nativePad(p, ref, k, dumpFile);
      comp.pads.push(pad);
      pads.push(pad);
    }
    comps.push(comp);
  }

  // 每个焊盘都必须能归属到某个器件（缺 componentId 或指向不存在的器件都算断链）
  const compIds = new Set(raw.components.map((c) => (c && typeof c.id === 'string' ? c.id : null)).filter(Boolean));
  for (const p of raw.pads) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.componentId !== 'string' || !p.componentId) {
      fail(dumpFile, `焊盘 ${p.id} 缺 componentId，无法归属到器件`);
    }
    if (!compIds.has(p.componentId)) {
      fail(dumpFile, `焊盘 ${p.id} 的 componentId ${p.componentId} 不在 components 列表里`);
    }
    if (!ownerOfPad.has(p.id)) {
      fail(dumpFile, `焊盘 ${p.id} 没有被任何器件的 padIds 引用（归属不完整）`);
    }
  }

  // 最危险的假绿：有器件却一个焊盘都没转出来
  if (comps.length && !pads.length) {
    fail(dumpFile, `components 有 ${comps.length} 个但转换后 pads 为 0，归属映射失效`);
  }

  return { units: 'mm', source: path.basename(dumpFile), comps, pads, native: true, unitsAssumed, schema: raw.schema };
}

/** 单个 native 焊盘 → 内部 pad 记录。任何几何字段缺失/非法都硬失败。 */
function nativePad(p, ref, k, dumpFile) {
  if (p.getError && typeof p.getError === 'object') {
    const blocking = Object.keys(p.getError).filter((key) => GEOMETRY_ERROR_KEYS.has(key));
    if (blocking.length) {
      fail(dumpFile, `焊盘 ${p.id} 的几何 getter 读取失败（${blocking.join(', ')}：${blocking.map((b) => p.getError[b]).join(' | ')}）`);
    }
  }
  if (p.mount !== 'smd' && p.mount !== 'through-hole') {
    fail(dumpFile, `焊盘 ${p.id}（${ref}）的 mount=${JSON.stringify(p.mount)}，无法区分 SMD 与 through-hole；不得默认当 SMD`);
  }
  if (p.shapeSupported === false) {
    fail(dumpFile, `焊盘 ${p.id}（${ref}）外形不受支持（shapeKind=${JSON.stringify(p.shapeKind)}），无法计算几何`);
  }
  const shape = Array.isArray(p.padShape) ? p.padShape : (Array.isArray(p.pad) ? p.pad : null);
  if (!shape) fail(dumpFile, `焊盘 ${p.id}（${ref}）缺 padShape/pad 外形`);
  if (!fin(p.shapeWidth) || !(p.shapeWidth > 0) || !fin(p.shapeHeight) || !(p.shapeHeight > 0)) {
    fail(dumpFile, `焊盘 ${p.id}（${ref}）的 shapeWidth/shapeHeight 缺失或非正数（${JSON.stringify(p.shapeWidth)}×${JSON.stringify(p.shapeHeight)}）`);
  }
  if (!fin(p.x) || !fin(p.y)) fail(dumpFile, `焊盘 ${p.id}（${ref}）缺 x/y`);
  if (!fin(p.rotation)) fail(dumpFile, `焊盘 ${p.id}（${ref}）缺 rotation`);
  if (p.number === undefined || p.number === null || p.number === '') {
    fail(dumpFile, `焊盘 ${p.id}（${ref}）缺 number`);
  }

  const throughHole = p.mount === 'through-hole';
  let hole = null;
  if (throughHole) {
    if (!fin(p.holeDiameter) || !(p.holeDiameter > 0)) {
      fail(dumpFile, `通孔焊盘 ${p.id}（${ref}）缺有效 holeDiameter（${JSON.stringify(p.holeDiameter)}）；不得把 null 当 0`);
    }
    hole = Number(p.holeDiameter) * k;
  }

  return {
    id: p.id,
    ref,
    number: String(p.number),
    net: typeof p.net === 'string' ? p.net : '',
    side: sideOfLayer(p.layer),
    // 通孔件两面都有铜，禁布/限高判定必须按两面算；这里只认 mount，不按 layer 猜
    sides: throughHole ? [TOP, BOTTOM] : [sideOfLayer(p.layer)],
    x: Number(p.x) * k,
    y: Number(p.y) * k,
    w: Number(p.shapeWidth) * k,
    h: Number(p.shapeHeight) * k,
    rot: Number(p.rotation),
    hole,
    mount: p.mount,
    shapeKind: typeof p.shapeKind === 'string' ? p.shapeKind : null,
    shape: shape,
    bbox: p.bbox || null,
    componentId: typeof p.componentId === 'string' ? p.componentId : null,
  };
}

/**
 * 读 dump，产出 mm 模型。
 *
 * 支持两种输入格式：
 *
 * ① legacy dump（`easyeda-eprj3` / 旧 dump 脚本，实测自 air-quality-monitor/pcb-dump.json）：
 *    { units:'mil', components:[{ref,layer,x,y,rot,footprint:{name},pads:[padId]}],
 *      pads:{ padId:{id,net,layer,number,x,y,rot,pad:['RECT',w,h,ang],hole} } }
 *    pads 是**以 ID 为键的对象**。
 *
 * ② native dump（`pcb-exec` 的 `exec/pcb-dump.json`，schema `pcb-exec/pcb-dump/1`）：
 *    { schema, units:'mil', pcb:{uuid,name}, counts, pads:[{...}], components:[{...}], padGeometry }
 *    pads 是**数组**，每个焊盘自带 `componentId`/`designator`/`mount`/`shapeWidth`…，
 *    器件带 `ref`(=designator)/`rot`(=rotation)/`padIds`/`footprintName`。
 *
 * **两种格式都不许静默降级**：pads 是数组却认不出 schema、或 native 转换后
 * `components` 非空而 `pads` 为 0，一律抛错。历史上正是"静默得到 comps>0、pads=0"
 * 让 score 全 0 还显示通过 —— 那是最危险的假绿。
 */
function loadModel(dumpFile) {
  const raw = readJson(dumpFile);
  if (isNativeDump(raw)) return loadNativeModel(raw, dumpFile);
  if (!raw || !Array.isArray(raw.components) || typeof raw.pads !== 'object' || raw.pads === null) {
    throw new Error(`dump 结构不对（缺 components/pads）：${dumpFile}`);
  }
  if (Array.isArray(raw.pads)) {
    throw new Error(
      `dump 的 pads 是数组，但 schema 未被识别（实际 ${JSON.stringify(raw && raw.schema)}）：${dumpFile}。`
      + '数组形式的 pads 来自 pcb-exec 的 native 证据，必须带 schema "pcb-exec/pcb-dump/1"（或 pcb-exec/copper/1）；'
      + '不得按 legacy 的 pads 对象表去查，否则会静默得到 0 个焊盘。',
    );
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
  TOP, BOTTOM, NATIVE_SCHEMAS, GEOMETRY_ERROR_KEYS,
  readJson, loadModel, loadNativeModel, isNativeDump, loadPlace, padBox, compBox, applyDeltas, comparePads, toDump,
};
