'use strict';
/**
 * pad-geometry.js — 把客户端焊盘读回的原始 getter 结果规范化成可判定的 pad 几何。
 *
 * ## 2026-12-15 真实只读采样（lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程）
 *
 * 权威 getter（doc api 查询所得，不是记忆）：
 *   IPCB_PrimitivePad.getState_Pad()            → TPCB_PrimitivePadShape
 *       ['ELLIPSE'|'OVAL'|'NGON', w, h] | ['RECT', w, h, round] | ['POLYGON', polygonSource]
 *   IPCB_PrimitivePad.getState_Hole()           → TPCB_PrimitivePadHole | null（null = 没有钻孔 = SMD）
 *       ['ROUND', d] | ['RECT', 边长] | ['SLOT', 槽宽, 槽长] | ['ROUND_RECT', 宽, 长, 圆角半径]
 *       单位 mil（remarks 明确：孔径与槽长与 getState_X 同单位）
 *   getState_HoleOffsetX / getState_HoleOffsetY / getState_HoleRotation
 *   getState_Metallization() → boolean（是否金属化孔壁）
 *   getState_PadType()       → 0 NORMAL / 1 TEST / 2 MARK_POINT
 *   getState_SpecialPad() / getState_SolderMaskAndPasteMaskExpansion() / getState_PrimitiveLock()
 *   PCB_Primitive.findPrimitives({types:['ComponentPad']}) → 每个焊盘的 bbox + designator + componentId
 *   PCB_Primitive.getPrimitivesBBox([id]) → { minX, minY, maxX, maxY }（mil，可用于交叉校验）
 *
 * 实测样本（同一工程内 1 个 SMD + 2 个 through-hole）：
 *   SMD (R1, 0603)  layer=1,  pad=['RECT',31.8,34,0],    hole=null,        metallization=true, padType=0
 *   TH  (J1, 自定义) layer=12, pad=['ELLIPSE',60,60],     hole=['ROUND',30], holeRotation=90, metallization=true
 *   bbox(ComponentPad) TH#1 = {left:270,right:330,top:205,bottom:145}
 *
 * ## 三个必须记住的坑
 * 1. **SMD / through-hole 只能由 `getState_Hole()` 是否为 null 判定，不能看 layer。**
 *    实测 through-hole 焊盘 layer=12（EPCB_LayerId.MULTI），SMD 是 1；但 layer 是层归属，
 *    不是安装方式，双面板上的 SMD 也会出现在 layer 2。
 * 2. **findPrimitives 的焊盘类型名是 `ComponentPad`，不是 `Pad`。**
 *    `findPrimitives({types:['Pad']})` 实测返回 `total:0 / items:[]`（4 个焊盘全查不到），
 *    `{types:['ComponentPad']}` 才返回 4 条。`types:['Line']` 同样返回 0。
 * 3. **孔径 0 / 负数 / 非数值不是"没孔"，是几何非法**，必须标 getError 并把 holeDiameter 置 null，
 *    绝不把 null 当 0、也绝不把 0 当合法孔径。
 */

const SHAPE_KINDS = new Set(['ELLIPSE', 'OVAL', 'NGON', 'RECT', 'POLYGON']);
const HOLE_KINDS = new Set(['ROUND', 'RECT', 'SLOT', 'ROUND_RECT']);

// 与 readback 客户端源码保持一致的分页上限
const PAD_SUMMARY_PAGE_LIMIT = 50;

