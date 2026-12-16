'use strict';
/**
 * sch-texts.js — 把客户端原理图文本读回结果规范化成 exec/sch-texts.json。
 *
 * ## 2026-12-16 真机只读采样（lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程 p310-schtexts）
 *
 * 工程内容：A4 图页（图框 componentType='sheet'）+ 两只 0603 + 5 条自由文本
 * （普通 / 重叠 / 靠边 / 旋转 90° / 居中对齐）。全部数字都是实测原文。
 *
 * 权威接口（doc api 查询所得，不是记忆）：
 *   SCH_PrimitiveText.getAll() → Array<ISCH_PrimitiveText>（无入参、无分页）
 *     getState_PrimitiveId / getState_PrimitiveType('Text') / getState_X / getState_Y /
 *     getState_Content / getState_Rotation / getState_FontSize / getState_FontName /
 *     getState_TextColor / getState_Bold / getState_Italic / getState_UnderLine / getState_AlignMode
 *     —— **没有任何 bbox / width / height getter**
 *   SCH_Primitive.getPrimitivesBBox(primitiveIds) → ISCH_PrimitiveBBox {minX,minY,maxX,maxY}
 *     doc 明确：坐标单位为 **0.01inch（1 单位 = 10mil）**，与原理图图元坐标一致
 *   SCH_SourcePrimitiveText 只有 add / remove —— **Source 系读不到文本**，只能走 canvas 系
 *   SCH_PrimitiveComponent.getAll() → 图框图元的 getState_ComponentType() === 'sheet'
 *   DMT_Schematic.getSchematicPageInfo(pageUuid) → IDMT_SchematicPageItem
 *     .titleBlockData.Size/Width/Height（'A4' / 1170 / 825）
 *   DMT_Schematic.getAllSchematicPagesInfo() → 工程内所有图页（页面数量的权威来源）
 *
 * 实测样本（页面 1170×825 单位 = A4 横向 297×210mm）：
 *   { id:'fa317fc9a0fc245a', content:'P310 MID TEXT',  x:400,  y:500, rotation:0,  fontSize:20, alignMode:3,
 *     bbox:{minX:400,  maxY:520, maxX:527.4689788818359, minY:500} }        // 高 = fontSize = 20
 *   { id:'0a70557b7d022b1a', content:'P310 OVERLAP',   x:405,  y:502, ...  bbox:{405..533.478, 502..522} }  // 与上一条真实重叠
 *   { id:'330707b8606efbaf', content:'P310 EDGE TEXT', x:1150, y:800, ...  bbox:{1150..1294.996, 800..820} } // maxX 超出 1170 → 真实裁切
 *   { id:'ba320537863507ca', content:'P310 ROT90',     x:700,  y:300, rotation:90, bbox:{680..700, 300..402.196} } // bbox 已含旋转
 *   { id:'eb350e7cf204cdf3', content:'P310 CENTERED',  x:700,  y:600, alignMode:5, bbox:{628.964..771.036, 590..610} } // bbox 已含对齐
 *   图框：{ id:'ba4c29f3ab175a86', componentType:'sheet', x:0, y:0, bbox:{minX:0,minY:0,maxX:1170,maxY:825},
 *          otherProperty:{Size:'A4', Width:'1170', Height:'825', Border:'1'} }
 *   getSchematicPageInfo('d32538a3eadedf41').titleBlockData → Size 'A4' / Width 1170 / Height 825（与图框 bbox 一致）
 *
 * ## 五个必须记住的坑
 * 1. **canvas 系只读当前激活图页。** 激活的不是原理图页时 `getAll()` **静默返回 []**（实测：
 *    激活 PCB1 后 count=0），看起来像"这页没有文本"。P3.14：op 级 document.activate **不跨 invoke
 *    保持 canvas 激活**，所以 readback 的 schTexts 分组在 invoke 内自激活目标图页（openDocument+
 *    waitForDocumentReady+activateDocument，同 netlist 组），`activated` 取自**本次 invoke 内自激活
 *    成功**的事实；没有它，0 条一律判不可用，不写成"没有文本"。
 * 2. **getPrimitivesBBox 是多 id 取并集**，不是逐条：实测 [t1,t3] → {400..1294.996, 500..820}。
 *    逐条 bbox 必须一次传一个 id。
 * 3. **getPrimitivesBBox 返回 undefined 不是报错**：激活文档非原理图页、id 不存在、空数组
 *    三种情况都实测返回 undefined。undefined 必须记成"bbox 未获取"，绝不能当成 0 尺寸或跳过。
 * 4. **文本图元自己没有任何尺寸 getter**（只有 x/y/fontSize/rotation/alignMode）。
 *    宽高只能来自 getPrimitivesBBox；拿不到就记 null + getError，**不得按字数 × 字号估算**。
 * 5. **单位是 0.01inch，不是 mil**（PCB 侧才是 mil）。1 单位 = 10mil，A4 = 1170×825 单位。
 *    schema 里写死 `units:'0.01inch'` + `milPerUnit:10`，不做换算、不与 PCB 证据混用。
 *
 * 页面边界只认图框图元（componentType='sheet'）的真实 bbox：它同时给出原点与宽高。
 * `titleBlockData.Width/Height` 只有宽高没有原点，只作交叉校验；图框缺失时 page.rect 写 null
 * + reason，**不用 (0,0,W,H) 猜原点**。
 */

