'use strict';
/**
 * silkscreen.js — 把客户端丝印读回结果规范化成 exec/silkscreen.json。
 *
 * ## 2026-12-16 真实只读采样（lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程 p39-silkscreen）
 *
 * 权威接口（doc api 查询所得，不是记忆）：
 *   EPCB_LayerId.TOP_SILKSCREEN = 3、BOTTOM_SILKSCREEN = 4
 *   PCB_PrimitiveAttribute.getAll() → IPCB_PrimitiveAttribute
 *     getState_PrimitiveId / getParentPrimitiveId（**关联的父图元 ID**）/ getLayer /
 *     getX / getY / getKey / getValue / getKeyVisible / getValueVisible /
 *     getFontFamily / getFontSize / getLineWidth / getAlignMode / getRotation /
 *     getReverse / getMirror / getExpansion / getPrimitiveLock
 *   PCB_PrimitiveString.getAll() → IPCB_PrimitiveString（同上，但没有 parent/key/value，
 *     文本本体是 getState_Text）
 *   PCB_Primitive.findPrimitives({types:['String','Attribute'], layers:[3,4]})
 *     → 每项带 bbox{left,right,top,bottom} + componentId + designator（权威归属）
 *   PCB_Primitive.getPrimitivesBBox([id]) → {minX,minY,maxX,maxY}（bbox 回退）
 *
 * 实测样本（R1 = 0603 贴片，J1 = 自定义两脚通孔；板框 500×350mil）：
 *   pcb_PrimitiveString.getAll()      → 0 条（本工程没有独立文本图元）
 *   pcb_PrimitiveAttribute.getAll()   → 6 条，全部 layer=3
 *     每只器件 3 条：key='Footprint' / 'Designator' / 'Device'
 *     只有 Designator 的 valueVisible=true；Footprint/Device 的 valueVisible=false
 *       且 x=y=0、bbox 全 0 —— **存在但不打印**
 *   Designator(R1)：value='R1', fontSize=45, lineWidth=6, rotation=90, mirror=false,
 *     reverse=false, alignMode=3, x=150, y=175,
 *     getPrimitivesBBox → {minX:105, minY:175, maxX:150, maxY:216}
 *     findPrimitives 摘要 → {type:'Attribute', layerId:3, bbox:{left:105,right:150,top:216,bottom:175},
 *                            componentId:'9c355d9254f3db89', designator:'R1'}
 *   findPrimitives({types:['String']}) → total 0；{types:['Attribute']} → total 6；
 *     {layers:[3]} → total 12（另有 6 条 Polyline:3 = 封装丝印轮廓）；{layers:[4]} → total 0
 *
 * ## 四个必须记住的坑
 * 1. **位号丝印是 Attribute，不是 String。** 只查 `pcb_PrimitiveString` 会得到 0 条，
 *    看起来像"这块板没有丝印"。findPrimitives 的 type 名 `'Attribute'` / `'String'` 均有效
 *    （与 P3.8a 那个 `types:['Pad']` 静默返回 0 的坑不同，但同样必须实测确认）。
 * 2. **不可见属性必须剔除。** Footprint/Device 属性 valueVisible=false、坐标与 bbox 全 0，
 *    当成丝印参与重叠判定会凭空制造 (0,0) 处的互相重叠。
 * 3. **层号读不出来不等于"不是丝印"。** getter 报错或字段缺失时保留该条目并标
 *    `getError.layer` + `summary.itemsWithLayerUnknown`，由消费侧按"未获取"阻断；
 *    只有层号确实是数值且不在 3/4 时才当非丝印剔除。
 * 4. **归属有两条权威路径且实测一致**：Attribute 的 `getState_ParentPrimitiveId()`，
 *    以及 findPrimitives 摘要的 `componentId` + `designator`。
 *    **不用坐标邻近猜**；String 图元没有父图元字段，归属只能写 null。
 * 5. **fontSize / lineWidth 的 doc 只写"字号""线宽"没写单位**，实测 R1 的 fontSize=45、
 *    bbox 宽 45mil（rotation=90 时字高落在 X 方向），据此确认单位是 mil；
 *    仍按 mil 记录并在 schema 里写死 `units:'mil'`，不做换算。
 *
 * 拿不到的字段一律 null + getError，不估算、不填默认值。
 */

const SCHEMA = 'pcb-exec/silkscreen/1';
const SOURCE = 'PCB_PrimitiveAttribute.getAll + PCB_PrimitiveString.getAll + PCB_Primitive.findPrimitives';
const TOP_SILKSCREEN = 3;
const BOTTOM_SILKSCREEN = 4;
const SILK_LAYERS = new Set([TOP_SILKSCREEN, BOTTOM_SILKSCREEN]);
const SUMMARY_PAGE_LIMIT = 50;