function fin(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function positive(n) {
  return fin(n) && n > 0;
}

/** client 的 st() 在 getter 抛错时返回 {__error}，这里统一识别。 */
function errOf(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && typeof v.__error === 'string' ? v.__error : null;
}

function numOrError(v, getter, errors) {
  const e = errOf(v);
  if (e) { errors[getter] = e; return null; }
  if (v === undefined || v === null) { errors[getter] = `${getter} 未返回数值（undefined/null）`; return null; }
  if (!fin(v)) { errors[getter] = `${getter} 返回非数值：${JSON.stringify(v)}`; return null; }
  return v;
}

/**
 * 解析孔几何。返回 { mount, holeType, holeDiameter, holeLength, holeCornerRadius, errors }
 * hole === null → SMD；数组 → through-hole；其它 → unknown。
 */
function parseHole(hole) {
  const errors = {};
  if (hole === null) {
    return { mount: 'smd', holeType: null, holeDiameter: null, holeLength: null, holeCornerRadius: null, errors };
  }
  const e = errOf(hole);
  if (e) {
    errors.getState_Hole = e;
    return { mount: 'unknown', holeType: null, holeDiameter: null, holeLength: null, holeCornerRadius: null, errors };
  }
  if (hole === undefined) {
    errors.getState_Hole = 'getState_Hole 未返回值（undefined），无法区分 SMD 与 through-hole';
    return { mount: 'unknown', holeType: null, holeDiameter: null, holeLength: null, holeCornerRadius: null, errors };
  }
  if (!Array.isArray(hole) || !hole.length) {
    errors.getState_Hole = `getState_Hole 返回非法结构：${JSON.stringify(hole)}`;
    return { mount: 'unknown', holeType: null, holeDiameter: null, holeLength: null, holeCornerRadius: null, errors };
  }

  const kind = hole[0];
  if (typeof kind !== 'string' || !HOLE_KINDS.has(kind)) {
    errors.getState_Hole = `未知孔类型 ${JSON.stringify(kind)}（只认 ROUND/RECT/SLOT/ROUND_RECT）`;
    return { mount: 'through-hole', holeType: null, holeDiameter: null, holeLength: null, holeCornerRadius: null, errors };
  }

  const out = { mount: 'through-hole', holeType: kind, holeDiameter: null, holeLength: null, holeCornerRadius: null, errors };
  const dims = hole.slice(1);
  if (kind === 'ROUND' || kind === 'RECT') {
    if (dims.length !== 1) { errors.getState_Hole = `${kind} 孔应只有 1 个尺寸，实际 ${dims.length} 个`; return out; }
    if (!fin(dims[0])) { errors.getState_Hole = `${kind} 孔径非数值：${JSON.stringify(dims[0])}`; return out; }
    if (!positive(dims[0])) { errors.getState_Hole = `${kind} 孔径 ${dims[0]}mil 非正数，几何非法（不得当作 0 或无孔）`; return out; }
    out.holeDiameter = dims[0];
    return out;
  }
  if (kind === 'SLOT') {
    if (dims.length !== 2) { errors.getState_Hole = `SLOT 孔应有 2 个尺寸，实际 ${dims.length} 个`; return out; }
    if (!positive(dims[0]) || !positive(dims[1])) { errors.getState_Hole = `SLOT 尺寸非法：${JSON.stringify(dims)}`; return out; }
    out.holeDiameter = dims[0];
    out.holeLength = dims[1];
    return out;
  }
  // ROUND_RECT: [宽, 长, 圆角半径]
  if (dims.length !== 3) { errors.getState_Hole = `ROUND_RECT 孔应有 3 个尺寸，实际 ${dims.length} 个`; return out; }
  if (!positive(dims[0]) || !positive(dims[1])) { errors.getState_Hole = `ROUND_RECT 尺寸非法：${JSON.stringify(dims)}`; return out; }
  if (!fin(dims[2]) || dims[2] < 0) { errors.getState_Hole = `ROUND_RECT 圆角半径非法：${JSON.stringify(dims[2])}`; return out; }
  out.holeDiameter = dims[0];
  out.holeLength = dims[1];
  out.holeCornerRadius = dims[2];
  return out;
}

/** 解析焊盘外形。返回 { shapeKind, shapeWidth, shapeHeight, shapeRound, shapeSupported, errors } */
function parseShape(pad) {
  const errors = {};
  const base = { shapeKind: null, shapeWidth: null, shapeHeight: null, shapeRound: null, shapeSupported: false, errors };
  const e = errOf(pad);
  if (e) { errors.getState_Pad = e; return base; }
  if (!Array.isArray(pad) || !pad.length) {
    if (pad === undefined || pad === null) errors.getState_Pad = 'getState_Pad 未返回外形';
    else errors.getState_Pad = `getState_Pad 返回非法结构：${JSON.stringify(pad)}`;
    return base;
  }
  const kind = pad[0];
  if (typeof kind !== 'string' || !SHAPE_KINDS.has(kind)) {
    errors.getState_Pad = `未知焊盘外形 ${JSON.stringify(kind)}`;
    return base;
  }
  base.shapeKind = kind;
  if (kind === 'POLYGON') {
    // 复杂多边形外形：保留原始 source，不做尺寸推导（本阶段不猜）
    base.shapeSupported = false;
    errors.getState_Pad = 'POLYGON 外形需要多边形几何判定，本阶段不支持尺寸推导；原始 source 已保留';
    return base;
  }
  if (kind === 'RECT') {
    if (pad.length !== 4) { errors.getState_Pad = `RECT 外形应为 [kind,w,h,round]，实际 ${pad.length} 项`; return base; }
    if (!positive(pad[1]) || !positive(pad[2])) { errors.getState_Pad = `RECT 尺寸非法：${JSON.stringify(pad)}`; return base; }
    if (!fin(pad[3]) || pad[3] < 0) { errors.getState_Pad = `RECT 圆角非法：${JSON.stringify(pad[3])}`; return base; }
    base.shapeWidth = pad[1]; base.shapeHeight = pad[2]; base.shapeRound = pad[3]; base.shapeSupported = true;
    return base;
  }
  // ELLIPSE / OVAL / NGON: [kind, w, h]
  if (pad.length !== 3) { errors.getState_Pad = `${kind} 外形应为 [kind,w,h]，实际 ${pad.length} 项`; return base; }
  if (!positive(pad[1]) || !positive(pad[2])) { errors.getState_Pad = `${kind} 尺寸非法：${JSON.stringify(pad)}`; return base; }
  base.shapeWidth = pad[1]; base.shapeHeight = pad[2]; base.shapeSupported = true;
  return base;
}

/** bbox：优先 findPrimitives 的 ComponentPad 摘要，其次 getPrimitivesBBox 结果。 */
function parseBBox(summary, fallback) {
  if (summary && typeof summary === 'object' && summary.bbox && typeof summary.bbox === 'object') {
    const b = summary.bbox;
    if ([b.left, b.right, b.top, b.bottom].every(fin)) {
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, source: 'findPrimitives:ComponentPad' };
    }
  }
  if (fallback && typeof fallback === 'object' && [fallback.minX, fallback.minY, fallback.maxX, fallback.maxY].every(fin)) {
    return { left: fallback.minX, right: fallback.maxX, top: fallback.maxY, bottom: fallback.minY, source: 'getPrimitivesBBox' };
  }
  return null;
}