const SCHEMA = 'pcb-exec/sch-texts/1';
const SOURCE = 'SCH_PrimitiveText.getAll + SCH_Primitive.getPrimitivesBBox + SCH_PrimitiveComponent.getAll(componentType=sheet) + DMT_Schematic.getSchematicPageInfo/getAllSchematicPagesInfo';
const UNITS = '0.01inch';
const MIL_PER_UNIT = 10;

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
    units: UNITS,
    milPerUnit: MIL_PER_UNIT,
    coordinateSystem: 'cartesian-y-up',
    available: false,
    notAvailable: 'schTexts',
    truncated: false,
    reason: null,
    page: null,
    summary: null,
    items: [],
  }, extra);
}

/** ISCH_PrimitiveBBox {minX,minY,maxX,maxY} → 本层统一用的 {x1,y1,x2,y2}（Cartesian，y1 是下边）。 */
function bboxFromPrimitiveBBox(b) {
  if (!b || typeof b !== 'object') return null;
  if (![b.minX, b.minY, b.maxX, b.maxY].every(fin)) return null;
  if (b.maxX <= b.minX || b.maxY <= b.minY) return null; // 退化 bbox 不算可用
  return { x1: b.minX, y1: b.minY, x2: b.maxX, y2: b.maxY, source: 'SCH_Primitive.getPrimitivesBBox' };
}

