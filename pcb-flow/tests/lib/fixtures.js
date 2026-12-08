'use strict';
/**
 * fixtures.js — 合成测试输入。全部在临时目录里生成，绝不读写真实工程。
 *
 * 为什么不用真实工程快照：真实板子会继续改，快照一过期测试就变成"永远绿"
 * 或"永远红"，两种都不可信。合成 fixture 的每个违规都是我们亲手摆出来的，
 * 断言的是"这条规则还在不在"，不是"这块板子还对不对"。
 *
 * .epcb2 格式（实测自 easyeda-eprj3/scripts/lib/drc.js 的 pcbGeometry）：
 *   每行 `{head}||{body}|`，head.type 决定记录类型。
 *   坐标单位 mil，y 轴向上。
 *   器件本体 = FOOTPRINT 文档里 PART.BBOX 旋转后平移到 COMPONENT.x/y。
 *   焊盘 = FOOTPRINT 文档里的 PAD（centerX/centerY 是封装局部坐标）。
 */
const path = require('path');
const { write } = require('./harness');

const MIL_PER_MM = 1 / 0.0254;
const mm2mil = (v) => Math.round(v * MIL_PER_MM);

function rec(head, body) {
  return JSON.stringify(head) + '||' + (body && Object.keys(body).length ? JSON.stringify(body) : '') + '|';
}

/**
 * 生成最小 .epcb2 文本。
 *
 * @param {object} o
 * @param {{x1,y1,x2,y2}} [o.outline] 板框（mil）。省略则不写板框 → 触发"板框未读到"
 * @param {Array} [o.comps] 器件
 *   {ref, x, y, angle=0, layer=1|2, bbox:[x1,y1,x2,y2]（封装局部 mil）,
 *    pads:[{num, x, y, w, h, layer=1, hole=null}]（封装局部 mil）}
 * @param {Array} [o.tracks] 走线 {x1,y1,x2,y2,width,layer,net}
 */
function epcb2({ outline = null, comps = [], tracks = [] } = {}) {
  const L = [];
  let t = 1;

  L.push(rec({ type: 'DOCHEAD', ticket: t++ }, {
    docType: 'PCB', client: 'fixture', uuid: 'pcbdoc', updateTime: 1, version: '1', editVersion: '2.3.0', user: {},
  }));
  L.push(rec({ type: 'CANVAS', ticket: t++, id: 'CANVAS' }, { originX: 0, originY: 0, yAxisDirection: 'up' }));

  if (outline) {
    // 扁平 path：pathToPoints 会跳过字符串标记，两两配对成点
    const { x1, y1, x2, y2 } = outline;
    L.push(rec({ type: 'POLY', ticket: t++, id: 'outline' }, {
      groupId: 0, netName: '', layerId: 11, width: 10,
      path: [x1, y1, 'L', x2, y1, 'L', x2, y2, 'L', x1, y2, 'L', x1, y1],
      locked: false, zIndex: 5, polyType: 'BOARD_OUTLINE',
    }));
  }

  // PCB 文档段：板框 + 全部 COMPONENT + 全部 ATTR + 走线。
  // 注意顺序：所有 COMPONENT/ATTR 必须留在 PCB 文档内，之后才开 FOOTPRINT 文档。
  // 早期版本把每个器件的 FOOTPRINT 文档紧跟其 ATTR 之后，结果第二个器件的
  // COMPONENT 落进了上一个 FOOTPRINT 文档里，pcbGeometry 只解析出 1 个 footprint。
  for (const c of comps) {
    const compId = `comp_${c.ref}`;
    const fpUuid = `fp_${c.ref}`;
    L.push(rec({ type: 'COMPONENT', ticket: t++, id: compId }, {
      partitionId: '', groupId: 0, layerId: c.layer === 2 ? 2 : 1,
      x: c.x, y: c.y, angle: c.angle || 0, locked: false, zIndex: -1,
    }));
    L.push(rec({ type: 'ATTR', ticket: t++, id: `attr_d_${c.ref}` }, {
      key: 'Designator', parentId: compId, value: c.ref,
    }));
    L.push(rec({ type: 'ATTR', ticket: t++, id: `attr_f_${c.ref}` }, {
      key: 'Footprint', parentId: compId, value: fpUuid,
    }));
  }

  for (const tr of tracks) {
    L.push(rec({ type: 'LINE', ticket: t++, id: `line_${t}` }, {
      netName: tr.net || '', layerId: tr.layer === 2 ? 2 : 1,
      startX: tr.x1, startY: tr.y1, endX: tr.x2, endY: tr.y2, width: tr.width || 10,
    }));
  }

  // FOOTPRINT 文档段：每个器件一个独立文档
  for (const c of comps) {
    const fpUuid = `fp_${c.ref}`;
    L.push(rec({ type: 'DOCHEAD', ticket: t++ }, {
      docType: 'FOOTPRINT', client: 'fixture', uuid: fpUuid, updateTime: 1, version: '1', editVersion: '2.3.0', user: {},
    }));
    const bb = c.bbox || [-20, -20, 20, 20];
    L.push(rec({ type: 'PART', ticket: t++, id: `part_${c.ref}` }, { BBOX: bb, title: '' }));
    for (const p of c.pads || []) {
      L.push(rec({ type: 'PAD', ticket: t++, id: `pad_${c.ref}_${p.num}` }, {
        groupId: 0, netName: '', layerId: p.layer === 2 ? 2 : 1, num: String(p.num),
        centerX: p.x, centerY: p.y, padAngle: 0,
        hole: p.hole === undefined ? null : p.hole,
        defaultPad: { padType: 'RECT', width: p.w || 20, height: p.h || 20, radius: 0 },
        padOffsetX: 0, padOffsetY: 0, relativeAngle: 0, plated: true, padType: 'NORMAL',
        locked: false, zIndex: 7,
      }));
    }
  }

  return L.join('\n') + '\n';
}

