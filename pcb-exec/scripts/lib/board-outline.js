'use strict';
/**
 * board-outline.js — 把客户端板框层读回结果规范化成 exec/board-outline.json。
 *
 * ## 2026-12-15 真实只读采样（lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程）
 *
 * 权威接口（doc api 查询所得，不是记忆）：
 *   EPCB_LayerId.BOARD_OUTLINE = 11
 *   PCB_Primitive.findPrimitives({layers:[11], limit:1..1000}) →
 *     { items: IPCB_PrimitiveSummary[], hasMore, nextCursor?, total? }
 *     至少要给一个过滤条件，否则 INVALID_PARAM；bbox 单位为 mil。
 *   PCB_PrimitivePolyline.get(id) → getState_PrimitiveType() / getState_Layer() /
 *     getState_LineWidth() / getState_Polygon().getSource()
 *   TPCB_PolygonSourceArray 模式：L / ARC / CARC / C / R / CIRCLE；
 *     R = `R x y width height rot round`（x,y 为左上点）；CIRCLE = `CIRCLE cx cy radius`
 *
 * 实测样本（500×350mil 矩形板）：
 *   findPrimitives 摘要：{primitiveId:"06bf6d5071462681", type:"Region", layerId:11,
 *                        net:"", bbox:{left:-5,right:505,top:355,bottom:-5}, locked:false}
 *   Polyline.get 展开：primitiveType="Polyline", layer=11, lineWidth=10,
 *                     polygonSource=["R",0,350,500,350,0,0]
 *   → 板框矩形 x 0..500、y 0..350（与焊盘/导线同一 Cartesian Y-up 坐标系）
 *   → bbox 比板框各大 5mil，正好是 lineWidth/2，可用来交叉校验
 *
 * 三个必须记住的坑：
 *   1. findPrimitives 把板框摘要的 type 报成 "Region"，但 pcb_PrimitiveRegion.get(id)
 *      返回空数组、getAll() 也是空 —— 真正能取到几何的是 **Polyline** 的 getter。
 *   2. IPCB_Polygon.discretize() 在本版本返回 "Not implemented"，getCenter() 抛 TypeError，
 *      所以拿不到离散点，只能读 polygonSource 原样。
 *   3. TPCB_PolygonSourceArray 文档声明用 SVG 坐标系（Y 向下），而图元位置/bbox 用
 *      Cartesian（Y 向上）。本模块只在「单个 R 模式 + rot=0 + round=0」时推导矩形，
 *      并强制与 bbox 内缩 lineWidth/2 交叉校验；对不上就判不可用，绝不猜。
 */

const SCHEMA = 'pcb-exec/board-outline/1';
const SOURCE = 'PCB_Primitive.findPrimitives + PCB_PrimitivePolyline.getState_Polygon';
const BOARD_OUTLINE_LAYER = 11;
const TOL = 0.01; // mil