function fin(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function errOf(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && typeof v.__error === 'string' ? v.__error : null;
}

function base(extra = {}) {
  return Object.assign({
    schema: SCHEMA,
    source: SOURCE,
    units: 'mil',
    coordinateSystem: 'cartesian-y-up',
    available: false,
    notAvailable: 'silkscreen',
    truncated: false,
    reason: null,
    summary: null,
    items: [],
  }, extra);
}

/** 摘要 bbox{left,right,top,bottom} → 本层统一用的 {x1,y1,x2,y2}（Cartesian，y1 是下边）。 */
function bboxFromSummary(b) {
  if (!b || typeof b !== 'object') return null;
  if (![b.left, b.right, b.top, b.bottom].every(fin)) return null;
  if (b.right <= b.left || b.top <= b.bottom) return null; // 退化 bbox（不可见属性就是 0,0,0,0）
  return { x1: b.left, y1: b.bottom, x2: b.right, y2: b.top, source: 'findPrimitives' };
}

function bboxFromPrimitiveBBox(b) {
  if (!b || typeof b !== 'object') return null;
  if (![b.minX, b.minY, b.maxX, b.maxY].every(fin)) return null;
  if (b.maxX <= b.minX || b.maxY <= b.minY) return null;
  return { x1: b.minX, y1: b.minY, x2: b.maxX, y2: b.maxY, source: 'getPrimitivesBBox' };
}

function normalizeItem(raw, opts) {
  const errors = {};
  const pick = (name) => {
    const v = raw[name];
    const e = errOf(v);
    if (e) { errors[name] = e; return null; }
    return v === undefined ? null : v;
  };

  const id = pick('id');
  const layerId = pick('layer');
  if (!fin(layerId) && !errors.layer) errors.layer = 'getState_Layer 未返回层号（无法判断顶/底丝印，也不得默认当顶层）';
  const summary = opts.summaryById.get(typeof id === 'string' ? id : '') || null;
  const bboxFallback = opts.bboxById.get(typeof id === 'string' ? id : '') || null;

  // 文本本体：Attribute 取 value（或 key），String 取 text
  const kind = raw.kind === 'string' ? 'string' : 'attribute';
  let text = null;
  if (kind === 'string') {
    text = pick('text');
  } else {
    const valueVisible = pick('valueVisible');
    const keyVisible = pick('keyVisible');
    const value = pick('value');
    const key = pick('key');
    if (valueVisible === true) text = value;
    else if (keyVisible === true) text = key;
    if (text === null && (typeof value === 'string' || typeof key === 'string')) text = value !== null ? value : key;
  }
  if (typeof text !== 'string') {
    errors.text = `文本本体未获取（${kind}）`;
    text = null;
  }

  // 归属：摘要的 designator 优先（客户端权威），其次 Designator 属性自身的 value。
  // String 图元没有父图元字段 → 归属只能是 null，不用坐标邻近猜。
  let ref = summary && typeof summary.designator === 'string' && summary.designator ? summary.designator : null;
  if (!ref && kind === 'attribute' && raw.key === 'Designator' && typeof raw.value === 'string') ref = raw.value;
  const componentId = (summary && typeof summary.componentId === 'string' && summary.componentId)
    || (typeof raw.parentPrimitiveId === 'string' && raw.parentPrimitiveId) || null;

  const bbox = bboxFromSummary(summary && summary.bbox) || bboxFromPrimitiveBBox(bboxFallback);
  if (!bbox) errors.bbox = 'findPrimitives 摘要与 getPrimitivesBBox 都没给出有效 bbox（退化或不可用）';

  const fontSize = pick('fontSize');
  if (!fin(fontSize)) errors.fontSize = `getState_FontSize 未返回数值（${JSON.stringify(fontSize)}）`;
  const lineWidth = pick('lineWidth');
  if (!fin(lineWidth)) errors.lineWidth = `getState_LineWidth 未返回数值（${JSON.stringify(lineWidth)}）`;
  const rotation = pick('rotation');
  if (!fin(rotation)) errors.rotation = `getState_Rotation 未返回数值（${JSON.stringify(rotation)}）`;

  const mirror = pick('mirror');
  return {
    id: typeof id === 'string' ? id : null,
    kind,
    text,
    ref,
    componentId,
    layerId: fin(layerId) ? layerId : null,
    layer: layerId === BOTTOM_SILKSCREEN ? 'bottom' : (layerId === TOP_SILKSCREEN ? 'top' : null),
    mirror: typeof mirror === 'boolean' ? mirror : null,
    // A007 沿用的旧字段名，值与 mirror 相同（不引入第二套语义）
    mirrored: typeof mirror === 'boolean' ? mirror : null,
    reverse: typeof raw.reverse === 'boolean' ? raw.reverse : null,
    heightMil: fin(fontSize) ? fontSize : null,
    lineWidthMil: fin(lineWidth) ? lineWidth : null,
    rotation: fin(rotation) ? rotation : null,
    alignMode: fin(raw.alignMode) ? raw.alignMode : null,
    x: fin(raw.x) ? raw.x : null,
    y: fin(raw.y) ? raw.y : null,
    bbox,
    // 客户端没有 pin1 / 极性的权威字段：如实写 null，A008 继续消费 design.json，不伪造
    pin1: null,
    polarity: null,
    key: kind === 'attribute' && typeof raw.key === 'string' ? raw.key : null,
    valueVisible: kind === 'attribute' && typeof raw.valueVisible === 'boolean' ? raw.valueVisible : null,
    getError: Object.keys(errors).length ? errors : null,
  };
}

/**
 * @param {*} payload 客户端 readback 的 silkscreen 分组原始结果
 * @param {{exportedAt?: string}} opts
 */
function normalize(payload, opts = {}) {
  const exportedAt = opts.exportedAt || new Date().toISOString();
  if (!payload || typeof payload !== 'object') {
    return base({ exportedAt, reason: '客户端未返回丝印读回结果（null/undefined 不得当作"没有丝印"）' });
  }
  if (payload.attributeError) {
    return base({ exportedAt, reason: `pcb_PrimitiveAttribute.getAll 失败：${payload.attributeError.code || 'UNKNOWN'} ${payload.attributeError.message || ''}` });
  }
  if (payload.stringError) {
    return base({ exportedAt, reason: `pcb_PrimitiveString.getAll 失败：${payload.stringError.code || 'UNKNOWN'} ${payload.stringError.message || ''}` });
  }
  if (payload.summaryTruncated === true) {
    return base({
      exportedAt,
      truncated: true,
      reason: `丝印摘要分页被截断（TRUNCATED，上限 ${SUMMARY_PAGE_LIMIT} 页）：bbox/归属不完整，不得当作可用`,
    });
  }

  const attributes = Array.isArray(payload.attributes) ? payload.attributes : [];
  const strings = Array.isArray(payload.strings) ? payload.strings : [];
  const summaries = Array.isArray(payload.summaries) ? payload.summaries : [];
  const summaryById = new Map();
  for (const s of summaries) if (s && typeof s === 'object' && typeof s.primitiveId === 'string') summaryById.set(s.primitiveId, s);
  const bboxById = new Map();
  for (const b of (Array.isArray(payload.silkBBoxes) ? payload.silkBBoxes : [])) {
    if (b && typeof b === 'object' && typeof b.id === 'string') bboxById.set(b.id, b.bbox);
  }

  let hidden = 0;
  let offLayer = 0;
  let layerUnknown = 0;
  const items = [];
  for (const raw of [...attributes, ...strings]) {
    if (!raw || typeof raw !== 'object') continue;
    // 不可见属性（Footprint/Device）不是丝印：坐标与 bbox 全 0，参与判定只会制造假重叠
    if (raw.kind !== 'string' && raw.valueVisible !== true && raw.keyVisible !== true) { hidden += 1; continue; }
    // 层号是数值但不在丝印层 → 确实不是丝印，剔除并计数。
    // 层号读不出来（getter 报错 / 缺失 / 非数值）→ **保留**为 item 并标 getError.layer，
    // 绝不静默丢弃：丢了就等于假装这块板没有该条丝印。
    if (fin(raw.layer)) {
      if (!SILK_LAYERS.has(raw.layer)) { offLayer += 1; continue; }
    } else {
      layerUnknown += 1;
    }
    items.push(normalizeItem(raw, { summaryById, bboxById }));
  }

  const summary = {
    itemCount: items.length,
    attributeCount: attributes.length,
    stringCount: strings.length,
    hiddenAttributeCount: hidden,
    offSilkLayerCount: offLayer,
    topItemCount: items.filter((i) => i.layer === 'top').length,
    bottomItemCount: items.filter((i) => i.layer === 'bottom').length,
    itemsMissingBBox: items.filter((i) => !i.bbox).length,
    itemsMissingText: items.filter((i) => !i.text).length,
    itemsMissingRef: items.filter((i) => !i.ref).length,
    itemsMissingLayer: items.filter((i) => i.layer === null).length,
    itemsWithLayerUnknown: layerUnknown,
    itemsWithGetError: items.filter((i) => i.getError).length,
    summaryCount: summaries.length,
    summaryError: payload.summaryError || null,
    summaryTruncated: payload.summaryTruncated === true,
  };

  return base({
    exportedAt,
    available: true,
    notAvailable: null,
    truncated: false,
    reason: null,
    summary,
    items,
  });
}

module.exports = {
  normalize, normalizeItem, SCHEMA, SOURCE, TOP_SILKSCREEN, BOTTOM_SILKSCREEN, SUMMARY_PAGE_LIMIT,
  bboxFromSummary, bboxFromPrimitiveBBox,
};
