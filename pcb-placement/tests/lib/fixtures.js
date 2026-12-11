'use strict';
/**
 * fixtures.js — pcb-placement 的合成测试输入。
 *
 * 全部在临时目录生成，绝不读写真实工程。每个违规都是手工摆出来的：
 * 断言的是"这条规则还在不在"，不是"某块板子还对不对"。
 *
 * 单位：dump 用 mil（与客户端读出的一致），constraints / place 用 mm。
 */

const MIL = 0.0254;
const mm = (v) => v * MIL;

function pad(id, number, net, x, y, w, h, extra = {}) {
  return {
    id, net, layer: extra.layer || 1, number: String(number),
    x, y, rot: extra.rot || 0, pad: ['RECT', w, h, 0], hole: extra.hole || null,
  };
}

/**
 * @param {Array} comps [{ref, layer, x, y, rot, pads:[padObj]}]
 */
function dump(comps) {
  const components = [];
  const pads = {};
  for (const c of comps) {
    const ids = [];
    for (const p of c.pads) {
      pads[p.id] = { ...p, layer: p.layer || c.layer };
      ids.push(p.id);
    }
    components.push({
      ref: c.ref, layer: c.layer, x: c.x, y: c.y, rot: c.rot || 0,
      footprint: { name: c.footprint || `FP_${c.ref}` }, pads: ids,
    });
  }
  return { units: 'mil', components, pads };
}

/** 板框 1600×1200 mil（40.64×30.48 mm）。 */
function boardOutline() {
  return { type: 'rect', x1: 0, y1: 0, x2: mm(1600), y2: mm(1200) };
}

/** 绕 (cx,cy) 一圈障碍焊盘。skipAngles 里的方向不摆。 */
function ringPads(ref, cx, cy, dist, size, net, skipAngles = []) {
  const out = [];
  for (const deg of [0, 45, 90, 135, 180, 225, 270, 315]) {
    if (skipAngles.includes(deg)) continue;
    const a = (deg * Math.PI) / 180;
    out.push(pad(
      `${ref}_r${deg}`, `${out.length + 1}`, net,
      cx + Math.cos(a) * dist, cy + Math.sin(a) * dist, size, size,
    ));
  }
  return out;
}

/**
 * 标准场景：
 *   U1  顶面可动，1 个焊盘，7 个方向被 U2 的环形焊盘堵死（留 +x 缺口）→ free=1
 *   U2  顶面可动，环形障碍
 *   U9  顶面可动，环形障碍（把 J2 的焊盘 8 向全堵）
 *   J2  顶面，L0 at_fixed 冻结（屏接口）→ 提案必须被拒
 *   U3  底面，L0 side_fixed=bottom（气体传感器）
 *   SW1 顶面，L0 edge_fixed=x1（按键）
 *   J1  底面，L0 opening_outward=y1（Type-C）
 */
function scene() {
  const comps = [
    { ref: 'U1', layer: 1, x: 800, y: 600, pads: [pad('u1_1', 1, 'SIG', 800, 600, 20, 20)] },
    { ref: 'U2', layer: 1, x: 800, y: 600, pads: ringPads('u2', 800, 600, 55, 20, 'GND', [0]) },
    { ref: 'U9', layer: 1, x: 200, y: 200, pads: ringPads('u9', 200, 200, 55, 20, 'GND', []) },
    { ref: 'J2', layer: 1, x: 200, y: 200, pads: [pad('j2_1', 1, 'LCD', 200, 200, 20, 20)] },
    { ref: 'U3', layer: 2, x: 1200, y: 900, pads: [pad('u3_1', 1, 'SENS', 1200, 900, 30, 30, { layer: 2 })] },
    { ref: 'SW1', layer: 1, x: 60, y: 600, pads: [pad('sw1_1', 1, 'KEY', 60, 600, 30, 30)] },
    { ref: 'J1', layer: 2, x: 800, y: 40, pads: [pad('j1_1', 1, 'VBUS', 800, 40, 40, 30, { layer: 2 })] },
  ];
  return dump(comps);
}

function place() {
  return {
    U1: [mm(800), mm(600), 0, 'top'],
    U2: [mm(800), mm(600), 0, 'top'],
    U9: [mm(200), mm(200), 0, 'top'],
    J2: [mm(200), mm(200), 0, 'top'],
    U3: [mm(1200), mm(900), 0, 'bottom'],
    SW1: [mm(60), mm(600), 0, 'top'],
    J1: [mm(800), mm(40), 0, 'bottom'],
  };
}

function constraints(over = {}) {
  const c = {
    schema: 'pcb-placement/constraints/1',
    unit: 'mm',
    board: { outline: boardOutline(), thickness_mm: 1.6, edge_clear_mm: 0.3 },
    expected_categories: ['display_connector', 'sensor', 'button', 'external_port'],
    levels: {
      L0: [
        { id: 'mate-J2', kind: 'at_fixed', ref: 'J2', x: mm(200), y: mm(200), rot: 0, tolerance_mm: 0.1, category: 'display_connector', source: 'req.mechanical.screen.mate', confirmed_by: 'user@2026-12-11', why: '屏接口必须在正面且位置由屏决定' },
        { id: 'sensor-back', kind: 'side_fixed', ref: 'U3', side: 'bottom', category: 'sensor', source: 'req.mechanical.keepouts[1]', confirmed_by: 'user@2026-12-11', why: '气体传感器必须在背面' },
        { id: 'button-edge', kind: 'edge_fixed', ref: 'SW1', edge: 'x1', max_offset_mm: 1.5, category: 'button', source: 'req.mechanical.buttons', confirmed_by: 'user@2026-12-11', why: '按键必须在板边' },
        { id: 'typec-out', kind: 'opening_outward', ref: 'J1', edge: 'y1', max_offset_mm: 1.5, rot_allowed: [0, 180], category: 'external_port', source: 'req.mechanical.keepouts[0]', confirmed_by: 'user@2026-12-11', why: 'Type-C 在凹槽且开口对外' },
      ],
      L1: [],
      L2: [
        { id: 'clear', kind: 'clear', mm: 0.16 },
        { id: 'probe', kind: 'probe', mm: 1.0 },
        { id: 'long-net', kind: 'long_net', mm: 40 },
        { id: 'density-cell', kind: 'density_cell', mm: 5 },
      ],
      L3: [
        { id: 'grid', kind: 'grid', mm: 0.5 },
        { id: 'align-tol', kind: 'align_tol', mm: 0.1 },
      ],
    },
    unparsed: [],
  };
  return { ...c, ...over };
}

/** 最小 req.json：文本 keepout + 屏 mate + 安装孔 + 限高。 */
function req() {
  return {
    name: 'fixture',
    mechanical: {
      max_size_mm: { d: 51.3 },
      max_height_mm: { front: 1.7, back: 10.5 },
      board_thickness_mm: 1.6,
      mounting_holes: [{ x: 41.2, y: 41.2, d: 2.2 }],
      keepouts: [
        'Type-C 沉板 U 形槽：x 21.03~30.27、y 0~5.70 mm，槽内禁任何器件与走线。',
        '背面电池仓 26.3×20.5：背面禁任何器件。',
      ],
      screen: {
        mate: { ref: 'J2', center: { x: 41.5, y: 34.65 }, rotation_deg: 0, tolerance_mm: 2 },
      },
    },
  };
}

module.exports = { MIL, mm, pad, dump, boardOutline, ringPads, scene, place, constraints, req };