/** 常用板框：w×h 毫米，左下角在原点。 */
function board(wmm, hmm) {
  return { x1: 0, y1: 0, x2: mm2mil(wmm), y2: mm2mil(hmm) };
}

/**
 * 摆一个矩形器件。x/y/bbox 用 mil。
 * pads 缺省给一个居中焊盘（会留在本体内，不会误触 M003）。
 */
function comp(ref, { x, y, w = 40, h = 40, angle = 0, layer = 1, pads = null } = {}) {
  return {
    ref, x, y, angle, layer,
    bbox: [-w / 2, -h / 2, w / 2, h / 2],
    pads: pads || [{ num: 1, x: 0, y: 0, w: Math.min(20, w / 2), h: Math.min(20, h / 2) }],
  };
}

/** 写一个 .epcb2 文件。 */
function writePcb(dir, name, spec) {
  const f = path.join(dir, name);
  write(f, epcb2(spec));
  return f;
}

// ---------------------------------------------------------------- req.json
/**
 * 能通过 req.js check 的需求（8 项必填齐全）。
 * 改任何一项都能造出对应的"必填缺失"用例。
 */
function goodReq(over = {}) {
  const base = {
    name: 'fixture-board',
    function: 'ESP32-S3 采集板',
    power: { input: 'USB-C 5V', rails: ['3V3', '5V'], current_mA: 500 },
    interfaces: ['USB-C'],
    mcu: 'ESP32-S3',
    board: { width: 45, height: 30, layers: 2 },
    package: '0603',
    constraints: { differential: [], crystal: '40MHz' },
    cost: { target_usd: 8, quantity: 10 },
    environment: { temp_c: [-20, 70] },
    output: { schematic_only: false },
    recipes: [],
    usage: { scenario: '手持桌面，插 USB 线供电与调试', breadboard_pitch_mil: null, operator: '工程师', cable_exit: 'right' },
    enclosure: { has_enclosure: false, openings: [], wall_thickness_mm: null, board_edge_exposed: true },
    assembly: { who: '工厂回流', reflow_sides: 'double', order_constraints: [], fixation: '螺丝孔' },
    mechanical: {
      max_size_mm: { w: 45, h: 30 },
      max_height_mm: { front: 3, back: 1 },
      board_thickness_mm: 1.6,
      mounting_holes: [],
      keepouts: [],
    },
    interfaces_detail: [{
      name: 'USB-C', kind: 'connector', pluggable: true, plug_direction: 'right',
      edge: 'right', overhang_mm: 0.8, finger_space_mm: 8, cable_exit: 'right', note: '',
    }],
  };
  return { ...base, ...over };
}