function fin(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function rectOk(r) {
  return !!r && fin(r.x1) && fin(r.y1) && fin(r.x2) && fin(r.y2) && r.x2 > r.x1 && r.y2 > r.y1;
}

function base(extra = {}) {
  return Object.assign({
    schema: SCHEMA,
    source: SOURCE,
    units: 'mil',
    coordinateSystem: 'cartesian-y-up',
    layerId: BOARD_OUTLINE_LAYER,
    available: false,
    notAvailable: 'boardOutline',
    outline: null,
    outlineDerivation: null,
    bbox: null,
    lineWidth: null,
    primitives: [],
    reason: null,
  }, extra);
}

/** R 模式：`R x y width height rot round`，x,y 为左上点（Cartesian Y-up 下 y 是上边）。 */
function rectFromRMode(src) {
  if (!Array.isArray(src) || src.length !== 7 || src[0] !== 'R') return null;
  const [, x, y, w, h, rot, round] = src;
  if (![x, y, w, h, rot, round].every(fin)) return null;
  if (rot !== 0 || round !== 0 || w <= 0 || h <= 0) return null;
  return { x1: x, y1: y - h, x2: x + w, y2: y };
}

/** bbox（含线宽）内缩 lineWidth/2 → 板框路径中心线矩形。 */
function rectFromBBox(bbox, lineWidth) {
  if (!bbox || ![bbox.left, bbox.right, bbox.top, bbox.bottom].every(fin)) return null;
  const half = fin(lineWidth) ? lineWidth / 2 : 0;
  const r = { x1: bbox.left + half, y1: bbox.bottom + half, x2: bbox.right - half, y2: bbox.top - half };
  return rectOk(r) ? r : null;
}

function sameRect(a, b) {
  return Math.abs(a.x1 - b.x1) <= TOL && Math.abs(a.y1 - b.y1) <= TOL
    && Math.abs(a.x2 - b.x2) <= TOL && Math.abs(a.y2 - b.y2) <= TOL;
}

/**
 * @param {*} payload 客户端 readback 的 boardOutline 分组原始结果
 * @param {{exportedAt?:string}} opts
 */
function normalize(payload, opts = {}) {
  const exportedAt = opts.exportedAt || new Date().toISOString();
  if (!payload || typeof payload !== 'object') {
    return base({ exportedAt, reason: '客户端未返回板框读回结果（null/undefined 不得当作板框可用）' });
  }
  const primitives = Array.isArray(payload.primitives) ? payload.primitives : [];
  const invalidIndexes = [];
  const recorded = primitives.map((p, idx) => {
    // 非法元素（null / undefined / 非对象）必须安全记录成字段 null，
    // 绝不因为读属性而崩溃，也绝不当作可用几何。
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      invalidIndexes.push(idx);
      return {
        primitiveId: null, summaryType: null, primitiveType: null, layerId: null,
        net: null, locked: null, lineWidth: null, bbox: null, polygonSource: null, getError: null,
      };
    }
    return {
      primitiveId: p.primitiveId === undefined ? null : p.primitiveId,
      summaryType: p.summaryType === undefined ? null : p.summaryType,
      primitiveType: p.primitiveType === undefined ? null : p.primitiveType,
      layerId: p.layerId === undefined ? null : p.layerId,
      net: p.net === undefined ? null : p.net,
      locked: p.locked === undefined ? null : p.locked,
      lineWidth: fin(p.lineWidth) ? p.lineWidth : null,
      bbox: p.bbox || null,
      polygonSource: Array.isArray(p.polygonSource) ? p.polygonSource : null,
      getError: p.getError || null,
    };
  });

  if (payload.findError) {
    return base({ exportedAt, primitives: recorded, reason: `板框层查询失败：${payload.findError.code || 'UNKNOWN'} ${payload.findError.message || ''}` });
  }
  if (payload.truncated === true) {
    return base({
      exportedAt, primitives: recorded,
      reason: `板框层分页被截断（TRUNCATED）：已读 ${payload.pagesRead === undefined ? '未知' : payload.pagesRead} 页、上限 ${payload.pageLimit === undefined ? '未知' : payload.pageLimit} 页仍 hasMore=true，板框几何不完整，不得当作可用`,
    });
  }
  if (invalidIndexes.length) {
    return base({
      exportedAt, primitives: recorded,
      reason: `板框图元列表含非法元素（下标 ${invalidIndexes.join(', ')}：null/undefined/非对象），已安全记录为 null，不得当作可用几何`,
    });
  }
  if (!recorded.length) {
    return base({ exportedAt, reason: `板框层（layerId=${payload.layerId === undefined ? BOARD_OUTLINE_LAYER : payload.layerId}）没有读到任何图元` });
  }
  if (recorded.length > 1) {
    return base({ exportedAt, primitives: recorded, reason: `板框层有 ${recorded.length} 个图元，组合板框尚未支持；不得取其中一个当整板板框` });
  }

  const p = recorded[0];
  if (p.getError) {
    return base({ exportedAt, primitives: recorded, bbox: p.bbox, lineWidth: p.lineWidth, reason: `板框图元几何读取失败：${typeof p.getError === 'string' ? p.getError : `${p.getError.code || ''} ${p.getError.message || ''}`}` });
  }
  if (!Array.isArray(p.polygonSource)) {
    return base({ exportedAt, primitives: recorded, bbox: p.bbox, lineWidth: p.lineWidth, reason: '板框图元没有 polygonSource（getState_Polygon 不可用），不得用 bbox 冒充板框' });
  }

  const fromSource = rectFromRMode(p.polygonSource);
  const fromBBox = rectFromBBox(p.bbox, p.lineWidth);
  if (!fromSource) {
    return base({
      exportedAt, primitives: recorded, bbox: p.bbox, lineWidth: p.lineWidth,
      reason: `板框多边形模式 ${JSON.stringify(p.polygonSource[0])} 暂不支持矩形推导（只支持单个 R 模式且 rot=0/round=0）；原始几何已保留`,
    });
  }
  if (!fromBBox) {
    return base({ exportedAt, primitives: recorded, bbox: p.bbox, lineWidth: p.lineWidth, reason: '板框 bbox 缺失或非法，无法交叉校验推导矩形' });
  }
  if (!sameRect(fromSource, fromBBox)) {
    return base({
      exportedAt, primitives: recorded, bbox: p.bbox, lineWidth: p.lineWidth,
      reason: `polygonSource 推导矩形 (${fromSource.x1},${fromSource.y1})-(${fromSource.x2},${fromSource.y2}) 与 bbox 内缩 lineWidth/2 结果 (${fromBBox.x1},${fromBBox.y1})-(${fromBBox.x2},${fromBBox.y2}) 不一致，坐标系或线宽存疑，不猜`,
    });
  }

  return base({
    exportedAt,
    available: true,
    notAvailable: null,
    outline: fromSource,
    outlineDerivation: 'R-mode-rect-crosschecked-with-bbox-inset-half-lineWidth',
    bbox: p.bbox,
    lineWidth: p.lineWidth,
    primitives: recorded,
    reason: null,
  });
}

module.exports = { normalize, SCHEMA, SOURCE, BOARD_OUTLINE_LAYER, rectFromRMode, rectFromBBox, rectOk };