function num(v) {
  if (fin(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** IDMT_SchematicPageItem.titleBlockData → {size,width,height,border}（值可能是字符串，实测 Width:'1170'）。 */
function titleBlockOf(info) {
  const tb = info && info.titleBlockData;
  if (!tb || typeof tb !== 'object') return null;
  const val = (k) => (tb[k] && typeof tb[k] === 'object' && 'value' in tb[k] ? tb[k].value : null);
  const size = val('Size') || val('Page Size');
  const width = num(val('Width'));
  const height = num(val('Height'));
  if (size === null && width === null && height === null) return null;
  return {
    size: typeof size === 'string' && size ? size : null,
    width,
    height,
    border: typeof val('Border') === 'string' ? val('Border') : null,
  };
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
  const content = pick('content');
  let text = typeof content === 'string' ? content : null;
  if (text === null) errors.content = `getState_Content 未返回文本（${JSON.stringify(content)}）`;

  const x = pick('x');
  if (!fin(x)) errors.x = `getState_X 未返回数值（${JSON.stringify(x)}）`;
  const y = pick('y');
  if (!fin(y)) errors.y = `getState_Y 未返回数值（${JSON.stringify(y)}）`;
  const fontSize = pick('fontSize');
  if (!fin(fontSize)) errors.fontSize = `getState_FontSize 未返回数值（${JSON.stringify(fontSize)}）`;
  const rotation = pick('rotation');
  if (!fin(rotation)) errors.rotation = `getState_Rotation 未返回数值（${JSON.stringify(rotation)}）`;

  const key = typeof id === 'string' ? id : '';
  const bb = opts.bboxById.get(key);
  let bbox = null;
  if (bb && bb.error) errors.bbox = `getPrimitivesBBox 失败：${bb.error.code || 'UNKNOWN'} ${bb.error.message || ''}`;
  else if (bb && bb.undefinedResult) errors.bbox = 'getPrimitivesBBox 返回 undefined（激活文档非原理图页 / id 不存在），bbox 未获取';
  else bbox = bboxFromPrimitiveBBox(bb && bb.bbox);
  if (!bbox && !errors.bbox) errors.bbox = 'getPrimitivesBBox 未给出有效 bbox（缺失或退化）';

  return {
    id: key || null,
    text,
    pageUuid: opts.pageUuid,
    x: fin(x) ? x : null,
    y: fin(y) ? y : null,
    // 字高：getState_FontSize，单位 0.01inch（实测 rotation=0 时 bbox 高度正好等于它）
    heightUnits: fin(fontSize) ? fontSize : null,
    rotation: fin(rotation) ? rotation : null,
    alignMode: fin(raw.alignMode) ? raw.alignMode : null,
    fontName: typeof raw.fontName === 'string' && raw.fontName ? raw.fontName : null,
    bbox,
    // 客户端没有"文本被裁切"的权威字段，也没有层级/可见性字段：如实 null，由 A003 用页面边界判
    clipped: null,
    getError: Object.keys(errors).length ? errors : null,
  };
}

/**
 * @param {*} payload 客户端 readback 的 schTexts 分组原始结果
 * @param {{exportedAt?: string}} opts
 */
function normalize(payload, opts = {}) {
  const exportedAt = opts.exportedAt || new Date().toISOString();
  if (!payload || typeof payload !== 'object') {
    return base({ exportedAt, reason: '客户端未返回原理图文本读回结果（null/undefined 不得当作"没有文本"）' });
  }
  if (payload.activated !== true) {
    return base({
      exportedAt,
      reason: '未确认已激活目标原理图页：SCH_PrimitiveText.getAll 只读当前激活图页，'
        + '激活的不是原理图页时会静默返回 0 条，空结果不可信',
    });
  }
  if (payload.textError) {
    return base({
      exportedAt,
      reason: `sch_PrimitiveText.getAll 失败：${payload.textError.code || 'UNKNOWN'} ${payload.textError.message || ''}`,
    });
  }

  const texts = Array.isArray(payload.texts) ? payload.texts : [];
  const bboxById = new Map();
  let bboxUndefinedCount = 0;
  for (const b of (Array.isArray(payload.bboxes) ? payload.bboxes : [])) {
    if (b && typeof b === 'object' && typeof b.id === 'string') {
      bboxById.set(b.id, b);
      if (b.undefinedResult === true) bboxUndefinedCount += 1;
    }
  }

  const pageUuid = typeof payload.pageUuid === 'string' && payload.pageUuid ? payload.pageUuid : null;
  const items = texts
    .filter((t) => t && typeof t === 'object')
    .map((t) => normalizeItem(t, { bboxById, pageUuid }));

  // 页面边界：只认 componentType='sheet' 图框的真实 bbox（含原点）
  const frames = Array.isArray(payload.sheetFrames) ? payload.sheetFrames : [];
  const usable = frames.filter((f) => f && bboxFromPrimitiveBBox(f.bbox));
  let rect = null;
  let rectSource = null;
  let rectReason = null;
  if (usable.length === 1) {
    rect = bboxFromPrimitiveBBox(usable[0].bbox);
    rectSource = "SCH_PrimitiveComponent.getAll(componentType='sheet') + SCH_Primitive.getPrimitivesBBox";
  } else if (usable.length > 1) {
    rectReason = `同一图页有 ${usable.length} 个 componentType='sheet' 图框且都有有效 bbox，页面边界不唯一`;
  } else if (frames.length) {
    rectReason = `找到 ${frames.length} 个 sheet 图框但都拿不到有效 bbox（undefined / 退化 / 报错）`;
  } else if (payload.sheetError) {
    rectReason = `sch_PrimitiveComponent.getAll 失败：${payload.sheetError.code || 'UNKNOWN'} ${payload.sheetError.message || ''}`;
  } else {
    rectReason = "未找到 componentType='sheet' 的图框图元；titleBlockData 只给宽高不给原点，不用 (0,0,W,H) 猜";
  }

  // titleBlockData 只作交叉校验（有宽高、无原点）
  const pageInfoRaw = payload.pageInfo && typeof payload.pageInfo === 'object' ? payload.pageInfo : null;
  const fromPagesInfo = pageUuid && Array.isArray(payload.pagesInfo)
    ? payload.pagesInfo.find((p) => p && p.uuid === pageUuid) || null
    : null;
  const titleBlock = titleBlockOf(pageInfoRaw) || titleBlockOf(fromPagesInfo);
  const sizeMismatch = !!(rect && titleBlock && fin(titleBlock.width) && fin(titleBlock.height)
    && (Math.abs((rect.x2 - rect.x1) - titleBlock.width) > 1 || Math.abs((rect.y2 - rect.y1) - titleBlock.height) > 1));

  const pageCount = Array.isArray(payload.pagesInfo) ? payload.pagesInfo.length : null;
  // 图页名以 DMT 的图页属性为准：op 层传来的 pageName 在"按原理图 uuid 激活首页"时
  // 实际是**原理图名**（selectDocument 的既有行为），不能当图页名写进证据。
  const pageName = (pageInfoRaw && typeof pageInfoRaw.name === 'string' && pageInfoRaw.name)
    || (fromPagesInfo && typeof fromPagesInfo.name === 'string' && fromPagesInfo.name)
    || (typeof payload.pageName === 'string' && payload.pageName ? payload.pageName : null);

  const page = {
    uuid: pageUuid,
    name: pageName || null,
    schematicUuid: typeof payload.schematicUuid === 'string' && payload.schematicUuid ? payload.schematicUuid : null,
    rect,
    rectSource,
    reason: rect ? null : rectReason,
    titleBlock,
    titleBlockSizeMismatch: sizeMismatch,
    pageInfoError: payload.pageInfoError || null,
    pagesInfoError: payload.pagesInfoError || null,
    sheetError: payload.sheetError || null,
    sheetFrameCount: frames.length,
    pageCount,
    // 本文件只覆盖被激活的那一页（canvas API 的硬限制）
    coveredPageCount: 1,
  };

  const summary = {
    itemCount: items.length,
    itemsMissingText: items.filter((i) => i.text === null).length,
    itemsMissingBBox: items.filter((i) => !i.bbox).length,
    itemsMissingCoord: items.filter((i) => i.x === null || i.y === null).length,
    itemsWithGetError: items.filter((i) => i.getError).length,
    bboxUndefinedCount,
    sheetFrameCount: frames.length,
    pageRectAvailable: !!rect,
    pageCount,
    coveredPageCount: 1,
    bboxError: payload.bboxError || null,
    textUndefined: payload.textUndefined === true,
  };

  return base({
    exportedAt,
    available: true,
    notAvailable: null,
    truncated: false,
    reason: null,
    page,
    summary,
    items,
  });
}

module.exports = {
  normalize, normalizeItem, SCHEMA, SOURCE, UNITS, MIL_PER_UNIT,
  bboxFromPrimitiveBBox, titleBlockOf,
};