/** 挖掉若干必填字段，造"必填缺失"用例。 */
function reqMissing(keys) {
  const r = goodReq();
  for (const k of keys) {
    const parts = k.split('.');
    let cur = r;
    for (let i = 0; i < parts.length - 1; i += 1) cur = cur[parts[i]];
    if (parts.length === 1) delete r[k];
    else cur[parts[parts.length - 1]] = null;
  }
  return r;
}

// ---------------------------------------------------------------- selection.lock.json
/**
 * 能通过 select.js check 的冻结锁。
 * items 的字段就是布局层 mech.js 读的尺寸来源 —— 改这里就是在造 M00x 违规。
 */
function goodLock(over = {}) {
  const base = {
    frozen: true,
    frozen_at: '2026-01-01 00:00:00 +08:00',
    source_req: 'req.json',
    max_size_mm: { w: 45, h: 30 },
    max_height_mm: { front: 3, back: 1 },
    board_thickness_mm: 1.6,
    reflow_sides: 'double',
    items: [{
      ref: 'J1', lcsc: 'C2906290', role: 'connector', critical: true, pluggable: true,
      mpn: 'TYPE-C 16P CB1.6 073', package: 'SMD', mount: '沉板', side: 'front',
      body_mm: { l: 11.58, w: 8.3 }, height_mm: 2.56, overhang_mm: 0.8,
      plug_direction: 'right', source: 'datasheet',
      // 关键件必须带快照时间（select.js 的 CRITICAL_REQUIRED）
      snapshot: '2026-01-01 00:00:00 +08:00',
      price: {
        lowest: 0.2641, moq: 5, stockStatus: '充足',
        snapshot: '2026-01-01 00:00:00 +08:00',
        tiers: [], tiersComplete: false, stockQty: null,
      },
    }],
  };
  return { ...base, ...over };
}

/** 往锁里加一个器件。 */
function withItem(lock, item) {
  return { ...lock, items: [...(lock.items || []), item] };
}

// ---------------------------------------------------------------- 假上游脚本
/**
 * 造一套可控 exit code 的假上游脚本（req/select/mech/review）。
 *
 * 为什么需要：pcb-flow 的职责是"阶段判断 + 交接物完整性"，不是领域规则。
 * 用假脚本才能把上游的领域结论固定住，专测编排逻辑 —— 否则上游一改判据，
 * flow 的测试就跟着红，分不清是谁坏了。
 * exit code 由环境变量控制（flow 的 runGate 继承 process.env）：
 *   FAKE_REQ_EXIT / FAKE_SELECT_EXIT / FAKE_MECH_EXIT / FAKE_REVIEW_EXIT
 * 传 null 表示"脚本不存在"，用来测 F013。
 */
function fakeScripts(dir, { req = 0, select = 0, mech = 0, review = 0, absent = [] } = {}) {
  const mk = (name, exitVar, dflt, payload) => {
    if (absent.includes(name)) return;
    const body = [
      "'use strict';",
      `const code = process.env.${exitVar} === undefined ? ${dflt} : Number(process.env.${exitVar});`,
      `process.stdout.write(JSON.stringify(${JSON.stringify(payload)}) + '\\n');`,
      'process.exit(code);',
    ].join('\n');
    write(path.join(dir, name), body);
  };
  mk('req.js', 'FAKE_REQ_EXIT', req, { ready: true, missing: [], ask: [], defaults: [], notes: [] });
  mk('select.js', 'FAKE_SELECT_EXIT', select, { ok: true, blockers: [], warnings: [] });
  mk('mech.js', 'FAKE_MECH_EXIT', mech, { ok: true, findings: [], errors: [], warns: [] });
  mk('review.js', 'FAKE_REVIEW_EXIT', review, { ok: true, findings: [] });
  return dir;
}

module.exports = {
  MIL_PER_MM, mm2mil, epcb2, board, comp, writePcb,
  goodReq, reqMissing, goodLock, withItem, fakeScripts,
};