/**
 * 规范化单个焊盘。
 * @param {*} raw   客户端读回的原始焊盘记录（getter 结果，可能含 {__error}）
 * @param {*} opts  { summary, bboxFallback }
 */
function normalizePad(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      id: null, net: null, layer: null, number: null, x: null, y: null, rotation: null,
      padShape: null, shapeKind: null, shapeWidth: null, shapeHeight: null, shapeRound: null, shapeSupported: false,
      hole: null, mount: 'unknown', holeType: null, holeDiameter: null, holeLength: null, holeCornerRadius: null,
      holeOffsetX: null, holeOffsetY: null, holeRotation: null, metallization: null, padType: null,
      specialPad: null, locked: null, bbox: null, designator: null, componentId: null,
      getError: { pad: '焊盘记录不是对象（null/undefined/数组），已安全置空' },
    };
  }

  const errors = {};
  const summary = opts.summary && typeof opts.summary === 'object' ? opts.summary : null;

  const shape = parseShape(raw.pad);
  Object.assign(errors, shape.errors);
  const hole = parseHole(raw.hole);
  Object.assign(errors, hole.errors);

  const id = errOf(raw.id) ? (errors.getState_PrimitiveId = errOf(raw.id), null) : (raw.id === undefined ? null : raw.id);
  const net = errOf(raw.net) ? (errors.getState_Net = errOf(raw.net), null) : (raw.net === undefined ? null : raw.net);
  const layer = numOrError(raw.layer, 'getState_Layer', errors);
  const number = errOf(raw.number) ? (errors.getState_PadNumber = errOf(raw.number), null) : (raw.number === undefined ? null : raw.number);
  const x = numOrError(raw.x, 'getState_X', errors);
  const y = numOrError(raw.y, 'getState_Y', errors);
  const rotation = numOrError(raw.rotation, 'getState_Rotation', errors);
  const holeOffsetX = numOrError(raw.holeOffsetX, 'getState_HoleOffsetX', errors);
  const holeOffsetY = numOrError(raw.holeOffsetY, 'getState_HoleOffsetY', errors);
  const holeRotation = numOrError(raw.holeRotation, 'getState_HoleRotation', errors);

  const metallizationErr = errOf(raw.metallization);
  let metallization = null;
  if (metallizationErr) errors.getState_Metallization = metallizationErr;
  else if (typeof raw.metallization === 'boolean') metallization = raw.metallization;
  else if (raw.metallization !== undefined && raw.metallization !== null) errors.getState_Metallization = `getState_Metallization 返回非布尔：${JSON.stringify(raw.metallization)}`;
  else errors.getState_Metallization = 'getState_Metallization 未返回值';

  const padTypeErr = errOf(raw.padType);
  let padType = null;
  if (padTypeErr) errors.getState_PadType = padTypeErr;
  else if (fin(raw.padType)) padType = raw.padType;
  else if (raw.padType !== undefined && raw.padType !== null) errors.getState_PadType = `getState_PadType 返回非数值：${JSON.stringify(raw.padType)}`;

  const specialPadErr = errOf(raw.specialPad);
  let specialPad = null;
  if (specialPadErr) errors.getState_SpecialPad = specialPadErr;
  else if (Array.isArray(raw.specialPad)) specialPad = raw.specialPad;

  const lockedErr = errOf(raw.locked);
  let locked = null;
  if (lockedErr) errors.getState_PrimitiveLock = lockedErr;
  else if (typeof raw.locked === 'boolean') locked = raw.locked;

  const bbox = parseBBox(summary, opts.bboxFallback);
  if (!bbox) errors.bbox = 'findPrimitives(ComponentPad) 与 getPrimitivesBBox 都没给出可用 bbox';

  return {
    // —— 原有字段，名称与语义保持不变（copper/1 兼容）——
    id, net, layer, number, x, y, rotation,
    // —— P3.8a 追加的真实几何（全部来自上面的权威 getter）——
    padShape: Array.isArray(raw.pad) ? raw.pad : null,
    shapeKind: shape.shapeKind,
    shapeWidth: shape.shapeWidth,
    shapeHeight: shape.shapeHeight,
    shapeRound: shape.shapeRound,
    shapeSupported: shape.shapeSupported,
    hole: Array.isArray(raw.hole) ? raw.hole : null,
    mount: hole.mount,
    holeType: hole.holeType,
    holeDiameter: hole.holeDiameter,
    holeLength: hole.holeLength,
    holeCornerRadius: hole.holeCornerRadius,
    holeOffsetX, holeOffsetY, holeRotation,
    metallization,
    padType,
    specialPad,
    locked,
    bbox,
    designator: summary && typeof summary.designator === 'string' ? summary.designator : null,
    componentId: summary && typeof summary.componentId === 'string' ? summary.componentId : null,
    getError: Object.keys(errors).length ? errors : null,
  };
}

