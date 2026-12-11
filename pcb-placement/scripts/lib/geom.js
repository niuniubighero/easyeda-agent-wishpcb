'use strict';
/**
 * geom.js — pcb-placement 的几何内核。
 *
 * 口径（与 pcb-plan.py 一致）：**按焊盘铜皮判，不按器件外廓判**。
 * 0402 的焊盘比本体伸得更远，客户端 DRC 比的也是铜。
 *
 * 单位：内部一律 **mm**。dump（mil）在入口换算，换算后不再出现 mil。
 */

const MM_PER_MIL = 0.0254;

const mil2mm = (v) => v * MM_PER_MIL;
const mm2mil = (v) => v / MM_PER_MIL;

/** 角度制旋转向量，逆时针为正（板坐标 y 向上）。 */
function rot(v, deg) {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c];
}

/** 矩形四角（中心 + 宽高 + 旋转角）。 */
function rectCorners(cx, cy, w, h, ang) {
  const hw = w / 2;
  const hh = h / 2;
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([dx, dy]) => {
    const [rx, ry] = rot([dx, dy], ang);
    return [cx + rx, cy + ry];
  });
}

/** 点集的轴对齐包围盒 {x1,y1,x2,y2}。空集返回 null。 */
function aabb(points) {
  if (!points.length) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const [x, y] of points) {
    if (x < x1) x1 = x;
    if (y > y2) y2 = y;
    if (x > x2) x2 = x;
    if (y < y1) y1 = y;
  }
  return { x1, y1, x2, y2 };
}

function rectsOverlap(a, b) {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
}

function pointInRect(x, y, r, grow = 0) {
  return x > r.x1 - grow && x < r.x2 + grow && y > r.y1 - grow && y < r.y2 + grow;
}

function pointInCircle(x, y, c, grow = 0) {
  const dx = x - c.cx;
  const dy = y - c.cy;
  const rr = c.r + grow;
  return dx * dx + dy * dy < rr * rr;
}

/** 形状统一成 {type:'rect',x1,y1,x2,y2} 或 {type:'circle',cx,cy,r}。 */
function normShape(g) {
  if (!g || typeof g !== 'object') return null;
  if (g.type === 'circle' || (g.r !== undefined && g.cx !== undefined)) {
    return { type: 'circle', cx: Number(g.cx), cy: Number(g.cy), r: Number(g.r) };
  }
  if (g.x1 !== undefined && g.x2 !== undefined) {
    return {
      type: 'rect',
      x1: Math.min(Number(g.x1), Number(g.x2)),
      y1: Math.min(Number(g.y1), Number(g.y2)),
      x2: Math.max(Number(g.x1), Number(g.x2)),
      y2: Math.max(Number(g.y1), Number(g.y2)),
    };
  }
  return null;
}

function pointInShape(x, y, shape, grow = 0) {
  if (!shape) return false;
  return shape.type === 'circle'
    ? pointInCircle(x, y, shape, grow)
    : pointInRect(x, y, shape, grow);
}

/** 点到形状边界的距离（内部为负）。用来判"贴板边"。 */
function distToShapeEdge(x, y, shape) {
  if (shape.type === 'circle') {
    return Math.hypot(x - shape.cx, y - shape.cy) - shape.r;
  }
  const dx = Math.min(Math.abs(x - shape.x1), Math.abs(shape.x2 - x));
  const dy = Math.min(Math.abs(y - shape.y1), Math.abs(shape.y2 - y));
  const inside = x > shape.x1 && x < shape.x2 && y > shape.y1 && y < shape.y2;
  if (!inside) return Math.hypot(dx, dy);
  return -Math.min(dx, dy);
}

/** 板边名 → 距离（正值=离该边多远）。 */
function distToEdge(box, shape, edge) {
  if (shape.type === 'circle') {
    // 圆板没有直边：按外接正方形的四条切线算，语义与矩形板一致
    const sq = {
      x1: shape.cx - shape.r, y1: shape.cy - shape.r,
      x2: shape.cx + shape.r, y2: shape.cy + shape.r,
    };
    return distToEdge(box, { type: 'rect', ...sq }, edge);
  }
  switch (edge) {
    case 'x1': return box.x1 - shape.x1;
    case 'x2': return shape.x2 - box.x2;
    case 'y1': return box.y1 - shape.y1;
    case 'y2': return shape.y2 - box.y2;
    default: return NaN;
  }
}

/** 确定性 PRNG（mulberry32）。同一个 seed 必须给出同一批候选。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = {
  MM_PER_MIL, mil2mm, mm2mil, rot, rectCorners, aabb, rectsOverlap,
  pointInRect, pointInCircle, normShape, pointInShape, distToShapeEdge, distToEdge,
  mulberry32,
};