/**
 * 规范化整个 copper 分组：就地替换 pads 为带几何的记录，并保留摘要采集状态。
 * @param {*} copper 客户端 readback 的 copper 原始对象
 */
function normalizeCopper(copper) {
  if (!copper || typeof copper !== 'object') return copper;
  const rawPads = Array.isArray(copper.pads) ? copper.pads : [];
  const summaries = Array.isArray(copper.padSummaries) ? copper.padSummaries : [];
  const byId = new Map();
  for (const s of summaries) if (s && typeof s === 'object' && s.primitiveId) byId.set(String(s.primitiveId), s);
  const bboxById = new Map();
  for (const b of (Array.isArray(copper.padBBoxes) ? copper.padBBoxes : [])) {
    if (b && typeof b === 'object' && b.id) bboxById.set(String(b.id), b.bbox);
  }

  const pads = rawPads.map((raw) => {
    const id = raw && typeof raw === 'object' && typeof raw.id === 'string' ? raw.id : null;
    return normalizePad(raw, {
      summary: id ? byId.get(id) || null : null,
      bboxFallback: id ? bboxById.get(id) || null : null,
    });
  });

  const out = Object.assign({}, copper, { pads });
  // 原始摘要数组不进证据文件（信息已落到每个 pad 的 bbox/designator/componentId）
  delete out.padSummaries;
  delete out.padBBoxes;

  // P3.8b：器件侧追加**可选**字段，给 pcb-placement 的 native dump 适配用。
  // ref/rot 是 designator/rotation 的别名（placement 的历史字段名），padIds 由
  // findPrimitives({types:['ComponentPad']}) 的 componentId 反查得到 —— 完整 20 位 ID。
  // 不用 getState_Pads()：实测它返回截断短 ID（"e7"/"e8"），对不回焊盘图元。
  const padsByComponent = new Map();
  for (const s of summaries) {
    if (!s || typeof s !== 'object' || typeof s.primitiveId !== 'string') continue;
    const cid = typeof s.componentId === 'string' ? s.componentId : null;
    if (!cid) continue;
    if (!padsByComponent.has(cid)) padsByComponent.set(cid, []);
    padsByComponent.get(cid).push(s.primitiveId);
  }
  if (Array.isArray(copper.components)) {
    out.components = copper.components.map((c) => {
      if (!c || typeof c !== 'object') return c;
      const cid = typeof c.id === 'string' ? c.id : null;
      const designator = typeof c.designator === 'string' ? c.designator : null;
      return Object.assign({}, c, {
        ref: c.ref === undefined ? designator : c.ref,
        rot: c.rot === undefined ? (c.rotation === undefined ? null : c.rotation) : c.rot,
        padIds: Array.isArray(c.padIds) ? c.padIds : (cid && padsByComponent.has(cid) ? padsByComponent.get(cid) : []),
      });
    });
  }

  out.padGeometry = {
    normalized: true,
    padCount: pads.length,
    summaryCount: summaries.length,
    summaryTruncated: copper.padSummaryTruncated === true,
    summaryError: copper.padSummaryError || null,
    unmatchedSummaries: summaries.filter((s) => s && s.primitiveId && !rawPads.some((p) => p && p.id === s.primitiveId)).length,
    padsMissingBBox: pads.filter((p) => !p.bbox).length,
    padsThroughHole: pads.filter((p) => p.mount === 'through-hole').length,
    padsSmd: pads.filter((p) => p.mount === 'smd').length,
    padsMountUnknown: pads.filter((p) => p.mount === 'unknown').length,
    padsWithGetError: pads.filter((p) => p.getError).length,
    // 器件↔焊盘归属统计（P3.8b）：placement 的 native dump 适配会据此硬失败
    componentCount: Array.isArray(out.components) ? out.components.length : 0,
    componentsWithoutPads: Array.isArray(out.components)
      ? out.components.filter((c) => c && typeof c === 'object' && (!Array.isArray(c.padIds) || !c.padIds.length)).length
      : 0,
    padsWithoutComponent: pads.filter((p) => typeof p.componentId !== 'string' || !p.componentId).length,
  };
  delete out.padSummaryTruncated;
  delete out.padSummaryError;
  return out;
}

module.exports = {
  SHAPE_KINDS, HOLE_KINDS, PAD_SUMMARY_PAGE_LIMIT,
  normalizePad, normalizeCopper, parseHole, parseShape,
};
