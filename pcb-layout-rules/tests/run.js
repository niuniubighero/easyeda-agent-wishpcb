'use strict';
/**
 * pcb-layout-rules（mech.js）回归测试。
 *
 * 这一层是 12-04 返工 8 轮的直接防线：物理世界规则（板边、Z 向、单双面、插拔包络、
 * 沉板结构、装配顺序）必须由脚本判，不靠"我觉得没问题"。
 *
 * 每个用例只改基准板的一处，摆出那条规则要抓的物理事实，再断言对应 M 码出现。
 * 基准板（base）必须 exit 0 —— 否则后面的"抓到了"可能只是噪声。
 */
const path = require('path');
const H = require('../../pcb-flow/tests/lib/harness');
const F = require('../../pcb-flow/tests/lib/fixtures');

const MECH = H.skillScript('pcb-layout-rules', 'mech.js');
const ELECTRICAL = H.skillScript('pcb-layout-rules', 'electrical.js');
const AESTHETICS = H.skillScript('pcb-layout-rules', 'aesthetics.js');
const s = new H.Suite('pcb-layout-rules');

const BW = 40; // 板宽 mm（长宽比 1.33 < 1.5，避开 M012 干扰）
const BH = 30;
const BX2 = F.mm2mil(BW);
const BY2 = F.mm2mil(BH);

/** 基准板：40×30，J1 沉板跨右板边、唇口外伸、焊盘在板上。 */
function baseSpec(extraComps = []) {
  return {
    outline: F.board(BW, BH),
    comps: [
      F.comp('J1', {
        x: BX2, y: BY2 / 2, w: 456, h: 327,
        pads: [{ num: 1, x: -150, y: 0, w: 40, h: 40 }],
      }),
      ...extraComps,
    ],
  };
}

function baseLock(over = {}) { return F.goodLock(over); }

/** 跑一次 mech check。spec/lock/layout/evidence 都可覆盖。 */
function check({ spec, lock, layout, native, evidence } = {}) {
  const d = H.mkTmp('mech');
  try {
    const pcb = F.writePcb(d, 'x.epcb2', spec || baseSpec());
    const lockFile = path.join(d, 'selection.lock.json');
    H.write(lockFile, lock || baseLock());
    const args = ['check', '--pcb', pcb, '--lock', lockFile, '--json'];
    if (layout) {
      const lf = path.join(d, 'layout.json');
      H.write(lf, layout);
      args.push('--layout', lf);
    }
    if (native) args.push('--native');
    if (evidence) {
      // evidence 的键按 run 目录相对路径给（如 'exec/mech-measurements.json'）
      const rd = path.join(d, 'run');
      for (const [rel, content] of Object.entries(evidence)) H.write(path.join(rd, rel), content);
      args.push('--evidence', rd);
    }
    return H.run(MECH, args);
  } finally { H.rmrf(d); }
}

// ---------------------------------------------------------------- 基准
s.test('基准板必须干净（exit 0）—— 否则后续断言不可信', () => {
  const r = check();
  H.code(r, 0, `基准板不该有任何阻断，实际: ${r.json && r.json.findings.map((f) => f.code).join(',')}`);
  H.eq(r.json.findings.length, 0, '基准板不该有任何 finding');
});

s.test('finding 必须带 constraint_level：机械项是 L0，M012 是 L3', () => {
  const r = check({ spec: { outline: F.board(50, 40), comps: [] } });
  H.code(r, 1, '超上限必须非零退出');
  const m001 = r.json.findings.find((f) => f.code === 'M001');
  H.ok(!!m001, '应报 M001');
  H.eq(m001.constraint_level, 'L0', 'M001 是 L0 冻结约束 —— 违反即候选作废，不问人');
  // M012 是唯一的美观项
  const rules = H.run(MECH, ['rules']);
  H.code(rules, 0, 'rules 命令应成功');
  H.ok(/M012\s+warn\s+L3/.test(rules.stdout), `rules 输出里 M012 应标 L3，实际:\n${rules.stdout}`);
  H.ok(/M001\s+error\s+L0/.test(rules.stdout), 'rules 输出里 M001 应标 L0');
});

s.test('板框读不到 + 锁里有关键件 → 只能报 M010，不得凭空判几何', () => {
  const r = check({ spec: { outline: null, comps: [] } });
  H.code(r, 1, '锁里的关键件在 PCB 上找不到，必须拦');
  const codes = r.json.findings.map((f) => f.code);
  H.eq(codes.join(','), 'M010', `没有板框时不该判 M001/M002/M003 等几何规则，实际: ${codes.join(',')}`);
});

s.test('板框读不到 + 空锁 → 无 finding（没有证据就不该编造违规）', () => {
  const r = check({ spec: { outline: null, comps: [] }, lock: { ...baseLock(), items: [] } });
  H.eq(r.json.findings.length, 0, '没有板框也没有器件时不该凭空报违规');
});

// ---------------------------------------------------------------- M001 / M002 / M003
s.test('M001：板框超需求上限 → 阻断', () => {
  const r = check({ spec: { outline: F.board(50, 40), comps: [] } });
  H.code(r, 1, '超上限必须非零退出');
  H.hasCode(r.json.findings, 'M001', '应报板框超上限', 'error');
});

s.test('M001：板框正好等于上限 → 放行（不许"稍微超一点"，但也不许误伤）', () => {
  const r = check({ spec: { outline: F.board(45, 30), comps: [] } });
  H.noCode(r.json.findings, 'M001', '等于上限不该报');
});

s.test('M002：非沉板器件本体超板框 → 阻断', () => {
  const r = check({
    spec: baseSpec([F.comp('U1', { x: BX2 + 100, y: 400, w: 100, h: 100 })]),
    lock: F.withItem(baseLock(), {
      ref: 'U1', lcsc: 'C1', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
      mount: '贴片', side: 'front', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.code(r, 1, '本体出板必须拦');
  H.hasCode(r.json.findings, 'M002', '应报本体超板框', 'error');
});

s.test('M002：沉板连接器本体跨板边 → 不报 M002（交给 M007 判）', () => {
  const r = check();
  H.noCode(r.json.findings, 'M002', '沉板唇口本来就该伸出板边');
});

s.test('M003：焊盘距板边不足 20mil → 阻断', () => {
  const r = check({
    spec: {
      outline: F.board(BW, BH),
      comps: [F.comp('R1', { x: 15, y: 400, w: 40, h: 40, pads: [{ num: 1, x: 0, y: 0, w: 20, h: 20 }] })],
    },
    lock: F.withItem(baseLock(), {
      ref: 'R1', lcsc: 'C2', role: 'passive', critical: false, mpn: 'R', package: '0603',
      side: 'front', source: 'datasheet', snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.code(r, 1, '焊盘骑板边必须拦');
  H.hasCode(r.json.findings, 'M003', '应报焊盘板边间距不足', 'error');
});

s.test('M003：焊盘完全出板 → 阻断（12-04 的盲区，接口件也不许跳过）', () => {
  const r = check({
    spec: {
      outline: F.board(BW, BH),
      comps: [F.comp('J2', { x: BX2 + 60, y: 400, w: 200, h: 100, pads: [{ num: 1, x: 0, y: 0, w: 40, h: 40 }] })],
    },
    lock: F.withItem(baseLock(), {
      ref: 'J2', lcsc: 'C3', role: 'connector', critical: false, pluggable: true,
      mpn: 'X', package: 'SMD', mount: '贴板', side: 'front', height_mm: 1,
      overhang_mm: 1, plug_direction: 'right', source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.hasCode(r.json.findings, 'M003', '焊盘出板必须报 M003', 'error');
});

// ---------------------------------------------------------------- M004
s.test('M004：器件高度超正面限高 → 阻断', () => {
  const lock = baseLock();
  lock.items[0].height_mm = 5; // 正面限高 3mm
  const r = check({ lock });
  H.code(r, 1, '超限高必须拦');
  H.hasCode(r.json.findings, 'M004', '应报超限高', 'error');
});

s.test('M004：同面 XY 重叠（叠放）→ 阻断', () => {
  const r = check({
    spec: baseSpec([F.comp('U2', { x: BX2 - 200, y: BY2 / 2, w: 300, h: 300 })]),
    lock: F.withItem(baseLock(), {
      ref: 'U2', lcsc: 'C4', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
      mount: '贴片', side: 'front', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.code(r, 1, '同面叠放是物理干涉');
  H.hasCode(r.json.findings, 'M004', '应报同面叠放', 'error');
});

// ---------------------------------------------------------------- M005
s.test('M005：单面回流但背面有件 → 阻断', () => {
  const r = check({
    spec: baseSpec([F.comp('U3', { x: 400, y: 400, w: 100, h: 100, layer: 2 })]),
    lock: F.withItem(baseLock({ reflow_sides: '单面' }), {
      ref: 'U3', lcsc: 'C5', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
      mount: '贴片', side: 'back', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.code(r, 1, '单面回流背面放件必须拦');
  H.hasCode(r.json.findings, 'M005', '应报双面违规', 'error');
});

s.test('M005：锁声明 side 与 PCB 实际面不一致（交接漂移）→ 阻断', () => {
  const lock = baseLock();
  lock.items[0].side = 'back'; // PCB 上 J1 在正面
  const r = check({ lock });
  H.code(r, 1, '锁与布局不一致必须拦');
  H.hasCode(r.json.findings, 'M005', '应报 side 漂移', 'error');
});

s.test('M005：插拔件投影区另一面被占（12-04 的 SD 卡座死锁）→ 阻断', () => {
  const r = check({
    spec: baseSpec([F.comp('SD1', { x: BX2 - 100, y: BY2 / 2, w: 300, h: 300, layer: 2 })]),
    lock: F.withItem(baseLock(), {
      ref: 'SD1', lcsc: 'C6', role: 'socket', critical: false, mpn: 'X', package: 'SMD',
      mount: '贴片', side: 'back', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.hasCode(r.json.findings, 'M005', '插拔件投影区两面都不许有件', 'error');
});

// ---------------------------------------------------------------- M006
s.test('M006：插拔包络（线缆出线方向）被占 → 阻断', () => {
  // J1 沉板：rect.x2 = BX2 + 228；包络 = x2 .. x2 + overhang(0.8mm≈31.5mil)
  const r = check({
    spec: baseSpec([F.comp('U4', { x: BX2 + 228 + 15, y: BY2 / 2, w: 40, h: 40 })]),
    lock: F.withItem(baseLock(), {
      ref: 'U4', lcsc: 'C7', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
      mount: '贴片', side: 'front', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.hasCode(r.json.findings, 'M006', '包络区放件必须拦', 'error');
});

s.test('M006：包络区外（板内）放件不该误报包络冲突', () => {
  const r = check({
    spec: baseSpec([F.comp('U4', { x: BX2 - 500, y: 400, w: 40, h: 40 })]),
    lock: F.withItem(baseLock(), {
      ref: 'U4', lcsc: 'C7', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
      mount: '贴片', side: 'front', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.noCode(r.json.findings, 'M006', '不在包络里不该报');
});

s.test('M006：手指空间被更高的件挡住 → 阻断', () => {
  const lock = F.withItem(baseLock(), {
    ref: 'U5', lcsc: 'C8', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
    mount: '贴片', side: 'front', height_mm: 6, source: 'datasheet',
    snapshot: '2026-01-01 00:00:00 +08:00',
  });
  lock.items[0].finger_space_mm = 8;
  lock.max_height_mm = { front: 10, back: 1 };
  const r = check({
    spec: baseSpec([F.comp('U5', { x: BX2 - 260, y: BY2 / 2, w: 60, h: 60 })]),
    lock,
  });
  H.hasCode(r.json.findings, 'M006', '手指空间被挡必须拦', 'error');
});

// ---------------------------------------------------------------- M007
s.test('M007：沉板连接器完全在板内（唇口没伸出板边）→ 阻断', () => {
  const r = check({
    spec: {
      outline: F.board(BW, BH),
      comps: [F.comp('J1', { x: 600, y: 600, w: 456, h: 327, pads: [{ num: 1, x: 0, y: 0, w: 40, h: 40 }] })],
    },
  });
  H.code(r, 1, '唇口不外伸 = 插头插不进');
  const f = H.hasCode(r.json.findings, 'M007', '应报沉板结构错误', 'error');
  H.ok(/唇口/.test(f.msg), `消息应点明唇口，实际: ${f.msg}`);
});

s.test('M007：沉板连接器 XY 区域内有件（壳体夹板两面）→ 阻断', () => {
  const r = check({
    spec: baseSpec([F.comp('U6', { x: BX2 - 60, y: BY2 / 2, w: 80, h: 80, layer: 2 })]),
    lock: F.withItem(baseLock(), {
      ref: 'U6', lcsc: 'C9', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
      mount: '贴片', side: 'back', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
  });
  H.hasCode(r.json.findings, 'M007', '连接器 XY 区域内两面都不许有件', 'error');
});

// ---------------------------------------------------------------- M008
s.test('M008：禁布区被器件占用 → 阻断', () => {
  const r = check({
    spec: baseSpec([F.comp('U7', { x: 300, y: 300, w: 100, h: 100 })]),
    lock: F.withItem(baseLock(), {
      ref: 'U7', lcsc: 'C10', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
      mount: '贴片', side: 'front', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
    layout: { keepouts: [{ name: '天线净空', x1: 200, y1: 200, x2: 500, y2: 500, side: 'front' }] },
  });
  H.code(r, 1, '禁布区放件必须拦');
  H.hasCode(r.json.findings, 'M008', '应报禁布区被占', 'error');
});

s.test('M008：禁布区内走铜 → 阻断', () => {
  const spec = baseSpec();
  spec.tracks = [{ x1: 220, y1: 300, x2: 480, y2: 300, width: 10, layer: 1, net: 'GND' }];
  const r = check({
    spec,
    layout: { keepouts: [{ name: '天线净空', x1: 200, y1: 200, x2: 500, y2: 500, side: 'front' }] },
  });
  H.hasCode(r.json.findings, 'M008', '天线区走铜必须拦', 'error');
});

s.test('M008：禁布区限定 side=back，正面件不该误报', () => {
  const r = check({
    spec: baseSpec([F.comp('U8', { x: 300, y: 300, w: 100, h: 100 })]),
    lock: F.withItem(baseLock(), {
      ref: 'U8', lcsc: 'C11', role: 'ic', critical: false, mpn: 'X', package: 'SOP',
      mount: '贴片', side: 'front', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
    layout: { keepouts: [{ name: '背面凸台', x1: 200, y1: 200, x2: 500, y2: 500, side: 'back' }] },
  });
  H.noCode(r.json.findings, 'M008', '禁布区只管背面时，正面件不该误报');
});

// ---------------------------------------------------------------- M009
s.test('M009：1.6mm 板配 CB0.8 沉板型号 → 阻断（选型报废级）', () => {
  const lock = baseLock();
  lock.items[0].mpn = 'TYPE-C 16P CB0.8 073';
  const r = check({ lock });
  H.code(r, 1, '板厚与型号不匹配必须拦');
  H.hasCode(r.json.findings, 'M009', '应报板厚不匹配', 'error');
});

s.test('M009：0.8mm 板配 CB1.6 → 阻断', () => {
  const lock = baseLock({ board_thickness_mm: 0.8 });
  const r = check({ lock });
  H.hasCode(r.json.findings, 'M009', '卡槽比板厚插不紧', 'error');
});

// ---------------------------------------------------------------- M010
s.test('M010：关键件在锁里但 PCB 上找不到 → 阻断', () => {
  const r = check({
    spec: { outline: F.board(BW, BH), comps: [] },
  });
  H.code(r, 1, '关键件缺失必须拦');
  H.hasCode(r.json.findings, 'M010', '应报关键件找不到', 'error');
});

s.test('M010：关键件在锁里没有高度 → 阻断', () => {
  const lock = baseLock();
  delete lock.items[0].height_mm;
  const r = check({ lock });
  H.hasCode(r.json.findings, 'M010', '关键件缺高度必须拦', 'error');
});

// ---------------------------------------------------------------- M011
s.test('M011：装配顺序提到 PCB 上不存在的件 → 阻断', () => {
  const r = check({ layout: { assembly_order: [{ ref: 'J99', when: '最后手焊' }] } });
  H.hasCode(r.json.findings, 'M011', '位号对不上必须拦', 'error');
});

s.test('M011：通孔件标"最后手焊"但要求单面回流 → 阻断', () => {
  const spec = baseSpec([F.comp('J3', {
    x: 400, y: 400, w: 200, h: 100,
    pads: [{ num: 1, x: 0, y: 0, w: 40, h: 40, hole: 20 }],
  })]);
  const r = check({
    spec,
    lock: F.withItem(baseLock({ reflow_sides: '单面' }), {
      ref: 'J3', lcsc: 'C12', role: 'connector', critical: false, mpn: 'X', package: 'THT',
      mount: '插件', side: 'front', height_mm: 1, source: 'datasheet',
      snapshot: '2026-01-01 00:00:00 +08:00',
    }),
    layout: { assembly_order: [{ ref: 'J3', when: '最后手焊' }] },
  });
  H.hasCode(r.json.findings, 'M011', '通孔件过不了单面回流', 'error');
});

// ---------------------------------------------------------------- M012
s.test('M012：长条板的连接器不在长边 → 警告', () => {
  const r = check({
    spec: {
      outline: F.board(60, 20), // 长宽比 3
      comps: [F.comp('J1', { x: 1000, y: 400, w: 456, h: 327, pads: [{ num: 1, x: 0, y: 0, w: 40, h: 40 }] })],
    },
    lock: baseLock({ max_size_mm: { w: 60, h: 20 } }),
  });
  H.hasCode(r.json.findings, 'M012', '长条板接口位置不当', 'warn');
});

s.test('M012：连接器在长边上 → 不报', () => {
  const r = check({
    spec: {
      outline: F.board(60, 20),
      comps: [F.comp('J1', { x: 1000, y: 30, w: 456, h: 327, pads: [{ num: 1, x: 0, y: 0, w: 40, h: 40 }] })],
    },
    lock: baseLock({ max_size_mm: { w: 60, h: 20 } }),
  });
  H.noCode(r.json.findings, 'M012', '在长边上不该报');
});

// ---------------------------------------------------------------- CLI
s.test('CLI：缺参数 → exit 2', () => {
  const r = H.run(MECH, ['check']);
  H.code(r, 2, '用法错应 exit 2');
});

s.test('CLI：rules / explain 正常', () => {
  H.code(H.run(MECH, ['rules']), 0, 'rules 应成功');
  const e = H.run(MECH, ['explain', 'M007']);
  H.code(e, 0, 'explain 应成功');
  H.ok(/沉板/.test(e.stdout), 'explain M007 应讲沉板');
  H.code(H.run(MECH, ['explain', 'M999']), 2, '未知检查项应 exit 2');
});

// ---------------------------------------------------------------- M013–M016
s.test('M013：native 模式缺插拔实测包络 → 阻断', () => {
  const r = check({ native: true });
  H.hasCode(r.json.findings, 'M013', '插拔件缺实测数据必须拦', 'error');
});

s.test('M013：实测外伸与冻结值不一致 → 阻断', () => {
  const r = check({
    native: true,
    layout: { measurements: { plug_envelopes: [{ ref: 'J1', overhang_mm: 1.8, board_edge_clearance_mm: 0.5 }] } },
  });
  H.hasCode(r.json.findings, 'M013', '外伸量漂移必须拦', 'error');
});

s.test('M013：实测一致 → 不报', () => {
  const r = check({
    native: true,
    layout: { measurements: { plug_envelopes: [{ ref: 'J1', overhang_mm: 0.8, board_edge_clearance_mm: 0.5 }] } },
  });
  H.noCode(r.json.findings, 'M013', '实测一致不该报');
});

s.test('M014：时钟约束缺实测路径 → 阻断', () => {
  const r = check({ layout: { clocks: [{ net: 'CLK_40M', max_length_mil: 800, reference_layer: 'GND' }] } });
  H.hasCode(r.json.findings, 'M014', '缺时钟测量不得通过', 'error');
});

s.test('M014：时钟路径超长 → 阻断', () => {
  const r = check({ layout: { clocks: [{ net: 'CLK_40M', max_length_mil: 800, reference_layer: 'GND' }], measurements: { clock_paths: [{ net: 'CLK_40M', length_mil: 900, reference_layer: 'GND', ground_pad_refs: [] }] } } });
  H.hasCode(r.json.findings, 'M014', '超长必须拦', 'error');
});

s.test('M015：天线净空区被器件占用 → 阻断', () => {
  const r = check({
    spec: baseSpec([F.comp('ANT1', { x: 100, y: 100, w: 80, h: 80 })]),
    layout: { keepouts: [{ name: 'antenna', kind: 'antenna', x1: 0, y1: 0, x2: 200, y2: 200 }] },
  });
  H.hasCode(r.json.findings, 'M015', '天线净空侵入必须拦', 'error');
});

s.test('M016：电源策略缺测量 → 阻断', () => {
  const r = check({ layout: { power_requirements: [{ name: 'VCC', max_loop_area_mm2: 20 }] } });
  H.hasCode(r.json.findings, 'M016', '缺电源测量不得通过', 'error');
});

s.test('M016：电源回路面积超限 → 阻断', () => {
  const r = check({ layout: { power_requirements: [{ name: 'VCC', max_loop_area_mm2: 20 }], measurements: { power: [{ name: 'VCC', loop_area_mm2: 35 }] } } });
  H.hasCode(r.json.findings, 'M016', '回路面积超限必须拦', 'error');
});

// ---------------------------------------------------------------- electrical / aesthetics
function makeRun(files) {
  const d = H.mkTmp('evidence');
  for (const [rel, content] of Object.entries(files)) H.write(path.join(d, rel), content);
  return d;
}

/**
 * route-result 合格样本 —— 逐字段抄自 2026-12-15 真实只读采样：
 * 已布通的合成工程里 getCalculatingRatlineStatus() = 'active'，
 * getRatlines({}) = { items: [], hasMore: false, total: 0 }。
 */
function goodRouteResult(over = {}) {
  return Object.assign({
    schema: 'pcb-exec/route/2',
    strategy: 'manual-assisted',
    status: 'completed',
    jobId: null,
    unroutedCount: 0,
    unroutedCountSource: 'total',
    ratlineCalculatingStatus: 'active',
    ratlinePages: 1,
    ratlineTotal: 0,
    ratlineAccumulated: 0,
    ratlineHasMore: false,
    ratlineTruncated: false,
    ratlineNets: [],
    ratlines: [],
    reason: null,
    note: '飞线计算 active，getRatlines 完整翻页后权威计数为 0，人工/辅助布线视为完成',
  }, over);
}

/** 真实未布通样本：两只 0603 已摆放无铜，LINK/RETURN 各一条飞线，total=2。 */
function unroutedRouteResult(over = {}) {
  return goodRouteResult(Object.assign({
    status: 'manual-required',
    unroutedCount: 2,
    ratlineTotal: 2,
    ratlineAccumulated: 2,
    ratlineNets: ['LINK', 'RETURN'],
    ratlines: [
      { primitiveId: 'ratf9ff5b1523137722e7ce30b208f745605fe8', net: 'LINK', startId: 'f9ff5b1523137722e7', endId: 'ce30b208f745605fe8', start: { x: 179.66000000000003, y: 150 }, end: { x: 320.34, y: 150 }, length: 140.67999999999998, locked: false },
      { primitiveId: 'ratf9ff5b1523137722e8ce30b208f745605fe7', net: 'RETURN', startId: 'f9ff5b1523137722e8', endId: 'ce30b208f745605fe7', start: { x: 120.33999999999999, y: 150 }, end: { x: 379.66, y: 150 }, length: 259.32000000000005, locked: false },
    ],
    note: '仍有 2 条飞线（来源：total）；manual-required 不是完成',
  }, over));
}

/**
 * 真实采样形状的 SMD 焊盘记录（P3.8a 起 copper.json 的 pads 必带 mount / shape* / hole* 等字段）。
 * E010 对 mount 缺失或 unknown 的焊盘一律阻断，所以电气/美观 fixture 都要带上真实字段。
 * 数值抄自 2026-12-15 真机采样（0603：RECT 31.8×34，hole=null，metallization=true）。
 */
function smdPad(id, net, x, y, over = {}) {
  return Object.assign({
    id, net, layer: 1, number: '1', x, y, rotation: 0,
    padShape: ['RECT', 31.8, 34, 0], shapeKind: 'RECT', shapeWidth: 31.8, shapeHeight: 34, shapeRound: 0,
    shapeSupported: true, hole: null, mount: 'smd', holeType: null, holeDiameter: null,
    holeLength: null, holeCornerRadius: null, holeOffsetX: 0, holeOffsetY: 0, holeRotation: 0,
    metallization: true, padType: 0, specialPad: [], locked: false,
    bbox: { left: x - 16, right: x + 16, top: y + 17, bottom: y - 17, source: 'findPrimitives:ComponentPad' },
    designator: 'R1', componentId: 'comp-1', getError: null,
  }, over);
}

function goodElectricalFiles(over = {}) {
  return Object.assign({
    'exec/sch-drc.json': { result: [] },
    'exec/pcb-drc.json': { result: { violations: [], complete: true } },
    'exec/route-result.json': goodRouteResult(),
    'exec/netlist-diff.json': { diff: [] },
    'exec/design-rules.json': { viaAnnularMinMil: 5 },
    'exec/copper.json': {
      counts: { lines: 1, arcs: 0, vias: 0, pads: 2, components: 0, pours: 0, poured: 0 },
      lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 0, startY: 0, endX: 10, endY: 0, width: 10 }],
      arcs: [], vias: [], pads: [smdPad('P1', 'N1', 0, 0), smdPad('P2', 'N1', 10, 0)],
      components: [], pours: [], poured: [],
    },
    'exec/pour.json': { borders: [], poured: [] },
  }, over);
}

function runElectrical(files, extraArgs = []) {
  const d = makeRun(files);
  try {
    return H.run(ELECTRICAL, ['check', '--evidence', d, '--json', ...extraArgs]);
  } finally { H.rmrf(d); }
}

s.test('electrical：完整合格证据 → exit 0', () => {
  const r = runElectrical(goodElectricalFiles());
  H.code(r, 0, `合格电气证据不该阻断：${JSON.stringify(r.json && r.json.findings)}`);
});

s.test('electrical：缺证据 → E002 阻断', () => {
  const r = runElectrical({});
  H.code(r, 1, '缺证据必须阻断');
  H.hasCode(r.json.findings, 'E002', '应报 PCB DRC 证据缺失', 'error');
});

s.test('electrical：PCB DRC INCOMPLETE_RESULT → E002', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/pcb-drc.json': { result: { code: 'INCOMPLETE_RESULT', violations: [] } } }));
  H.hasCode(r.json.findings, 'E002', '不完整 DRC 不得视为通过', 'error');
});

// ---- P3.12：SCH DRC verbose 违例数组（布尔不可解析必须 fail-closed）
s.test('electrical：SCH DRC verbose 0 error → E001 通过', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/sch-drc.json': { result: { violations: [], warnings: [], complete: true, raw: [] } } }));
  H.noCode(r.json.findings, 'E001', 'verbose 空违例应通过');
});

s.test('electrical：SCH DRC verbose 有 error → E001 阻断', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/sch-drc.json': { result: { violations: [{ type: 'error', rule: 'CHECKSHORT' }], warnings: [], complete: true } } }));
  H.hasCode(r.json.findings, 'E001', '有 error 必须阻断', 'error');
});

s.test('electrical：SCH DRC 布尔 true 不得当通过 → E001 格式不可解析', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/sch-drc.json': { result: true } }));
  const f = H.hasCode(r.json.findings, 'E001', '布尔 true 必须 fail-closed', 'error');
  H.ok(/无法解析/.test(f.msg), `应报格式不可解析，实际「${f.msg}」`);
});

s.test('electrical：SCH DRC 布尔 false → E001 阻断', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/sch-drc.json': { result: false } }));
  H.hasCode(r.json.findings, 'E001', '布尔 false 必须阻断', 'error');
});

s.test('electrical：SCH DRC 缺文件 → E001 阻断', () => {
  const files = goodElectricalFiles();
  delete files['exec/sch-drc.json'];
  const r = runElectrical(files);
  H.hasCode(r.json.findings, 'E001', '缺 sch-drc 必须阻断', 'error');
});

s.test('electrical：SCH DRC INCOMPLETE_RESULT → E001 阻断', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/sch-drc.json': { result: { code: 'INCOMPLETE_RESULT', violations: [] } } }));
  H.hasCode(r.json.findings, 'E001', '不完整 SCH DRC 不得视为通过', 'error');
});

s.test('electrical：SCH DRC warning 默认不阻断、strictWarnings 时阻断', () => {
  const warn = { violations: [], warnings: [{ type: 'warn', rule: 'CHECKFLOATPIN' }], complete: true };
  const a = runElectrical(goodElectricalFiles({ 'exec/sch-drc.json': { result: warn } }));
  H.noCode(a.json.findings, 'E001', '默认 warning 不阻断');
  const b = runElectrical(goodElectricalFiles({ 'exec/sch-drc.json': { result: warn } }), ['--strict-warnings']);
  H.hasCode(b.json.findings, 'E001', 'strictWarnings 时 warning 阻断', 'error');
});

// ---- P3.13：E004 网表差异（单侧空 fail-closed）
s.test('electrical：netlist-diff 空数组 → E004 通过', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/netlist-diff.json': { diff: [] } }));
  H.noCode(r.json.findings, 'E004', '两侧一致应通过');
});

s.test('electrical：netlist-diff 有差异 → E004 阻断', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/netlist-diff.json': { diff: [{ type: 'NET', object: 'N1', net1: ['U1.1'], net2: [] }] } }));
  H.hasCode(r.json.findings, 'E004', '有差异必须阻断', 'error');
});

s.test('electrical：netlist-diff diff=null（单侧空）→ E004 fail-closed', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/netlist-diff.json': { diff: null, sideEmpty: true } }));
  H.hasCode(r.json.findings, 'E004', '单侧空不得当 diff=0 通过', 'error');
});

s.test('electrical：缺 netlist-diff.json → E004 阻断', () => {
  const files = goodElectricalFiles();
  delete files['exec/netlist-diff.json'];
  const r = runElectrical(files);
  H.hasCode(r.json.findings, 'E004', '缺网表差异证据必须阻断', 'error');
});

s.test('electrical：未布线 manual-required → E003', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/route-result.json': { status: 'manual-required', unroutedCount: 3 } }));
  H.hasCode(r.json.findings, 'E003', '人工未完成不得放行', 'error');
});

// ---- P3.4：E003 消费真实飞线证据（采样自 lceda-pro 4.1.128 的合成工程）
s.test('electrical：真实未布通 route-result（total=2）→ E003，并带上飞线数', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/route-result.json': unroutedRouteResult() }));
  H.code(r, 1, '真实 manual-required 必须阻断');
  const f = H.hasCode(r.json.findings, 'E003', '应报 E003', 'error');
  H.ok(/2/.test(f.msg), 'E003 消息应带真实飞线数 2');
});

s.test('electrical：真实已布通 route-result（items 空 + total 0 + active）→ E003 不报', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/route-result.json': goodRouteResult() }));
  H.code(r, 0, `真实完成态不该阻断：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'E003', '不应报 E003');
});

s.test('electrical：status=completed 但飞线计算 inactive → E003（0 飞线不可信）', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/route-result.json': goodRouteResult({ ratlineCalculatingStatus: 'inactive' }) }));
  H.code(r, 1, '飞线没在算就不能信 0');
  H.hasCode(r.json.findings, 'E003', '应报 E003', 'error');
});

s.test('electrical：status=completed 但缺飞线计算状态字段 → E003', () => {
  const route = goodRouteResult();
  delete route.ratlineCalculatingStatus;
  const r = runElectrical(goodElectricalFiles({ 'exec/route-result.json': route }));
  H.code(r, 1, '老 schema 的 completed 缺少飞线证据，不得放行');
  H.hasCode(r.json.findings, 'E003', '应报 E003', 'error');
});

s.test('electrical：status=completed 但飞线分页被截断 → E003', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/route-result.json': goodRouteResult({ ratlineTruncated: true, ratlineHasMore: true }) }));
  H.code(r, 1, '翻页没走完的计数不完整');
  H.hasCode(r.json.findings, 'E003', '应报 E003', 'error');
});

s.test('electrical：status=completed 但 unroutedCount 不是数值 → E003', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/route-result.json': goodRouteResult({ unroutedCount: null }) }));
  H.code(r, 1, 'null 不得当作 0');
  H.hasCode(r.json.findings, 'E003', '应报 E003', 'error');
});

s.test('electrical：status=unknown（飞线无法解析）→ E003', () => {
  const r = runElectrical(goodElectricalFiles({
    'exec/route-result.json': goodRouteResult({ status: 'unknown', unroutedCount: null, unroutedCountSource: null, reason: '飞线分页被截断且没读到任何条目，无法判定' }),
  }));
  H.code(r, 1, 'unknown 必须阻断');
  H.hasCode(r.json.findings, 'E003', '应报 E003', 'error');
});

s.test('electrical：status=completed 但缺计数来源 → E003', () => {
  const route = goodRouteResult();
  delete route.unroutedCountSource;
  const r = runElectrical(goodElectricalFiles({ 'exec/route-result.json': route }));
  H.code(r, 1, '没有计数来源的 completed 不可信');
  H.hasCode(r.json.findings, 'E003', '应报 E003', 'error');
});

s.test('electrical：网表差异 → E004', () => {
  const r = runElectrical(goodElectricalFiles({ 'exec/netlist-diff.json': { diff: [{ type: 'net' }] } }));
  H.hasCode(r.json.findings, 'E004', '网表差异必须拦', 'error');
});

s.test('electrical：浮铜/跨网/断路 → E005', () => {
  const floating = goodElectricalFiles({ 'exec/copper.json': { counts: { lines: 1, arcs: 0, vias: 0, pads: 0, components: 0, pours: 0, poured: 0 }, lines: [{ id: 'L1', net: '', startX: 0, startY: 0, endX: 5, endY: 0 }], arcs: [], vias: [], pads: [], components: [], pours: [], poured: [] } });
  H.hasCode(runElectrical(floating).json.findings, 'E005', '空网络浮铜必须拦', 'error');

  const cross = goodElectricalFiles({ 'exec/copper.json': { counts: { lines: 0, arcs: 0, vias: 0, pads: 2, components: 0, pours: 0, poured: 0 }, lines: [], arcs: [], vias: [], pads: [smdPad('P1', 'N1', 0, 0), smdPad('P2', 'N2', 0, 0)], components: [], pours: [], poured: [] } });
  H.hasCode(runElectrical(cross).json.findings, 'E005', '跨网接触必须拦', 'error');

  const broken = goodElectricalFiles({ 'exec/copper.json': { counts: { lines: 0, arcs: 0, vias: 0, pads: 2, components: 0, pours: 0, poured: 0 }, lines: [], arcs: [], vias: [], pads: [smdPad('P1', 'N1', 0, 0), smdPad('P2', 'N1', 100, 100)], components: [], pours: [], poured: [] } });
  H.hasCode(runElectrical(broken).json.findings, 'E005', '断路必须拦', 'error');
});

s.test('electrical：过孔环距不足 → E006', () => {
  const files = goodElectricalFiles({
    'exec/copper.json': { counts: { lines: 0, arcs: 0, vias: 1, pads: 0, components: 0, pours: 0, poured: 0 }, lines: [], arcs: [], vias: [{ id: 'V1', net: 'N1', x: 0, y: 0, holeDiameter: 12, diameter: 18 }], pads: [], components: [], pours: [], poured: [] },
  });
  H.hasCode(runElectrical(files).json.findings, 'E006', '环距 3mil < 5mil 必须拦', 'error');
});

s.test('electrical：显式环距阈值足够 → E006 通过且记录来源', () => {
  const files = goodElectricalFiles({
    'exec/copper.json': { counts: { lines: 0, arcs: 0, vias: 1, pads: 0, components: 0, pours: 0, poured: 0 }, lines: [], arcs: [], vias: [{ id: 'V1', net: 'N1', x: 0, y: 0, holeDiameter: 12, diameter: 24 }], pads: [], components: [], pours: [], poured: [] },
  });
  const r = runElectrical(files);
  H.code(r, 0, `环距 6mil >= 5mil 应通过：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'E006', '不应报 E006');
  const note = (r.json.notes || []).find((n) => n.code === 'E006');
  H.ok(!!note, '应记录 E006 判定依据');
  H.eq(note.source, 'client-rule-configuration', '应记录阈值来源');
});

s.test('electrical：用户/冻结显式阈值可用，但必须记录 source=frozen', () => {
  const files = goodElectricalFiles({
    'exec/design-rules.json': { available: true, viaAnnularMinMil: null, viaAnnularMin: { available: false, reason: '客户端未暴露独立环距字段' } },
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [], groups: [] } },
    'exec/copper.json': { counts: { lines: 0, arcs: 0, vias: 1, pads: 0, components: 0, pours: 0, poured: 0 }, lines: [], arcs: [], vias: [{ id: 'V1', net: 'N1', x: 0, y: 0, holeDiameter: 12, diameter: 24 }], pads: [], components: [], pours: [], poured: [] },
  });
  const r = runElectrical(files, ['--via-annular-min-mil', '5', '--via-annular-source', 'frozen']);
  H.code(r, 0, `frozen 阈值应可用于几何检查：${JSON.stringify(r.json.findings)}`);
  const note = (r.json.notes || []).find((n) => n.code === 'E006');
  H.ok(!!note, '应记录 E006 判定依据');
  H.eq(note.source, 'frozen', '必须记录 frozen 来源，不得写成推断值');
});

s.test('electrical：无独立阈值但完整 PCB DRC 覆盖环距且无违规 → E006 不阻断', () => {
  const files = goodElectricalFiles({
    'exec/design-rules.json': { schema: 'pcb-exec/design-rules/1', available: true, viaAnnularMinMil: null, viaAnnularMin: { available: false, notAvailable: 'viaAnnularMinMil', reason: '客户端未暴露独立环距字段' } },
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [], groups: [{ name: 'Pad Hole Ring', count: 0 }] } },
    'exec/copper.json': {
      counts: { lines: 1, arcs: 0, vias: 1, pads: 2, components: 0, pours: 0, poured: 0 },
      lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 50, startY: 50, endX: 60, endY: 50, width: 10 }],
      arcs: [],
      vias: [{ id: 'V1', net: 'N1', x: 60, y: 50, holeDiameter: 12, diameter: 24 }],
      pads: [smdPad('P1', 'N1', 50, 50), smdPad('P2', 'N1', 60, 50)],
      components: [], pours: [], poured: [],
    },
  });
  const r = runElectrical(files);
  H.code(r, 0, `DRC 覆盖证明应放行 E006：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'E006', '不应报 E006 error');
  const note = (r.json.notes || []).find((n) => n.code === 'E006');
  H.ok(!!note, '应记录 DRC 覆盖依据');
  H.eq(note.source, 'pcbDrc', 'evidence 来源应标 pcbDrc');
  H.ok(/独立 viaAnnularMinMil 未获取/.test(note.msg), '必须说明独立阈值未获取');
});

s.test('electrical：PCB DRC 不完整或无法证明覆盖环距且有过孔 → E006 阻断', () => {
  const copperWithVia = {
    counts: { lines: 1, arcs: 0, vias: 1, pads: 2, components: 0, pours: 0, poured: 0 },
    lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 50, startY: 50, endX: 60, endY: 50, width: 10 }],
    arcs: [],
    vias: [{ id: 'V1', net: 'N1', x: 60, y: 50, holeDiameter: 12, diameter: 24 }],
    pads: [smdPad('P1', 'N1', 50, 50), smdPad('P2', 'N1', 60, 50)],
    components: [], pours: [], poured: [],
  };
  const incomplete = goodElectricalFiles({
    'exec/design-rules.json': { available: true, viaAnnularMinMil: null, viaAnnularMin: { available: false, reason: '未暴露' } },
    'exec/pcb-drc.json': { result: { state: 'incomplete', totalCount: 0, failedItems: 1, violations: [], groups: [{ name: 'Pad Hole Ring', count: 0 }] } },
    'exec/copper.json': copperWithVia,
  });
  H.hasCode(runElectrical(incomplete).json.findings, 'E006', 'DRC incomplete 不得当作覆盖', 'error');

  const noGroups = goodElectricalFiles({
    'exec/design-rules.json': { available: true, viaAnnularMinMil: null, viaAnnularMin: { available: false, reason: '未暴露' } },
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [] } },
    'exec/copper.json': copperWithVia,
  });
  H.hasCode(runElectrical(noGroups).json.findings, 'E006', '缺 groups 无法证明覆盖环距', 'error');

  const noRingGroup = goodElectricalFiles({
    'exec/design-rules.json': { available: true, viaAnnularMinMil: null, viaAnnularMin: { available: false, reason: '未暴露' } },
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [], groups: [{ name: 'Clearance', count: 0 }] } },
    'exec/copper.json': copperWithVia,
  });
  H.hasCode(runElectrical(noRingGroup).json.findings, 'E006', 'groups 不含环距规则不得放行', 'error');
});

s.test('electrical：真实 JLCPCB 两层板 DRC group 样本且 vias=[] → E006 not-applicable，不阻断', () => {
  const files = goodElectricalFiles({
    'exec/design-rules.json': {
      schema: 'pcb-exec/design-rules/1',
      available: true,
      configurationName: 'JLCPCB Capability(Two Layers Board)',
      viaAnnularMinMil: null,
      viaAnnularMin: { available: false, notAvailable: 'viaAnnularMinMil', reason: '当前规则配置未暴露独立过孔环距字段' },
      padHoleRingRaw: [],
      netRules: [],
    },
    'exec/pcb-drc.json': {
      result: {
        state: 'passed',
        totalCount: 0,
        failedItems: 0,
        violations: [],
        groups: [
          { name: 'Clearance Error', count: 0 },
          { name: 'Clearance Error in the same footprint', count: 0 },
          { name: 'Physical Error', count: 0 },
          { name: 'Differential Pair Error', count: 0 },
          { name: 'Connection Error', count: 0 },
          { name: 'Netlist Error', count: 0 },
          { name: 'Panel Interference', count: 0 },
          { name: 'Creepage Error', count: 0 },
        ],
      },
    },
  });
  const r = runElectrical(files);
  H.code(r, 0, `无过孔板不应被 E006 误伤：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'E006', 'vias=[] 时 E006 不应是 error');
  const note = (r.json.notes || []).find((n) => n.code === 'E006');
  H.ok(!!note, '应产生 E006 note');
  H.eq(note.status, 'not-applicable', 'E006 应标 not-applicable');
  H.ok(/不覆盖 through-hole pad annular/.test(note.msg), '必须说明不覆盖通孔焊盘环距');
});

s.test('electrical：真实 JLCPCB group 样本但存在过孔且无阈值 → E006 阻断', () => {
  const files = goodElectricalFiles({
    'exec/design-rules.json': {
      schema: 'pcb-exec/design-rules/1',
      available: true,
      configurationName: 'JLCPCB Capability(Two Layers Board)',
      viaAnnularMinMil: null,
      viaAnnularMin: { available: false, notAvailable: 'viaAnnularMinMil', reason: '当前规则配置未暴露独立过孔环距字段' },
      padHoleRingRaw: [],
      netRules: [],
    },
    'exec/pcb-drc.json': {
      result: {
        state: 'passed',
        totalCount: 0,
        failedItems: 0,
        violations: [],
        groups: [
          { name: 'Clearance Error', count: 0 },
          { name: 'Physical Error', count: 0 },
          { name: 'Connection Error', count: 0 },
        ],
      },
    },
    'exec/copper.json': {
      counts: { lines: 1, arcs: 0, vias: 1, pads: 2, components: 0, pours: 0, poured: 0 },
      lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 50, startY: 50, endX: 60, endY: 50, width: 10 }],
      arcs: [],
      vias: [{ id: 'V1', net: 'N1', x: 60, y: 50, holeDiameter: 12, diameter: 18 }],
      pads: [smdPad('P1', 'N1', 50, 50), smdPad('P2', 'N1', 60, 50)],
      components: [], pours: [], poured: [],
    },
  });
  const r = runElectrical(files);
  H.code(r, 1, '有过孔但无环距阈值/覆盖证明时必须阻断');
  H.hasCode(r.json.findings, 'E006', '应报 E006', 'error');
});

s.test('electrical：frozen 阈值且 vias=[] → E006 not-applicable，不阻断', () => {
  const files = goodElectricalFiles({
    'exec/design-rules.json': { available: true, viaAnnularMinMil: null, viaAnnularMin: { available: false, reason: '客户端未暴露独立环距字段' } },
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [], groups: [] } },
  });
  const r = runElectrical(files, ['--via-annular-min-mil', '5', '--via-annular-source', 'frozen']);
  H.code(r, 0, `无过孔时即使有 frozen 阈值也不应阻断：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'E006', '不应报 E006');
  const note = (r.json.notes || []).find((n) => n.code === 'E006');
  H.ok(!!note, '应产生 E006 note');
  H.eq(note.status, 'not-applicable', 'E006 应标 not-applicable');
  H.eq(note.source, 'frozen', 'note 应保留 frozen 阈值来源');
});

s.test('electrical：DRC 明确报环距违规但 copper.vias=[] → E006 仍阻断', () => {
  const files = goodElectricalFiles({
    'exec/design-rules.json': { available: true, viaAnnularMinMil: null, viaAnnularMin: { available: false, reason: '客户端未暴露独立环距字段' } },
    'exec/pcb-drc.json': {
      result: {
        state: 'failed',
        totalCount: 1,
        failedItems: 0,
        violations: [{ ruleName: 'Pad Hole Ring', errorType: 'Pad Hole Ring', explanation: 'annular ring violation', position: { x: 0, y: 0 }, obj1: 'V1', obj1Type: 'Via', globalIndex: 'V1' }],
        groups: [{ name: 'Pad Hole Ring', count: 1 }],
      },
    },
  });
  const r = runElectrical(files);
  H.code(r, 1, 'DRC 已报环距违规时必须阻断');
  H.hasCode(r.json.findings, 'E006', '即使 copper.vias=[]，也应报 E006', 'error');
});

s.test('electrical：真实规则未提供环距阈值 → E006，不得猜默认值', () => {
  const files = goodElectricalFiles({
    'exec/design-rules.json': {
      schema: 'pcb-exec/design-rules/1',
      available: true,
      configurationName: 'JLCPCB Capability(Two Layers Board)',
      viaSize: { unit: 'mm', outerDiameterDefaultMm: 0.61, innerDiameterDefaultMm: 0.305 },
      viaAnnularMinMil: null,
      viaAnnularMin: { available: false, notAvailable: 'viaAnnularMinMil', reason: '当前规则配置未暴露独立过孔环距字段' },
    },
    'exec/copper.json': {
      counts: { lines: 0, arcs: 0, vias: 1, pads: 0, components: 0, pours: 0, poured: 0 },
      lines: [], arcs: [], vias: [{ id: 'V1', net: 'N1', x: 0, y: 0, holeDiameter: 12, diameter: 18 }], pads: [], components: [], pours: [], poured: [],
    },
  });
  const r = runElectrical(files);
  H.code(r, 1, '环距规则未获取必须阻断');
  const f = H.hasCode(r.json.findings, 'E006', '应报 E006', 'error');
  H.ok(/未获取/.test(f.msg), '消息必须说明未获取，而不是给默认值');
});

s.test('electrical：design-rules.json 损坏 → E006', () => {
  const files = goodElectricalFiles();
  files['exec/design-rules.json'] = '{ not json';
  const r = runElectrical(files);
  H.code(r, 1, '证据损坏必须阻断');
  H.hasCode(r.json.findings, 'E006', '应按未获取处理', 'error');
});

s.test('electrical：copper.json 缺 vias 数组 → E006 阻断，不得假设无过孔', () => {
  const files = goodElectricalFiles();
  delete files['exec/copper.json'].vias;
  const r = runElectrical(files);
  H.code(r, 1, '缺 vias 字段必须阻断');
  H.hasCode(r.json.findings, 'E006', '不得把字段缺失误判为无过孔', 'error');
});

// ---- P3.3：显式阈值走 constraints.electrical（上游 req → constraints 链路）
function runElectricalWithConstraints(files, constraints, extraArgs = []) {
  const d = makeRun(Object.assign({ 'constraints.json': constraints }, files));
  try {
    return H.run(ELECTRICAL, ['check', '--evidence', d, '--constraints', path.join(d, 'constraints.json'), '--json', ...extraArgs]);
  } finally { H.rmrf(d); }
}

function constraintsWithViaAnnular(over = {}) {
  return Object.assign({
    schema: 'pcb-placement/constraints/1',
    unit: 'mm',
    electrical: {
      viaAnnularMin: {
        value: 5,
        unit: 'mil',
        source: 'frozen',
        evidence: '用户 2026-12-15 冻结：制造厂规格最小环距 5mil',
        confirmed_by: 'user@2026-12-15',
      },
    },
  }, over);
}

const NO_CLIENT_THRESHOLD = {
  'exec/design-rules.json': {
    schema: 'pcb-exec/design-rules/1',
    available: true,
    viaAnnularMinMil: null,
    viaAnnularMin: { available: false, notAvailable: 'viaAnnularMinMil', reason: '客户端未暴露独立环距字段' },
  },
};

s.test('electrical：constraints 提供 frozen 阈值且环距足够 → E006 通过并记录 source=frozen', () => {
  const files = goodElectricalFiles(Object.assign({}, NO_CLIENT_THRESHOLD, {
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [], groups: [] } },
    'exec/copper.json': {
      counts: { lines: 1, arcs: 0, vias: 1, pads: 2, components: 0, pours: 0, poured: 0 },
      lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 0, startY: 0, endX: 10, endY: 0, width: 10 }],
      arcs: [], vias: [{ id: 'V1', net: 'N1', x: 0, y: 0, holeDiameter: 12, diameter: 24 }],
      pads: [smdPad('P1', 'N1', 0, 0), smdPad('P2', 'N1', 10, 0)],
      components: [], pours: [], poured: [],
    },
  }));
  const r = runElectricalWithConstraints(files, constraintsWithViaAnnular());
  H.code(r, 0, `constraints 阈值应可用于几何判定：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'E006', '环距 6mil ≥ 5mil 不该报 E006');
  const note = (r.json.notes || []).find((n) => n.code === 'E006');
  H.ok(!!note, '应记录 E006 判定依据');
  H.eq(note.source, 'frozen', 'note 必须写明阈值来自 constraints 的 frozen 来源');
});

s.test('electrical：constraints 阈值下环距不足 → E006 阻断', () => {
  const files = goodElectricalFiles(Object.assign({}, NO_CLIENT_THRESHOLD, {
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [], groups: [] } },
    'exec/copper.json': {
      counts: { lines: 1, arcs: 0, vias: 1, pads: 2, components: 0, pours: 0, poured: 0 },
      lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 0, startY: 0, endX: 10, endY: 0, width: 10 }],
      arcs: [], vias: [{ id: 'V1', net: 'N1', x: 0, y: 0, holeDiameter: 12, diameter: 18 }],
      pads: [smdPad('P1', 'N1', 0, 0), smdPad('P2', 'N1', 10, 0)],
      components: [], pours: [], poured: [],
    },
  }));
  const r = runElectricalWithConstraints(files, constraintsWithViaAnnular());
  H.code(r, 1, '环距 3mil < constraints 的 5mil 必须阻断');
  H.hasCode(r.json.findings, 'E006', '应报 E006', 'error');
});

s.test('electrical：constraints 阈值 + copper.vias=[] → not-applicable，不阻断', () => {
  const files = goodElectricalFiles(Object.assign({}, NO_CLIENT_THRESHOLD, {
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [], groups: [] } },
  }));
  const r = runElectricalWithConstraints(files, constraintsWithViaAnnular());
  H.code(r, 0, `无过孔板不该被误伤：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'E006', 'vias=[] 时 E006 不该是 error');
  const note = (r.json.notes || []).find((n) => n.code === 'E006');
  H.ok(!!note, '应产生 E006 note');
  H.eq(note.status, 'not-applicable', '应标 not-applicable');
  H.eq(note.source, 'frozen', 'note 应保留 constraints 的 frozen 来源');
});

s.test('electrical：constraints 阈值非法（source 不是 user|frozen）→ 不采信，保持 fail-closed', () => {
  const files = goodElectricalFiles(Object.assign({}, NO_CLIENT_THRESHOLD, {
    'exec/pcb-drc.json': { result: { state: 'passed', totalCount: 0, failedItems: 0, violations: [], groups: [] } },
    'exec/copper.json': {
      counts: { lines: 1, arcs: 0, vias: 1, pads: 2, components: 0, pours: 0, poured: 0 },
      lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 0, startY: 0, endX: 10, endY: 0, width: 10 }],
      arcs: [], vias: [{ id: 'V1', net: 'N1', x: 0, y: 0, holeDiameter: 12, diameter: 24 }],
      pads: [smdPad('P1', 'N1', 0, 0), smdPad('P2', 'N1', 10, 0)],
      components: [], pours: [], poured: [],
    },
  }));
  const bad = constraintsWithViaAnnular();
  bad.electrical.viaAnnularMin.source = 'agent-guess';
  const r = runElectricalWithConstraints(files, bad);
  H.code(r, 1, '非法来源的阈值不得被采信');
  H.hasCode(r.json.findings, 'E006', '应回到 fail-closed 报 E006', 'error');
});

s.test('electrical：覆铜只有边框没有填充 → E007', () => {
  const files = goodElectricalFiles({
    'exec/pour.json': { borders: [{ id: 'POUR1', net: 'GND' }], poured: [] },
    'exec/copper.json': { counts: { lines: 1, arcs: 0, vias: 0, pads: 2, components: 0, pours: 1, poured: 0 }, lines: [{ id: 'L1', net: 'N1', startX: 0, startY: 0, endX: 10, endY: 0 }], arcs: [], vias: [], pads: [smdPad('P1', 'N1', 0, 0), smdPad('P2', 'N1', 10, 0)], components: [], pours: [{ id: 'POUR1', net: 'GND' }], poured: [] },
  });
  H.hasCode(runElectrical(files).json.findings, 'E007', '未读回真实填充必须拦', 'error');
});

s.test('electrical：铜对象计数不一致 → E008', () => {
  const files = goodElectricalFiles();
  files['exec/copper.json'].counts.pads = 99;
  H.hasCode(runElectrical(files).json.findings, 'E008', '静默截断必须拦', 'error');
});

function goodAestheticFiles(over = {}) {
  return Object.assign({
    design: {
      version: '1.0.0',
      parts: [{ id: 'J1', role: 'connector' }, { id: 'R1' }],
      schematic: {
        zones: [{ name: 'power', refs: ['J1'] }, { name: 'signal', refs: ['R1'] }],
        parts: [{ id: 'J1', orientation: 'left', signalDirection: 'right' }, { id: 'R1', orientation: 'right', signalDirection: 'left' }],
      },
    },
    constraints: { aesthetics: { gridMil: 10, edgeClearanceMil: 5, silkMinHeightMil: 30, silkMinLineWidthMil: 5 } },
    'exec/sch-texts.json': { page: { x1: 0, y1: 0, x2: 100, y2: 100 }, items: [{ text: 'VCC', bbox: { x1: 1, y1: 1, x2: 9, y2: 9 } }] },
    'exec/pcb-dump.json': { outline: { x1: 0, y1: 0, x2: 100, y2: 100 }, components: [{ designator: 'R1', x: 10, y: 10, rotation: 0 }] },
    'exec/copper.json': { boardOutline: { x1: 0, y1: 0, x2: 100, y2: 100 }, components: [{ designator: 'R1', x: 10, y: 10, rotation: 0 }], lines: [], vias: [], pads: [{ id: 'P1', net: 'N1', x: 50, y: 50, width: 20, height: 20 }], pours: [], poured: [] },
    'exec/silkscreen.json': { items: [{ ref: 'J1', text: 'J1 PIN1 +', bbox: { x1: 20, y1: 20, x2: 30, y2: 30 }, heightMil: 40, lineWidthMil: 6, layer: 'top', pin1: true, polarity: true }] },
  }, over);
}

function runAesthetics(files) {
  const d = makeRun(files);
  try {
    const designFile = path.join(d, 'design.json');
    H.write(designFile, files.design || {});
    const constraintsFile = path.join(d, 'constraints.json');
    H.write(constraintsFile, files.constraints || {});
    return H.run(AESTHETICS, ['check', '--evidence', d, '--design', designFile, '--constraints', constraintsFile, '--json']);
  } finally { H.rmrf(d); }
}

s.test('aesthetics：合格证据 → exit 0', () => {
  const r = runAesthetics(goodAestheticFiles());
  H.code(r, 0, `合格美观证据不该阻断：${JSON.stringify(r.json && r.json.findings)}`);
});

s.test('aesthetics：功能分区缺失 → A001', () => {
  const files = goodAestheticFiles();
  delete files.design.schematic.zones;
  H.hasCode(runAesthetics(files).json.findings, 'A001', '缺分区必须拦', 'error');
});

s.test('aesthetics：文本重叠 → A003', () => {
  const files = goodAestheticFiles({ 'exec/sch-texts.json': { page: { x1: 0, y1: 0, x2: 100, y2: 100 }, items: [{ text: 'A', bbox: { x1: 0, y1: 0, x2: 10, y2: 10 } }, { text: 'B', bbox: { x1: 5, y1: 5, x2: 15, y2: 15 } }] } });
  H.hasCode(runAesthetics(files).json.findings, 'A003', '文本重叠必须拦', 'error');
});

s.test('aesthetics：板边间距不足 → A005', () => {
  const files = goodAestheticFiles({ 'exec/copper.json': { boardOutline: { x1: 0, y1: 0, x2: 100, y2: 100 }, components: [], lines: [{ id: 'L1', net: 'N1', startX: 1, startY: 50, endX: 20, endY: 50 }], vias: [], pads: [], pours: [], poured: [] } });
  H.hasCode(runAesthetics(files).json.findings, 'A005', '实测板边不足必须拦', 'error');
});

// ---- P3.7：A005 消费真实板框证据（fixture 抄自 2026-12-15 只读采样）
/** 规范化后的 exec/board-outline.json —— 与 pcb-exec 真实导出同构（500×350mil 矩形板）。 */
function boardOutlineEvidence(over = {}) {
  const bbox = { left: -5, right: 505, top: 355, bottom: -5 };
  return Object.assign({
    schema: 'pcb-exec/board-outline/1',
    source: 'PCB_Primitive.findPrimitives + PCB_PrimitivePolyline.getState_Polygon',
    units: 'mil',
    coordinateSystem: 'cartesian-y-up',
    layerId: 11,
    available: true,
    notAvailable: null,
    outline: { x1: 0, y1: 0, x2: 500, y2: 350 },
    outlineDerivation: 'R-mode-rect-crosschecked-with-bbox-inset-half-lineWidth',
    bbox,
    lineWidth: 10,
    primitives: [{
      primitiveId: '06bf6d5071462681',
      summaryType: 'Region',
      primitiveType: 'Polyline',
      layerId: 11,
      net: '',
      locked: false,
      lineWidth: 10,
      bbox,
      polygonSource: ['R', 0, 350, 500, 350, 0, 0],
      getError: null,
    }],
    reason: null,
    exportedAt: '2026-12-15T10:00:00Z',
  }, over);
}

/** 真实板框 500×350，铜对象默认在板中央（距板边远超 20mil）。 */
function aestheticFilesWithBoard(over = {}) {
  const files = goodAestheticFiles();
  const outline = { x1: 0, y1: 0, x2: 500, y2: 350 };
  files['exec/board-outline.json'] = boardOutlineEvidence();
  files['exec/pcb-dump.json'] = { outline, components: [{ designator: 'R1', x: 250, y: 175, rotation: 0 }] };
  files['exec/copper.json'] = {
    boardOutline: outline,
    components: [{ designator: 'R1', x: 250, y: 175, rotation: 0 }],
    lines: [], vias: [],
    pads: [{ id: 'P1', net: 'N1', x: 250, y: 175, width: 20, height: 20 }],
    pours: [], poured: [],
  };
  files.constraints = { aesthetics: { gridMil: 25, edgeClearanceMil: 20, silkMinHeightMil: 30, silkMinLineWidthMil: 5 } };
  return Object.assign(files, over);
}

s.test('aesthetics：真实 board-outline + 铜在板中央 → A005 不阻断', () => {
  const r = runAesthetics(aestheticFilesWithBoard());
  H.code(r, 0, `真实板框下合格铜不该阻断：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'A005', '不应报 A005');
});

s.test('aesthetics：真实 board-outline + 铜距板边 5mil → A005 阻断', () => {
  const files = aestheticFilesWithBoard();
  files['exec/copper.json'].lines = [{ id: 'L1', net: 'N1', startX: 5, startY: 175, endX: 100, endY: 175 }];
  const r = runAesthetics(files);
  H.code(r, 1, '距板边不足必须阻断');
  const f = H.hasCode(r.json.findings, 'A005', '应报 A005', 'error');
  H.eq(f.outlineSource, 'exec/board-outline.json', '必须标明板框证据来源');
});

s.test('aesthetics：board-outline 缺失且无其它板框来源 → A005 阻断，不用 design 尺寸猜', () => {
  const files = aestheticFilesWithBoard();
  delete files['exec/board-outline.json'];
  delete files['exec/pcb-dump.json'].outline;
  delete files['exec/copper.json'].boardOutline;
  files.design.board = { width: 500, height: 350 };
  const r = runAesthetics(files);
  H.code(r, 1, '缺实测板框必须阻断');
  H.hasCode(r.json.findings, 'A005', '应报 A005', 'error');
});

s.test('aesthetics：board-outline.json 损坏 → A005 阻断（不悄悄退到旧来源）', () => {
  const files = aestheticFilesWithBoard();
  files['exec/board-outline.json'] = '{ not json';
  const r = runAesthetics(files);
  H.code(r, 1, '损坏的板框证据必须阻断');
  const f = H.hasCode(r.json.findings, 'A005', '应报 A005', 'error');
  H.ok(/损坏/.test(f.msg), '消息应说明证据损坏');
});

s.test('aesthetics：board-outline 缺 units → A005 阻断', () => {
  const bo = boardOutlineEvidence();
  delete bo.units;
  const r = runAesthetics(aestheticFilesWithBoard({ 'exec/board-outline.json': bo }));
  H.code(r, 1, '单位未标明必须阻断');
  H.hasCode(r.json.findings, 'A005', '应报 A005', 'error');
});

s.test('aesthetics：board-outline 缺 source → A005 阻断', () => {
  const bo = boardOutlineEvidence();
  delete bo.source;
  const r = runAesthetics(aestheticFilesWithBoard({ 'exec/board-outline.json': bo }));
  H.code(r, 1, '来源未标明必须阻断');
  H.hasCode(r.json.findings, 'A005', '应报 A005', 'error');
});

s.test('aesthetics：board-outline available=false → A005 阻断并带 reason', () => {
  const bo = boardOutlineEvidence({ available: false, notAvailable: 'boardOutline', outline: null, reason: '板框层有 2 个图元，组合板框尚未支持' });
  const r = runAesthetics(aestheticFilesWithBoard({ 'exec/board-outline.json': bo }));
  H.code(r, 1, '不可用板框必须阻断');
  const f = H.hasCode(r.json.findings, 'A005', '应报 A005', 'error');
  H.ok(/组合板框/.test(f.msg), '应带真实 reason');
});

s.test('aesthetics：board-outline 的 outline 非法 → A005 阻断', () => {
  const bo = boardOutlineEvidence({ outline: { x1: 0, y1: 0, y2: 350 } });
  const r = runAesthetics(aestheticFilesWithBoard({ 'exec/board-outline.json': bo }));
  H.code(r, 1, 'outline 缺字段必须阻断');
  H.hasCode(r.json.findings, 'A005', '应报 A005', 'error');
});

s.test('aesthetics：board-outline 优先于 dump/copper 的旧板框', () => {
  const files = aestheticFilesWithBoard();
  // 旧来源故意写小一号板框：焊盘外形右边界 470，真实板框 500 → 间距 30mil（阈值 25 达标）；
  // 若误用 490 的旧板框 → 间距只有 20mil，会触发 A005。
  files['exec/pcb-dump.json'].outline = { x1: 0, y1: 0, x2: 490, y2: 350 };
  files['exec/copper.json'].boardOutline = { x1: 0, y1: 0, x2: 490, y2: 350 };
  files['exec/copper.json'].pads = [{ id: 'P1', net: 'N1', x: 460, y: 175, width: 20, height: 20 }];
  files.constraints = { aesthetics: { gridMil: 25, edgeClearanceMil: 25, silkMinHeightMil: 30, silkMinLineWidthMil: 5 } };
  const r = runAesthetics(files);
  H.noCode(r.json.findings, 'A005', '必须以 board-outline.json 的 500mil 板框为准（外形右边界 470，间距 30mil ≥ 25mil）');
});

s.test('aesthetics：无 board-outline 时回退 pcb-dump.outline，仍按实测判定', () => {
  const files = aestheticFilesWithBoard();
  delete files['exec/board-outline.json'];
  files['exec/copper.json'].lines = [{ id: 'L1', net: 'N1', startX: 5, startY: 175, endX: 100, endY: 175 }];
  const r = runAesthetics(files);
  const f = H.hasCode(r.json.findings, 'A005', '回退来源也要判板边间距', 'error');
  H.eq(f.outlineSource, 'exec/pcb-dump.json#outline', '应标明回退来源');
});

s.test('aesthetics：无 board-outline 也无 dump.outline 时回退 copper.boardOutline', () => {
  const files = aestheticFilesWithBoard();
  delete files['exec/board-outline.json'];
  delete files['exec/pcb-dump.json'].outline;
  files['exec/copper.json'].lines = [{ id: 'L1', net: 'N1', startX: 5, startY: 175, endX: 100, endY: 175 }];
  const r = runAesthetics(files);
  const f = H.hasCode(r.json.findings, 'A005', '最后一级回退也要生效', 'error');
  H.eq(f.outlineSource, 'exec/copper.json#boardOutline', '应标明回退来源');
});

s.test('aesthetics：旧证据（无 bbox/shape/width 外形字段）→ A005 判"无法判定"并阻断（保守语义）', () => {
  // P3.8a 之前导出的 copper.json 里 pads 只有 id/net/layer/number/x/y/rotation。
  // A005 升级为外形边界判定后，这类证据**不再**用中心点凑一个结论，而是明确阻断 ——
  // 这是有意的保守行为：宁可要求重新导出，也不给"看着达标"的假绿。
  const legacyCopper = {
    boardOutline: { x1: 0, y1: 0, x2: 500, y2: 350 },
    counts: { lines: 0, arcs: 0, vias: 0, pads: 2, components: 1, pours: 0, poured: 0 },
    lines: [], arcs: [], vias: [],
    pads: [
      { id: 'P1', net: 'NET_A', layer: 1, number: '1', x: 5, y: 175, rotation: 0 },
      { id: 'P2', net: 'NET_B', layer: 12, number: '2', x: 250, y: 175, rotation: 0 },
    ],
    components: [{ id: 'C1', designator: 'R1', x: 250, y: 175, rotation: 0 }],
    pours: [], poured: [],
  };
  const files = aestheticFilesWithBoard({ 'exec/copper.json': legacyCopper });
  delete files['exec/board-outline.json'];
  const r = runAesthetics(files);
  const a5 = r.json.findings.filter((f) => f.code === 'A005');
  H.eq(a5.length, 2, `两只焊盘都应判无法判定：${JSON.stringify(a5)}`);
  H.ok(a5.every((f) => /无法判定/.test(f.msg) && /外形不可解析/.test(f.msg)), '消息应说明外形不可解析');
  H.ok(a5.every((f) => f.outlineSource === 'exec/pcb-dump.json#outline'), '仍应标明板框来源');
});

s.test('aesthetics：旧式 copper 但带真实 width/height → 按外形边界判定', () => {
  const copper = {
    boardOutline: { x1: 0, y1: 0, x2: 500, y2: 350 },
    counts: { lines: 0, arcs: 0, vias: 0, pads: 2, components: 1, pours: 0, poured: 0 },
    lines: [], arcs: [], vias: [],
    pads: [
      { id: 'P1', net: 'NET_A', layer: 1, number: '1', x: 5, y: 175, rotation: 0, width: 20, height: 20 },
      { id: 'P2', net: 'NET_B', layer: 12, number: '2', x: 250, y: 175, rotation: 0, width: 20, height: 20 },
    ],
    components: [{ id: 'C1', designator: 'R1', x: 250, y: 175, rotation: 0 }],
    pours: [], poured: [],
  };
  const files = aestheticFilesWithBoard({ 'exec/copper.json': copper });
  delete files['exec/board-outline.json'];
  const r = runAesthetics(files);
  const a5 = r.json.findings.filter((f) => f.code === 'A005');
  H.eq(a5.length, 1, `只该报真正越界的那一个：${JSON.stringify(a5)}`);
  H.eq(a5[0].id, 'P1', '应点名 x=5 的焊盘');
  H.eq(a5[0].clearanceMil, -5, '外形左边界 -5 已出板，间距应为 -5mil');
  H.eq(a5[0].rectSource, 'legacy width/height', '应标明外形来源是旧字段真实值');
});

s.test('electrical：旧版 copper.json（无 pad 几何字段）→ E005/E006 结论不变', () => {
  // 追加 pad 几何不得改变既有电气判定：旧结构照样能跑完 E005/E006。
  const legacy = goodElectricalFiles();
  legacy['exec/copper.json'].pads = [{ id: 'P1', net: 'N1', layer: 1, number: '1', x: 0, y: 0, rotation: 0 }, { id: 'P2', net: 'N1', layer: 1, number: '2', x: 10, y: 0, rotation: 0 }];
  const r = runElectrical(legacy);
  H.noCode(r.json.findings, 'E005', '同网两焊盘不该报浮铜/断路');
  H.noCode(r.json.findings, 'E006', 'vias=[] 时 E006 应为 not-applicable 而非 error');
  const note = (r.json.notes || []).find((n) => n.code === 'E006');
  H.ok(!!note && note.status === 'not-applicable', '旧证据下 E006 语义不变');
});

// ---- P3.8c：E010 通孔焊盘环距（through-hole pad annular）
/**
 * 真实采样形状的 through-hole 焊盘（抄自 2026-12-15/16 真机只读导出：
 * J1 自定义两脚封装，ELLIPSE 60×60、钻孔 ROUND 30mil、layer=12、metallization=true）。
 */
function thPad(over = {}) {
  return smdPad('e035846db67c0959e1', 'NET_A', 300, 175, Object.assign({
    layer: 12, number: '1',
    padShape: ['ELLIPSE', 60, 60], shapeKind: 'ELLIPSE', shapeWidth: 60, shapeHeight: 60, shapeRound: null,
    hole: ['ROUND', 30], mount: 'through-hole', holeType: 'ROUND', holeDiameter: 30,
    holeLength: null, holeCornerRadius: null, holeRotation: 90,
    designator: 'J1', componentId: 'e035846db67c0959',
    bbox: { left: 270, right: 330, top: 205, bottom: 145, source: 'findPrimitives:ComponentPad' },
  }, over));
}

/** 只含给定焊盘的合法 copper（counts 与数组长度一致，避免 E008/E005 干扰 E010 断言）。 */
function copperWithPads(pads) {
  return {
    counts: { lines: 0, arcs: 0, vias: 0, pads: pads.length, components: 0, pours: 0, poured: 0 },
    lines: [], arcs: [], vias: [], pads, components: [], pours: [], poured: [],
  };
}

/** constraints.electrical.padAnnularMin（三件套 + 人确认齐全）。 */
function padAnnularConstraints(value = 5, over = {}) {
  return {
    schema: 'pcb-placement/constraints/1',
    unit: 'mm',
    electrical: {
      padAnnularMin: Object.assign({
        value,
        unit: 'mil',
        source: 'frozen',
        evidence: '用户 2026-12-16 冻结：制造厂规格通孔焊盘最小环距 5mil',
        confirmed_by: 'user@2026-12-16',
      }, over),
    },
  };
}

s.test('E010：全 SMD 焊盘 → not-applicable note，不阻断', () => {
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([smdPad('P1', 'NET_A', 50, 50)]) });
  const r = runElectrical(files);
  H.noCode(r.json.findings, 'E010', '没有通孔焊盘不该报 E010');
  const note = (r.json.notes || []).find((n) => n.code === 'E010');
  H.ok(!!note, '应产生 E010 note');
  H.eq(note.status, 'not-applicable', '应标 not-applicable');
  H.ok(/不覆盖 via 环距/.test(note.msg), 'note 必须说明不覆盖 via 环距（E006 负责）');
});

s.test('E010：缺 copper.json / pads 不是数组 → 阻断（不得假设无通孔焊盘）', () => {
  const noCopper = goodElectricalFiles();
  delete noCopper['exec/copper.json'];
  const r1 = runElectrical(noCopper);
  H.code(r1, 1, '缺铜证据必须阻断');
  H.hasCode(r1.json.findings, 'E010', '应报 E010', 'error');

  const badPads = goodElectricalFiles({ 'exec/copper.json': { counts: { lines: 0, arcs: 0, vias: 0, pads: 0, components: 0, pours: 0, poured: 0 }, lines: [], arcs: [], vias: [], pads: { P1: {} }, components: [], pours: [], poured: [] } });
  const r2 = runElectrical(badPads);
  H.code(r2, 1, 'pads 不是数组必须阻断');
  H.hasCode(r2.json.findings, 'E010', '应报 E010', 'error');
});

s.test('E010：mount=unknown 或缺失 → 阻断，不得默认当 SMD 跳过', () => {
  const unknown = goodElectricalFiles({ 'exec/copper.json': copperWithPads([thPad({ mount: 'unknown', hole: null, holeType: null, holeDiameter: null })]) });
  const r1 = runElectrical(unknown);
  H.code(r1, 1, 'mount=unknown 必须阻断');
  H.hasCode(r1.json.findings, 'E010', '应报 E010', 'error');

  const legacyPad = smdPad('P1', 'NET_A', 50, 50);
  delete legacyPad.mount;
  const legacy = goodElectricalFiles({ 'exec/copper.json': copperWithPads([legacyPad]) });
  const r2 = runElectrical(legacy);
  H.code(r2, 1, '旧证据缺 mount 字段必须阻断');
  H.hasCode(r2.json.findings, 'E010', '应报 E010', 'error');
});

s.test('E010：通孔但 metallization=false → 逐个 not-applicable note，不阻断', () => {
  const files = goodElectricalFiles({
    'exec/copper.json': copperWithPads([
      thPad({ id: 'TH1', metallization: false }),
      thPad({ id: 'TH2', number: '2', net: 'NET_B', x: 400, metallization: false }),
    ]),
  });
  const r = runElectrical(files);
  H.noCode(r.json.findings, 'E010', '非金属化孔不阻断');
  const notes = (r.json.notes || []).filter((n) => n.code === 'E010' && n.scope === 'non-plated-hole');
  H.eq(notes.length, 2, '两个非金属化孔都要逐个记 note');
  H.ok((r.json.notes || []).some((n) => n.code === 'E010' && n.status === 'not-applicable' && !n.scope), '还应有一条整体 not-applicable');
});

s.test('E010：metallization 未获取（null）→ 阻断', () => {
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([thPad({ metallization: null })]) });
  const r = runElectrical(files);
  H.code(r, 1, '金属化状态未获取必须阻断');
  H.hasCode(r.json.findings, 'E010', '应报 E010', 'error');
});

s.test('E010：显式阈值 + 环距足够（ROUND 30 孔 / ELLIPSE 60 → 15mil）→ 通过', () => {
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([thPad()]) });
  const r = runElectricalWithConstraints(files, padAnnularConstraints(5));
  H.code(r, 0, `环距 15mil ≥ 5mil 应通过：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'E010', '不该报 E010');
  const note = (r.json.notes || []).find((n) => n.code === 'E010' && n.status === 'geometric-check');
  H.ok(!!note, '应记录几何判定依据');
  H.eq(note.source, 'frozen', '应记录阈值来源');
  H.eq(note.thresholdMil, 5, '应记录阈值');
  H.eq(note.platedThroughHolePads, 1, '应记录参与判定的焊盘数');
});

s.test('E010：显式阈值 + 环距不足 → error，finding 带 id/designator/net/padType/环距/阈值/来源', () => {
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([thPad({ padType: 0 })]) });
  const r = runElectricalWithConstraints(files, padAnnularConstraints(20));
  H.code(r, 1, '环距 15mil < 20mil 必须阻断');
  const f = H.hasCode(r.json.findings, 'E010', '应报 E010', 'error');
  H.eq(f.pad, 'e035846db67c0959e1', 'finding 应带 pad id');
  H.eq(f.designator, 'J1', 'finding 应带位号');
  H.eq(f.net, 'NET_A', 'finding 应带网络');
  H.eq(f.padType, 0, 'finding 应带 padType');
  H.eq(f.ringMil, 15, '环距 = (60 − 30)/2 = 15mil');
  H.eq(f.thresholdMil, 20, 'finding 应带阈值');
  H.eq(f.thresholdSource, 'frozen', 'finding 应带阈值来源');
});

s.test('E010：SLOT 孔 holeMaxDim = max(槽宽, 槽长)', () => {
  // RECT 80×100 外形，SLOT 孔 20×60 → min边 80，holeMaxDim 60 → 环距 (80−60)/2 = 10mil
  const slot = thPad({
    padShape: ['RECT', 80, 100, 0], shapeKind: 'RECT', shapeWidth: 80, shapeHeight: 100, shapeRound: 0,
    hole: ['SLOT', 20, 60], holeType: 'SLOT', holeDiameter: 20, holeLength: 60,
  });
  const okFiles = goodElectricalFiles({ 'exec/copper.json': copperWithPads([slot]) });
  const okR = runElectricalWithConstraints(okFiles, padAnnularConstraints(10));
  H.noCode(okR.json.findings, 'E010', `SLOT 环距 10mil ≥ 10mil 应通过：${JSON.stringify(okR.json.findings)}`);

  const badFiles = goodElectricalFiles({ 'exec/copper.json': copperWithPads([slot]) });
  const badR = runElectricalWithConstraints(badFiles, padAnnularConstraints(11));
  const f = H.hasCode(badR.json.findings, 'E010', 'SLOT 环距 10mil < 11mil 必须阻断', 'error');
  H.eq(f.ringMil, 10, '环距必须按 max(槽宽,槽长) 算');
});

s.test('E010：ROUND_RECT 孔 holeMaxDim = max(宽, 长)', () => {
  // ELLIPSE 70×70 外形，ROUND_RECT 孔 30×50（圆角 5）→ 环距 (70−50)/2 = 10mil
  const rr = thPad({
    padShape: ['ELLIPSE', 70, 70], shapeKind: 'ELLIPSE', shapeWidth: 70, shapeHeight: 70,
    hole: ['ROUND_RECT', 30, 50, 5], holeType: 'ROUND_RECT', holeDiameter: 30, holeLength: 50, holeCornerRadius: 5,
  });
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([rr]) });
  const r = runElectricalWithConstraints(files, padAnnularConstraints(11));
  const f = H.hasCode(r.json.findings, 'E010', 'ROUND_RECT 环距 10mil < 11mil 必须阻断', 'error');
  H.eq(f.ringMil, 10, '环距必须按 max(宽,长) 算');
  H.eq(f.holeType, 'ROUND_RECT', 'finding 应记录孔类型');
});

s.test('E010：RECT 方孔 holeMaxDim = 边长', () => {
  // ELLIPSE 60×60 外形，RECT 方孔边长 40 → 环距 (60−40)/2 = 10mil
  const sq = thPad({ hole: ['RECT', 40], holeType: 'RECT', holeDiameter: 40 });
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([sq]) });
  const r = runElectricalWithConstraints(files, padAnnularConstraints(11));
  const f = H.hasCode(r.json.findings, 'E010', '方孔环距 10mil < 11mil 必须阻断', 'error');
  H.eq(f.ringMil, 10, '方孔按边长算');
});

s.test('E010：偏心孔（holeOffsetX/Y ≠ 0）→ 阻断"无法判定"，不估算', () => {
  const off = thPad({ holeOffsetX: 5, holeOffsetY: 0 });
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([off]) });
  const r = runElectricalWithConstraints(files, padAnnularConstraints(5));
  H.code(r, 1, '偏心孔必须阻断');
  const f = H.hasCode(r.json.findings, 'E010', '应报 E010', 'error');
  H.ok(/偏心/.test(f.msg), '消息应说明孔偏心');
  H.ok(/无法判定/.test(f.msg), '消息应说明无法判定');
});

s.test('E010：POLYGON 外形（shapeSupported=false）→ 阻断', () => {
  const poly = thPad({ padShape: ['POLYGON', ['R', 0, 0, 60, 60, 0, 0]], shapeKind: 'POLYGON', shapeSupported: false, shapeWidth: null, shapeHeight: null });
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([poly]) });
  const r = runElectricalWithConstraints(files, padAnnularConstraints(5));
  H.code(r, 1, 'POLYGON 外形必须阻断');
  H.hasCode(r.json.findings, 'E010', '应报 E010', 'error');
});

s.test('E010：未知 holeType / 缺 holeDiameter / 几何 getError → 阻断', () => {
  const cases = [
    ['未知 holeType', thPad({ holeType: 'HEX', hole: ['HEX', 30] }), /holeType/],
    ['缺 holeDiameter', thPad({ holeDiameter: null }), /孔尺寸无法解析/],
    ['holeDiameter=0', thPad({ holeDiameter: 0, hole: ['ROUND', 0] }), /孔尺寸无法解析/],
    ['缺 shapeWidth', thPad({ shapeWidth: null }), /shapeWidth\/shapeHeight/],
    ['几何 getError', thPad({ getError: { getState_Pad: 'boom' } }), /几何 getter 读取失败/],
    ['缺 holeOffset', thPad({ holeOffsetX: null }), /holeOffsetX\/Y 未获取/],
  ];
  for (const [name, pad, re] of cases) {
    const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([pad]) });
    const r = runElectricalWithConstraints(files, padAnnularConstraints(5));
    H.code(r, 1, `${name} 必须阻断`);
    const f = H.hasCode(r.json.findings, 'E010', `${name} 应报 E010`, 'error');
    H.ok(re.test(f.msg), `${name}：消息应说明原因，实际「${f.msg}」`);
  }
});

s.test('E010：padType=1/2 不豁免 —— 达标只记 note，不达标照样 error', () => {
  const okFiles = goodElectricalFiles({ 'exec/copper.json': copperWithPads([thPad({ padType: 1 })]) });
  const okR = runElectricalWithConstraints(okFiles, padAnnularConstraints(5));
  H.noCode(okR.json.findings, 'E010', '达标时不该报 E010');
  const note = (okR.json.notes || []).find((n) => n.code === 'E010' && n.status === 'pad-type-recorded');
  H.ok(!!note, '应记录 padType 供人工判断');
  H.eq(note.padType, 1, 'note 应带 padType');

  const badFiles = goodElectricalFiles({ 'exec/copper.json': copperWithPads([thPad({ padType: 2 })]) });
  const badR = runElectricalWithConstraints(badFiles, padAnnularConstraints(20));
  const f = H.hasCode(badR.json.findings, 'E010', '标识点也不豁免，环距不足必须阻断', 'error');
  H.eq(f.padType, 2, 'finding 应带 padType');
});

s.test('E010：无显式阈值 → fail-closed 阻断，并提示去 req.electrical_rules 填三件套', () => {
  const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([thPad()]) });
  const r = runElectrical(files);
  H.code(r, 1, '没有阈值必须阻断');
  const f = H.hasCode(r.json.findings, 'E010', '应报 E010', 'error');
  H.ok(/pad_annular_min_mil/.test(f.msg) || /pad_annular_min_mil/.test(f.fix), '必须点名 req.electrical_rules 的 pad_annular_min_mil');
  H.ok(/confirmed_by/.test(f.fix), '必须提示需要人确认');
});

s.test('E010：无显式阈值但 PCB DRC 明确报环距违规 → 阻断并引用 DRC', () => {
  const files = goodElectricalFiles({
    'exec/copper.json': copperWithPads([thPad()]),
    'exec/pcb-drc.json': {
      result: {
        state: 'failed', totalCount: 1, failedItems: 1,
        violations: [{ ruleName: 'Pad Hole Ring', errorType: 'Pad Hole Ring', explanation: 'annular ring violation', position: { x: 300, y: 175 }, obj1: 'J1.1', obj1Type: 'Pad' }],
        groups: [{ name: 'Pad Hole Ring', count: 1 }],
      },
    },
  });
  const r = runElectrical(files);
  H.code(r, 1, 'DRC 已报环距违规必须阻断');
  const f = H.hasCode(r.json.findings, 'E010', '应报 E010', 'error');
  H.ok(/PCB DRC 明确报出 1 条/.test(f.msg), `应引用 DRC 违规条数，实际「${f.msg}」`);
});

s.test('E010：阈值三件套不齐（缺 confirmed_by / source 非法 / unit 不是 mil）→ 按无阈值 fail-closed', () => {
  const variants = [
    ['缺 confirmed_by', padAnnularConstraints(5, { confirmed_by: null })],
    ['source 非法', padAnnularConstraints(5, { source: 'agent-guess' })],
    ['unit 不是 mil', padAnnularConstraints(5, { unit: 'mm' })],
    ['evidence 为空', padAnnularConstraints(5, { evidence: '' })],
    ['value=0', padAnnularConstraints(0)],
  ];
  for (const [name, c] of variants) {
    const files = goodElectricalFiles({ 'exec/copper.json': copperWithPads([thPad()]) });
    const r = runElectricalWithConstraints(files, c);
    H.code(r, 1, `${name} 时必须 fail-closed 阻断`);
    H.hasCode(r.json.findings, 'E010', `${name} 应报 E010`, 'error');
  }
});

s.test('E010：混合板（SMD + 金属化通孔 + 非金属化通孔）只对金属化通孔判定', () => {
  const files = goodElectricalFiles({
    'exec/copper.json': copperWithPads([
      smdPad('P1', 'NET_S', 50, 50),
      thPad({ id: 'TH1', metallization: true }),
      thPad({ id: 'TH2', number: '2', net: 'NET_B', x: 400, metallization: false }),
    ]),
  });
  const r = runElectricalWithConstraints(files, padAnnularConstraints(20));
  const e010 = r.json.findings.filter((f) => f.code === 'E010');
  H.eq(e010.length, 1, `只应对唯一金属化通孔焊盘报一条 E010，实际 ${JSON.stringify(e010)}`);
  H.eq(e010[0].pad, 'TH1', '报的必须是金属化那个焊盘');
  H.eq((r.json.notes || []).filter((n) => n.code === 'E010' && n.scope === 'non-plated-hole').length, 1, '非金属化孔记一条 note');
});

// ---- P3.9：A006/A007/A008 消费真实丝印证据（fixture 抄自 2026-12-16 真机采样）
/** 真实采样的一条位号丝印（R1 的 Designator 属性，layer 3、fontSize 45、lineWidth 6、rotation 90）。 */
function realSilkItem(over = {}) {
  return Object.assign({
    id: '9c355d9254f3db89e16',
    kind: 'attribute',
    text: 'R1',
    ref: 'R1',
    componentId: '9c355d9254f3db89',
    layerId: 3,
    layer: 'top',
    mirror: false,
    mirrored: false,
    reverse: false,
    heightMil: 45,
    lineWidthMil: 6,
    rotation: 90,
    alignMode: 3,
    x: 150,
    y: 175,
    bbox: { x1: 105, y1: 175, x2: 150, y2: 216, source: 'findPrimitives' },
    pin1: null,
    polarity: null,
    key: 'Designator',
    valueVisible: true,
    getError: null,
  }, over);
}

/** 真实采样的 exec/silkscreen.json（schema pcb-exec/silkscreen/1）。 */
function realSilkEvidence(items, over = {}) {
  return Object.assign({
    schema: 'pcb-exec/silkscreen/1',
    source: 'PCB_PrimitiveAttribute.getAll + PCB_PrimitiveString.getAll + PCB_Primitive.findPrimitives',
    units: 'mil',
    coordinateSystem: 'cartesian-y-up',
    available: true,
    notAvailable: null,
    truncated: false,
    reason: null,
    summary: {
      itemCount: items.length, attributeCount: 6, stringCount: 0, hiddenAttributeCount: 4,
      offSilkLayerCount: 0, topItemCount: items.length, bottomItemCount: 0,
      itemsMissingBBox: 0, itemsMissingText: 0, itemsMissingRef: 0, itemsWithGetError: 0,
      summaryCount: 6, summaryError: null, summaryTruncated: false,
    },
    items,
    exportedAt: '2026-12-16T00:00:00Z',
  }, over);
}

/** 真实采样的 copper（R1 两只 SMD 焊盘，bbox 来自 findPrimitives:ComponentPad）。 */
function realCopperForSilk(padsOver = {}) {
  const pad = (id, net, x, bboxX1, bboxX2, over = {}) => Object.assign({
    id, net, layer: 1, number: '1', x, y: 175, rotation: 0,
    padShape: ['RECT', 31.8, 34, 0], shapeKind: 'RECT', shapeWidth: 31.8, shapeHeight: 34, shapeRound: 0,
    shapeSupported: true, hole: null, mount: 'smd', holeType: null, holeDiameter: null,
    metallization: true, padType: 0, locked: false,
    bbox: { left: bboxX1, right: bboxX2, top: 192.008, bottom: 157.992, source: 'findPrimitives:ComponentPad' },
    designator: 'R1', componentId: '9c355d9254f3db89', getError: null,
  }, over);
  return {
    boardOutline: { x1: 0, y1: 0, x2: 500, y2: 350 },
    counts: { lines: 0, arcs: 0, vias: 0, pads: 2, components: 1, pours: 0, poured: 0 },
    lines: [], arcs: [], vias: [],
    pads: [
      pad('pad-left', 'NET_A', 120.3, 104.46449999999999, 136.2155),
      pad('pad-right', 'NET_B', 179.7, 163.7845, 195.5355),
    ],
    components: [{ id: '9c355d9254f3db89', designator: 'R1', layer: 1, x: 150, y: 175, rotation: 0 }],
    pours: [], poured: [],
    ...padsOver,
  };
}

/** 把板框放大到真实的 500×350，避免 A005 干扰 A006/A007 断言。 */
function silkFiles(silk, copper) {
  const files = goodAestheticFiles({
    'exec/silkscreen.json': silk,
    'exec/copper.json': copper || realCopperForSilk(),
    'exec/pcb-dump.json': { outline: { x1: 0, y1: 0, x2: 500, y2: 350 }, components: [{ designator: 'R1', x: 150, y: 175, rotation: 0 }] },
  });
  files.constraints = { aesthetics: { gridMil: 25, edgeClearanceMil: 20, silkMinHeightMil: 32, silkMinLineWidthMil: 5 } };
  return files;
}

s.test('A006：真实丝印 bbox 压到真实焊盘 bbox → 阻断并标明 padRectSource', () => {
  // 真实采样里 R1 位号丝印 bbox(105,175)-(150,216) 与左焊盘 bbox(104.46,157.99)-(136.21,192.01) 确实重叠
  const r = runAesthetics(silkFiles(realSilkEvidence([realSilkItem()])));
  const f = H.hasCode(r.json.findings, 'A006', '真实压焊盘必须拦', 'error');
  H.ok(/压到焊盘/.test(f.msg), `应报压焊盘，实际「${f.msg}」`);
  H.eq(f.pad, 'pad-left', '应点名被压的焊盘');
  H.eq(f.padRectSource, 'findPrimitives:ComponentPad', '焊盘外形必须来自真实 bbox');
});

s.test('A006：丝印避开焊盘 → 不报压焊盘', () => {
  const away = realSilkItem({ x: 400, y: 300, bbox: { x1: 380, y1: 280, x2: 420, y2: 320, source: 'findPrimitives' } });
  const r = runAesthetics(silkFiles(realSilkEvidence([away])));
  H.ok(!r.json.findings.some((f) => f.code === 'A006' && /压到焊盘/.test(f.msg)),
    `不该报压焊盘：${JSON.stringify(r.json.findings.filter((f) => f.code === 'A006'))}`);
});

s.test('A006：焊盘无 bbox 时用 shapeWidth/shapeHeight + rotation 算外形（shape 路径）', () => {
  const copper = realCopperForSilk();
  copper.pads = copper.pads.map((p) => {
    const q = Object.assign({}, p);
    delete q.bbox;
    return q;
  });
  // 焊盘 60×30、旋转 90° → AABB 变成 30×60，中心 (120,175)：x 105..135、y 145..205
  copper.pads[0] = Object.assign(copper.pads[0], { x: 120, y: 175, rotation: 90, shapeWidth: 60, shapeHeight: 30 });
  copper.pads[1] = Object.assign(copper.pads[1], { x: 400, y: 175, rotation: 0, shapeWidth: 30, shapeHeight: 30 });
  const r = runAesthetics(silkFiles(realSilkEvidence([realSilkItem()]), copper));
  const f = H.hasCode(r.json.findings, 'A006', 'shape 路径也应判出压焊盘', 'error');
  H.eq(f.padRectSource, 'shapeWidth/shapeHeight+rotation', '应标明外形来自 shape 推导');
});

s.test('A006：焊盘外形完全不可用 → 阻断"无法判定"，不用 width||20 假默认', () => {
  const copper = realCopperForSilk();
  copper.pads = copper.pads.map((p) => {
    const q = Object.assign({}, p);
    delete q.bbox; delete q.shapeWidth; delete q.shapeHeight; delete q.width; delete q.height;
    return q;
  });
  const r = runAesthetics(silkFiles(realSilkEvidence([realSilkItem()]), copper));
  const hits = r.json.findings.filter((f) => f.code === 'A006' && /外形不可用/.test(f.msg));
  H.eq(hits.length, 2, `两只焊盘都应报"无法判定"，实际 ${JSON.stringify(r.json.findings.filter((f) => f.code === 'A006'))}`);
});

s.test('A007：真实字高 45/线宽 6 达标 → 不报；阈值抬高到 50/8 → 按真实值报', () => {
  const ok = runAesthetics(silkFiles(realSilkEvidence([realSilkItem()])));
  H.ok(!ok.json.findings.some((f) => f.code === 'A007'), `真实值达标不该报 A007：${JSON.stringify(ok.json.findings.filter((f) => f.code === 'A007'))}`);

  const files = silkFiles(realSilkEvidence([realSilkItem()]));
  files.constraints = { aesthetics: { gridMil: 25, edgeClearanceMil: 20, silkMinHeightMil: 50, silkMinLineWidthMil: 8 } };
  const strict = runAesthetics(files);
  const msgs = strict.json.findings.filter((f) => f.code === 'A007').map((f) => f.msg);
  H.ok(msgs.some((m) => /字高 45mil 小于 50mil/.test(m)), `应按真实字高判定：${JSON.stringify(msgs)}`);
  H.ok(msgs.some((m) => /线宽 6mil 小于 8mil/.test(m)), `应按真实线宽判定：${JSON.stringify(msgs)}`);
});

s.test('A007：heightMil/lineWidthMil 为 null 或带 getError → 按"未获取"阻断，不当达标', () => {
  const nullish = realSilkItem({ heightMil: null, lineWidthMil: null, getError: { fontSize: 'getState_FontSize is not a function', lineWidth: 'boom' } });
  const r = runAesthetics(silkFiles(realSilkEvidence([nullish], { summary: { itemsWithGetError: 1 } })));
  const msgs = r.json.findings.filter((f) => f.code === 'A007').map((f) => f.msg);
  H.ok(msgs.some((m) => /字高未获取/.test(m)), `字高未获取必须阻断：${JSON.stringify(msgs)}`);
  H.ok(msgs.some((m) => /线宽未获取/.test(m)), `线宽未获取必须阻断：${JSON.stringify(msgs)}`);
});

s.test('A006/A007/A008：silkscreen.json available=false / 损坏 / 字段非法 → 一律阻断', () => {
  const cases = [
    ['available=false', realSilkEvidence([realSilkItem()], { available: false, notAvailable: 'silkscreen', items: [], reason: 'pcb_PrimitiveAttribute.getAll 失败：UNSUPPORTED' })],
    ['units 非法', realSilkEvidence([realSilkItem()], { units: 'mm' })],
    ['items 非数组', realSilkEvidence([realSilkItem()], { items: {} })],
    ['未知 schema', realSilkEvidence([realSilkItem()], { schema: 'pcb-exec/silkscreen/9' })],
  ];
  for (const [name, silk] of cases) {
    const r = runAesthetics(silkFiles(silk));
    for (const code of ['A006', 'A007', 'A008']) {
      H.hasCode(r.json.findings, code, `${name} 时 ${code} 必须阻断`, 'error');
    }
    const f = r.json.findings.find((x) => x.code === 'A006');
    H.ok(/silkscreen\.json/.test(f.msg) || /丝印证据不可用/.test(f.msg) || /schema/.test(f.msg), `${name}：消息应说明证据问题，实际「${f.msg}」`);
  }
  const corrupt = goodAestheticFiles({ 'exec/silkscreen.json': '{ not json' });
  const rc = runAesthetics(corrupt);
  H.hasCode(rc.json.findings, 'A006', '损坏文件必须阻断', 'error');
  H.ok(/损坏/.test(rc.json.findings.find((f) => f.code === 'A006').msg), '消息应说明损坏');
});

s.test('A006：缺 exec/silkscreen.json → 保持缺证据阻断（语义未变）', () => {
  const files = goodAestheticFiles();
  delete files['exec/silkscreen.json'];
  const r = runAesthetics(files);
  for (const code of ['A006', 'A007', 'A008']) H.hasCode(r.json.findings, code, `缺丝印证据必须报 ${code}`, 'error');
});

s.test('A006/A007：旧结构 silkscreen.json（无 schema）仍按旧语义消费', () => {
  const legacy = {
    items: [
      { ref: 'J1', text: 'J1 PIN1 +', bbox: { x1: 20, y1: 20, x2: 30, y2: 30 }, heightMil: 40, lineWidthMil: 6, layer: 'top', pin1: true, polarity: true },
    ],
  };
  const files = goodAestheticFiles({ 'exec/silkscreen.json': legacy });
  const r = runAesthetics(files);
  H.noCode(r.json.findings, 'A006', '旧结构的合法丝印不该报 A006');
  H.noCode(r.json.findings, 'A007', '旧结构的字高/线宽达标不该报 A007');
  H.noCode(r.json.findings, 'A008', '旧结构带 pin1/polarity 时不该报 A008');
});

s.test('A006：退化 bbox(0,0,0,0) 的丝印项不算可用，也不在原点制造假重叠', () => {
  const a = realSilkItem({ id: 'silk-a', bbox: { x1: 0, y1: 0, x2: 0, y2: 0, source: 'findPrimitives' } });
  const b = realSilkItem({ id: 'silk-b', text: 'J1', ref: 'J1', bbox: { x1: 0, y1: 0, x2: 0, y2: 0, source: 'findPrimitives' } });
  const r = runAesthetics(silkFiles(realSilkEvidence([a, b])));
  const missing = r.json.findings.filter((f) => f.code === 'A006' && /缺可用 bbox/.test(f.msg));
  H.eq(missing.length, 2, '两条退化 bbox 都要报缺 bbox');
  H.ok(!r.json.findings.some((f) => f.code === 'A006' && /重叠/.test(f.msg)), '退化 bbox 不得互相判重叠');
});

s.test('A008：连接器只有位号丝印（真实证据 pin1/polarity 为 null）→ 仍报缺 1 脚标识', () => {
  const j1 = realSilkItem({ id: 'silk-j1', text: 'J1', ref: 'J1', bbox: { x1: 255, y1: 175, x2: 300, y2: 211.1, source: 'findPrimitives' } });
  const r = runAesthetics(silkFiles(realSilkEvidence([j1])));
  const f = H.hasCode(r.json.findings, 'A008', '真实证据没有 pin1 字段时必须报缺 1 脚', 'error');
  H.ok(/1 脚标识/.test(f.msg) && /丝印侧 pin1 证据未获取/.test(f.msg), `应说明丝印侧 pin1 证据未获取，实际「${f.msg}」`);
});

s.test('A008：丝印文本含 PIN1 与极性 → 不报', () => {
  const j1 = realSilkItem({ id: 'silk-j1', kind: 'string', text: 'J1 PIN1 +', ref: null, key: null, bbox: { x1: 255, y1: 175, x2: 320, y2: 211.1, source: 'findPrimitives' } });
  const r = runAesthetics(silkFiles(realSilkEvidence([j1])));
  H.noCode(r.json.findings, 'A008', '文本已含 PIN1 与极性时不该报 A008');
});

// ---- P3.9b：A005 外形边界判定（不再用中心点）
// 丝印规范化层与真机采样 fixture 直接复用 pcb-exec 的实现与假 CLI，避免两处各写一份。
const SILK_LIB = require('../../pcb-exec/scripts/lib/silkscreen');
const FAKE_SILK_RAW = () => require('../../pcb-exec/tests/lib/fake-cli').defaultSilkscreen();

/** 只含指定铜对象的 copper（counts 与数组长度一致，避免 E008 干扰）。 */
function copperObjs({ pads = [], vias = [], lines = [], arcs = [] }) {
  return {
    boardOutline: { x1: 0, y1: 0, x2: 500, y2: 350 },
    counts: { lines: lines.length, arcs: arcs.length, vias: vias.length, pads: pads.length, components: 1, pours: 0, poured: 0 },
    lines, arcs, vias, pads,
    components: [{ id: 'C1', designator: 'R1', x: 250, y: 175, rotation: 0 }],
    pours: [], poured: [],
  };
}

function a005Of(r) {
  return r.json.findings.filter((f) => f.code === 'A005');
}

s.test('A005：焊盘中心达标但外形越界 → 必须阻断（中心点判据的漏网案例）', () => {
  // 中心 x=480 → 旧判据间距 20mil（阈值 20，达标）；真实外形右边界 505 已出板 5mil
  const copper = copperObjs({
    pads: [Object.assign(smdPad('P1', 'NET_A', 480, 175), {
      bbox: { left: 455, right: 505, top: 192, bottom: 158, source: 'findPrimitives:ComponentPad' },
    })],
  });
  const files = aestheticFilesWithBoard({ 'exec/copper.json': copper });
  delete files['exec/board-outline.json'];
  const r = runAesthetics(files);
  const a5 = a005Of(r);
  H.eq(a5.length, 1, `外形越界必须报一条：${JSON.stringify(a5)}`);
  H.eq(a5[0].clearanceMil, -5, '间距应为 -5mil（已出板）');
  H.eq(a5[0].rectSource, 'findPrimitives:ComponentPad', '应标明外形来自真实 bbox');
  H.eq(a5[0].id, 'P1', '应点名焊盘');
});

s.test('A005：焊盘外形（shape 路径 + 旋转）贴边 → 阻断；板中央 → 不报', () => {
  // 无 bbox，用 shapeWidth/shapeHeight + rotation=90 算 AABB：60×30 旋转后占 30×60
  const near = copperObjs({
    pads: [Object.assign(smdPad('P1', 'NET_A', 20, 175), {
      bbox: null, shapeWidth: 60, shapeHeight: 30, rotation: 90, x: 20, y: 175,
    })],
  });
  const f1 = aestheticFilesWithBoard({ 'exec/copper.json': near });
  delete f1['exec/board-outline.json'];
  const r1 = runAesthetics(f1);
  const a1 = a005Of(r1);
  H.eq(a1.length, 1, `旋转后 AABB 左边界应贴边：${JSON.stringify(a1)}`);
  H.eq(a1[0].rectSource, 'shapeWidth/shapeHeight+rotation', '应标明外形来自 shape 推导');
  // 60×30 旋转 90° 后 AABB 半宽 = (60·cos90 + 30·sin90)/2 = 15 → 左边界 20−15 = 5mil < 20mil
  H.eq(a1[0].clearanceMil, 5, '旋转后 AABB 半宽 15mil，左边界 5mil');

  const center = copperObjs({
    pads: [Object.assign(smdPad('P2', 'NET_B', 250, 175), { bbox: null, shapeWidth: 60, shapeHeight: 30, rotation: 90 })],
  });
  const f2 = aestheticFilesWithBoard({ 'exec/copper.json': center });
  delete f2['exec/board-outline.json'];
  H.noCode(runAesthetics(f2).json.findings, 'A005', '板中央的焊盘不该报');
});

s.test('A005：via 用 diameter/2 外扩判边界（达标 / 不足 / 出板）', () => {
  const via = (id, x, diameter) => ({ id, net: 'N1', x, y: 175, holeDiameter: 12, diameter, viaType: 0 });
  const okFiles = aestheticFilesWithBoard({ 'exec/copper.json': copperObjs({ vias: [via('V1', 250, 40)] }) });
  delete okFiles['exec/board-outline.json'];
  H.noCode(runAesthetics(okFiles).json.findings, 'A005', '板中央过孔不该报');

  const nearFiles = aestheticFilesWithBoard({ 'exec/copper.json': copperObjs({ vias: [via('V2', 490, 40)] }) });
  delete nearFiles['exec/board-outline.json'];
  const a = a005Of(runAesthetics(nearFiles));
  H.eq(a.length, 1, `过孔外扩后应只剩 10mil：${JSON.stringify(a)}`);
  H.eq(a[0].kind, 'via', '应标明是 via');
  H.eq(a[0].clearanceMil, -10, '外扩右边界 510 已出板 10mil');
  H.eq(a[0].rectSource, 'via.diameter', '应标明外形来自 diameter 外扩');
});

s.test('A005：via diameter 缺失 / 为 0 / 非数值 → 阻断，不得把 null 当 0', () => {
  for (const diameter of [undefined, null, 0, -20, '40']) {
    const v = { id: 'V3', net: 'N1', x: 250, y: 175, holeDiameter: 12, viaType: 0 };
    if (diameter !== undefined) v.diameter = diameter;
    const files = aestheticFilesWithBoard({ 'exec/copper.json': copperObjs({ vias: [v] }) });
    delete files['exec/board-outline.json'];
    const a = a005Of(runAesthetics(files));
    H.eq(a.length, 1, `diameter=${JSON.stringify(diameter)} 应判无法判定`);
    H.ok(/无法判定/.test(a[0].msg) && /diameter/.test(a[0].msg), `消息应点名 diameter，实际「${a[0].msg}」`);
  }
});

s.test('A005：line 用真实线宽外扩判两端点包围盒', () => {
  const line = (id, sx, sy, ex, ey, width) => ({ id, net: 'N1', layer: 1, startX: sx, startY: sy, endX: ex, endY: ey, width });
  const okFiles = aestheticFilesWithBoard({ 'exec/copper.json': copperObjs({ lines: [line('L1', 100, 175, 200, 175, 10)] }) });
  delete okFiles['exec/board-outline.json'];
  H.noCode(runAesthetics(okFiles).json.findings, 'A005', '板中央铜线不该报');

  const edgeFiles = aestheticFilesWithBoard({ 'exec/copper.json': copperObjs({ lines: [line('L2', 15, 175, 200, 175, 10)] }) });
  delete edgeFiles['exec/board-outline.json'];
  const a = a005Of(runAesthetics(edgeFiles));
  H.eq(a.length, 1, `线宽外扩后左边界 10mil 应报：${JSON.stringify(a)}`);
  H.eq(a[0].kind, 'line', '应标明是 line');
  H.eq(a[0].clearanceMil, 10, '左端 15 − 线宽一半 5 = 10mil');
  H.eq(a[0].rectSource, 'line.width+endpoints', '应标明外形来源');

  const noWidth = aestheticFilesWithBoard({ 'exec/copper.json': copperObjs({ lines: [{ id: 'L3', net: 'N1', layer: 1, startX: 15, startY: 175, endX: 200, endY: 175 }] }) });
  delete noWidth['exec/board-outline.json'];
  const b = a005Of(runAesthetics(noWidth));
  H.eq(b.length, 1, 'width 缺失必须阻断');
  H.ok(/无法判定/.test(b[0].msg) && /width/.test(b[0].msg), `消息应点名 width，实际「${b[0].msg}」`);
});

s.test('A005：arc 不判定但必须在 notes 里如实记录未覆盖', () => {
  const files = aestheticFilesWithBoard({
    'exec/copper.json': copperObjs({ arcs: [{ id: 'A1', net: 'N1', layer: 1 }, { id: 'A2', net: 'N2', layer: 1 }] }),
  });
  delete files['exec/board-outline.json'];
  const r = runAesthetics(files);
  H.noCode(r.json.findings, 'A005', 'arc 没有几何字段，不该凭空报间距不足');
  const note = (r.json.notes || []).find((n) => n.code === 'A005' && n.subject === 'arc');
  H.ok(!!note, '必须在 notes 里记录 arc 未纳入 A005');
  H.eq(note.status, 'not-covered', '应标 not-covered');
  H.eq(note.count, 2, '应记录未判定的 arc 条数');
  H.ok(/几何证据未获取/.test(note.msg), 'msg 应说明几何证据未获取');
});

s.test('A005：无 arc 时不产生 arc note（不制造噪音）', () => {
  const files = aestheticFilesWithBoard({ 'exec/copper.json': copperObjs({ pads: [smdPad('P1', 'NET_A', 250, 175)] }) });
  delete files['exec/board-outline.json'];
  const r = runAesthetics(files);
  H.ok(!(r.json.notes || []).some((n) => n.code === 'A005' && n.subject === 'arc'), '没有 arc 就不该有该 note');
});

s.test('A006：silk 有 items 但缺 copper.json → 阻断，不静默跳过压焊盘判定', () => {
  const files = aestheticFilesWithBoard();
  delete files['exec/copper.json'];
  const r = runAesthetics(files);
  const f = H.hasCode(r.json.findings, 'A006', '缺铜证据必须阻断', 'error');
  H.ok(/缺铜证据/.test(f.msg), `消息应说明缺铜证据，实际「${f.msg}」`);
});

s.test('A006：silk 有 items 但 copper.pads 不是数组 → 阻断', () => {
  const copper = copperObjs({ pads: [] });
  copper.pads = { P1: {} };
  copper.counts.pads = 1;
  const files = aestheticFilesWithBoard({ 'exec/copper.json': copper });
  const r = runAesthetics(files);
  const f = H.hasCode(r.json.findings, 'A006', 'pads 非数组必须阻断', 'error');
  H.ok(/pads 不是数组/.test(f.msg), `消息应点名 pads 不是数组，实际「${f.msg}」`);
});

s.test('A007：丝印 layer 未获取 → 阻断"无法判定镜像匹配"，不默认当顶层', () => {
  const item = realSilkItem({ layer: null, layerId: null, getError: { layer: 'getState_Layer is not a function' } });
  const r = runAesthetics(silkFiles(realSilkEvidence([item], { summary: { itemsWithLayerUnknown: 1, itemsWithGetError: 1 } })));
  const f = H.hasCode(r.json.findings, 'A007', '层未知必须阻断', 'error');
  H.ok(/层未获取/.test(f.msg) && /镜像/.test(f.msg), `消息应说明层未获取且无法判镜像，实际「${f.msg}」`);
});

s.test('丝印判定：layer getter 报错 → 条目保留 + itemsWithLayerUnknown 计数，不静默剔除', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SILK_RAW()));
  const target = payload.attributes.find((a) => a.key === 'Designator' && a.value === 'R1');
  target.layer = { __error: 'getState_Layer is not a function' };
  const s = SILK_LIB.normalize(payload);
  H.eq(s.available, true, 'layer 读取失败不该让整份证据不可用');
  const item = s.items.find((i) => i.text === 'R1');
  H.ok(!!item, 'layer 未知的条目必须保留，不得静默剔除');
  H.eq(item.layerId, null, 'layerId 应为 null');
  H.eq(item.layer, null, 'layer 应为 null（不得默认 top）');
  H.ok(item.getError && item.getError.layer, '应记录 getError.layer');
  H.eq(s.summary.itemsWithLayerUnknown, 1, '应统计 layer 未知条数');
  H.eq(s.summary.itemsMissingLayer, 1, '应统计 layer 缺失条数');
  H.eq(s.summary.offSilkLayerCount, 0, 'layer 未知不得计入"非丝印层"');
  H.eq(s.summary.itemCount, 2, '两条可见丝印都应保留');
});

s.test('丝印判定：layer 是数值但不在 3/4 → 仍按非丝印层剔除', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SILK_RAW()));
  const target = payload.attributes.find((a) => a.key === 'Designator' && a.value === 'R1');
  target.layer = 1;
  const s = SILK_LIB.normalize(payload);
  H.eq(s.summary.offSilkLayerCount, 1, '铜层上的属性算非丝印');
  H.eq(s.summary.itemsWithLayerUnknown, 0, '层号明确时不算未知');
  H.ok(!s.items.some((i) => i.text === 'R1'), '非丝印层不得进 items');
});

s.test('aesthetics：丝印压焊盘 → A006', () => {
  const files = goodAestheticFiles({ 'exec/silkscreen.json': { items: [{ ref: 'J1', text: 'J1 PIN1 +', bbox: { x1: 45, y1: 45, x2: 55, y2: 55 }, heightMil: 40, lineWidthMil: 6, layer: 'top', pin1: true, polarity: true }] } });
  H.hasCode(runAesthetics(files).json.findings, 'A006', '丝印压焊盘必须拦', 'error');
});

s.test('aesthetics：接口缺 1 脚标识 → A008', () => {
  const files = goodAestheticFiles({ 'exec/silkscreen.json': { items: [{ ref: 'J1', text: 'J1', bbox: { x1: 20, y1: 20, x2: 30, y2: 30 }, heightMil: 40, lineWidthMil: 6, layer: 'top' }] } });
  H.hasCode(runAesthetics(files).json.findings, 'A008', '接口标识必须拦', 'error');
});

// ---- P3.10：A003 消费真实原理图文本证据（fixture 逐字段抄自 2026-12-16 真机采样 p310-schtexts）
const SCH_TEXTS_LIB = require('../../pcb-exec/scripts/lib/sch-texts');
const FAKE_SCH_TEXTS_RAW = () => require('../../pcb-exec/tests/lib/fake-cli').defaultSchTexts();
/** 真实证据 = 真机采样 payload 过一遍真实规范化层，保证字段与生产路径完全一致。 */
const realSchTexts = (over = {}) => Object.assign(SCH_TEXTS_LIB.normalize(FAKE_SCH_TEXTS_RAW()), over);
const schTextFiles = (ev) => goodAestheticFiles({ 'exec/sch-texts.json': ev });
const a3Of = (r) => ((r.json && r.json.findings) || []).filter((f) => f.code === 'A003');

s.test('A003：真实采样证据 → 如实命中真实重叠与真实裁切', () => {
  const r = runAesthetics(schTextFiles(realSchTexts()));
  const a3 = a3Of(r);
  // 采样里 MID(400..527.469, 500..520) 与 OVERLAP(405..533.478, 502..522) 真实相交
  const ov = a3.filter((f) => /包围盒重叠/.test(f.msg));
  H.eq(ov.length, 1, `真实样本只有 1 对重叠，实际 ${JSON.stringify(a3.map((f) => f.msg))}`);
  H.ok(/P310 MID TEXT/.test(ov[0].msg) && /P310 OVERLAP/.test(ov[0].msg), '重叠消息必须点名两条真实文本');
  H.ok(ov[0].overlap && ov[0].overlap.x1 === 405 && ov[0].overlap.y1 === 502, '应给出真实相交矩形');
  // EDGE 的真实 bbox maxX=1294.996078491211 > 页面 1170 → 真实裁切
  const clip = a3.filter((f) => /裁切/.test(f.msg));
  H.eq(clip.length, 1, '真实样本只有 1 条被裁切');
  H.ok(/P310 EDGE TEXT/.test(clip[0].msg), '裁切消息必须点名真实文本');
  H.ok(Math.abs(clip[0].overflow.right - (1294.996078491211 - 1170)) < 1e-6, '超出量必须是真实数字，不四舍五入到失真');
  H.ok(/componentType='sheet'/.test(clip[0].pageRectSource || ''), '必须标明页面边界来源');
  H.eq(a3.length, 2, `不该有多余的 A003：${JSON.stringify(a3.map((f) => f.msg))}`);
});

s.test('A003：真实采样的不相交子集 → 不报重叠也不报裁切', () => {
  const ev = realSchTexts();
  // MID / ROT90 / CENTERED 三条真实样本互不相交且都在页内
  ev.items = ev.items.filter((i) => ['P310 MID TEXT', 'P310 ROT90', 'P310 CENTERED'].includes(i.text));
  ev.summary.itemCount = ev.items.length;
  const a3 = a3Of(runAesthetics(schTextFiles(ev)));
  H.eq(a3.length, 0, `不相交且在页内不该报 A003：${JSON.stringify(a3)}`);
});

s.test('A003：available=false → 阻断，且不退回旧结构消费', () => {
  const ev = realSchTexts({ available: false, notAvailable: 'schTexts', reason: '未确认已激活目标原理图页：空结果不可信' });
  // 同时塞一份"看着能过"的旧结构字段：退回旧结构就会假绿
  ev.page = Object.assign({}, ev.page, { x1: 0, y1: 0, x2: 100, y2: 100 });
  ev.items = [{ text: 'A', bbox: { x1: 1, y1: 1, x2: 9, y2: 9 } }];
  const f = H.hasCode(runAesthetics(schTextFiles(ev)).json.findings, 'A003', '不可用必须阻断', 'error');
  H.ok(/不可用/.test(f.msg) && /激活/.test(f.msg), `消息应带真实原因，实际「${f.msg}」`);
});

s.test('A003：文件损坏 / 未知 schema / units 不对 / items 非数组 → 一律阻断', () => {
  const bad = H.hasCode(runAesthetics(schTextFiles('{ 这不是 JSON')).json.findings, 'A003', '损坏必须阻断', 'error');
  H.ok(/损坏/.test(bad.msg), `应说明损坏，实际「${bad.msg}」`);
  const unknown = H.hasCode(runAesthetics(schTextFiles(realSchTexts({ schema: 'pcb-exec/sch-texts/9' }))).json.findings, 'A003', '未知 schema 必须阻断', 'error');
  H.ok(/不认识/.test(unknown.msg) && /sch-texts\/9/.test(unknown.msg), '应点名不认识的 schema');
  const units = H.hasCode(runAesthetics(schTextFiles(realSchTexts({ units: 'mil' }))).json.findings, 'A003', '单位不是 0.01inch 必须阻断', 'error');
  H.ok(/0\.01inch/.test(units.msg), '应写明原理图单位');
  const items = H.hasCode(runAesthetics(schTextFiles(realSchTexts({ items: {} }))).json.findings, 'A003', 'items 非数组必须阻断', 'error');
  H.ok(/items/.test(items.msg), '应点名 items');
});

s.test('A003：缺 exec/sch-texts.json → 保持原「缺证据」语义', () => {
  const files = goodAestheticFiles();
  delete files['exec/sch-texts.json'];
  const f = H.hasCode(runAesthetics(files).json.findings, 'A003', '缺证据必须阻断', 'error');
  H.ok(/缺原理图文本/.test(f.msg), `应保持原缺证据语义，实际「${f.msg}」`);
});

s.test('A003：无 schema 的旧 sch-texts.json 仍按旧结构兼容消费', () => {
  // 旧结构：page + items[].bbox，没有 schema/available/units —— 行为必须与升级前一致
  const clean = goodAestheticFiles(); // 默认就是旧结构且干净
  H.eq(a3Of(runAesthetics(clean)).length, 0, '旧结构干净样本不该被新校验拦');
  const overlap = goodAestheticFiles({ 'exec/sch-texts.json': { page: { x1: 0, y1: 0, x2: 100, y2: 100 }, items: [{ text: 'A', bbox: { x1: 0, y1: 0, x2: 10, y2: 10 } }, { text: 'B', bbox: { x1: 5, y1: 5, x2: 15, y2: 15 } }] } });
  H.hasCode(runAesthetics(overlap).json.findings, 'A003', '旧结构重叠仍要拦', 'error');
  const clip = goodAestheticFiles({ 'exec/sch-texts.json': { page: { x1: 0, y1: 0, x2: 100, y2: 100 }, items: [{ text: 'A', bbox: { x1: 90, y1: 90, x2: 120, y2: 99 } }] } });
  H.hasCode(runAesthetics(clip).json.findings, 'A003', '旧结构裁切仍要拦', 'error');
});

s.test('A003：单项 bbox 缺失 / getError / 退化 → 该项报「未获取」并阻断', () => {
  const ev = realSchTexts();
  ev.items = ev.items.filter((i) => i.text === 'P310 MID TEXT');
  ev.summary.itemCount = 1;
  ev.items[0].bbox = null;
  ev.items[0].getError = { bbox: 'getPrimitivesBBox 返回 undefined（激活文档非原理图页 / id 不存在），bbox 未获取' };
  ev.summary.itemsMissingBBox = 1;
  const f = H.hasCode(runAesthetics(schTextFiles(ev)).json.findings, 'A003', 'bbox 未获取必须阻断', 'error');
  H.ok(/包围盒未获取/.test(f.msg), `应说明未获取，实际「${f.msg}」`);
  H.ok(/不得按字数/.test(f.fix || ''), '修复建议必须禁止估算文本宽高');
  H.eq(f.id, 'fa317fc9a0fc245a', '应点名是哪一条文本');
  // 退化 bbox（零宽）同样不得参与判定
  const deg = realSchTexts();
  deg.items = deg.items.filter((i) => i.text === 'P310 MID TEXT');
  deg.items[0].bbox = { x1: 400, y1: 500, x2: 400, y2: 520, source: 'SCH_Primitive.getPrimitivesBBox' };
  const g = H.hasCode(runAesthetics(schTextFiles(deg)).json.findings, 'A003', '退化 bbox 必须阻断', 'error');
  H.ok(/未获取/.test(g.msg), '退化 bbox 按未获取处理');
});

s.test('A003：页面边界未获取 → 裁切子项报「无法判定」并阻断，不静默跳过', () => {
  const ev = realSchTexts();
  ev.page = Object.assign({}, ev.page, { rect: null, rectSource: null, reason: "未找到 componentType='sheet' 的图框图元；titleBlockData 只给宽高不给原点，不用 (0,0,W,H) 猜" });
  ev.summary.pageRectAvailable = false;
  const a3 = a3Of(runAesthetics(schTextFiles(ev)));
  const clip = a3.filter((f) => /无法判定文本是否被裁切/.test(f.msg));
  H.eq(clip.length, 1, `页面边界缺失必须报无法判定，实际 ${JSON.stringify(a3.map((f) => f.msg))}`);
  H.ok(/componentType='sheet'/.test(clip[0].pageReason || ''), '应带真实原因');
  H.ok(/不得用固定图纸尺寸/.test(clip[0].fix || ''), '修复建议必须禁止猜尺寸');
  // 重叠判定不受影响：真实重叠对仍要报
  H.eq(a3.filter((f) => /包围盒重叠/.test(f.msg)).length, 1, '页面边界缺失不该顺带放过重叠');
});

s.test('A003：文本证据只覆盖 1/3 页 → 其余页判不了，必须阻断', () => {
  const ev = realSchTexts();
  ev.items = ev.items.filter((i) => ['P310 MID TEXT', 'P310 ROT90', 'P310 CENTERED'].includes(i.text));
  ev.summary = Object.assign({}, ev.summary, { itemCount: 3, pageCount: 3, coveredPageCount: 1 });
  ev.page = Object.assign({}, ev.page, { pageCount: 3, coveredPageCount: 1 });
  const f = H.hasCode(runAesthetics(schTextFiles(ev)).json.findings, 'A003', '覆盖不全必须阻断', 'error');
  H.ok(/1\/3/.test(f.msg), `应写明覆盖比例，实际「${f.msg}」`);
  H.eq(f.pageCount, 3, '应带真实页数');
});

s.test('A003：网格重叠判定与朴素两两判定等价（不得漏对、不得重复）', () => {
  // 构造 14 条文本：同格相邻对、跨格长条、远距离对、完全包含、只共边（不算重叠）
  const rects = [
    { x1: 10, y1: 10, x2: 30, y2: 30 },     // 0 与 1 相交
    { x1: 20, y1: 20, x2: 40, y2: 40 },     // 1
    { x1: 500, y1: 500, x2: 520, y2: 520 }, // 2 远距离，与 3 相交
    { x1: 510, y1: 510, x2: 530, y2: 530 }, // 3
    { x1: 100, y1: 100, x2: 900, y2: 110 }, // 4 跨多格长条，与 5 相交
    { x1: 880, y1: 105, x2: 910, y2: 130 }, // 5
    { x1: 200, y1: 200, x2: 300, y2: 300 }, // 6 完全包含 7
    { x1: 220, y1: 220, x2: 240, y2: 240 }, // 7
    { x1: 300, y1: 300, x2: 320, y2: 320 }, // 8 与 6 只共边 → 不算重叠
    { x1: 700, y1: 700, x2: 720, y2: 720 }, // 9 孤立
    { x1: 705, y1: 705, x2: 715, y2: 715 }, // 10 与 9 相交（被包含）
    { x1: 50, y1: 400, x2: 60, y2: 410 },   // 11 孤立
    { x1: 55, y1: 405, x2: 65, y2: 415 },   // 12 与 11 相交
    { x1: 60, y1: 410, x2: 70, y2: 420 },   // 13 与 12 相交，与 11 只共点 → 不算
  ];
  const naive = [];
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i]; const b = rects[j];
      if (a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2) naive.push(`${i}:${j}`);
    }
  }
  const ev = realSchTexts();
  ev.items = rects.map((b, i) => ({ id: `t${i}`, text: `T${i}`, pageUuid: 'd32538a3eadedf41', x: b.x1, y: b.y1, heightUnits: 20, rotation: 0, alignMode: 3, fontName: null, bbox: Object.assign({ source: 'SCH_Primitive.getPrimitivesBBox' }, b), clipped: null, getError: null }));
  ev.summary = Object.assign({}, ev.summary, { itemCount: rects.length, itemsMissingBBox: 0, itemsWithGetError: 0 });
  const a3 = a3Of(runAesthetics(schTextFiles(ev))).filter((f) => /包围盒重叠/.test(f.msg));
  const got = a3.map((f) => {
    const i = Number(String(f.pair[0]).slice(1)); const j = Number(String(f.pair[1]).slice(1));
    return `${Math.min(i, j)}:${Math.max(i, j)}`;
  }).sort();
  H.eq(JSON.stringify(got), JSON.stringify(naive.slice().sort()), `网格结果必须与朴素两两判定完全一致；朴素=${JSON.stringify(naive)} 网格=${JSON.stringify(got)}`);
  H.eq(a3.length, new Set(got).size, '同一对不得重复报');
});

// ---- P3.11：M013 消费元件外形层实测本体包络；M014 上界不得冒充实测
const MECH_LIB = require('../../pcb-exec/scripts/lib/mech-measurements');
const FAKE_MECH_RAW = () => require('../../pcb-exec/tests/lib/fake-cli').defaultMech();
const MECH_BOARD = { x1: 0, y1: 0, x2: 500, y2: 350 };
/** 真实证据 = 真机采样 payload 过一遍真实规范化层，保证与生产路径一致。 */
const realMechEvidence = (over = {}) => Object.assign(MECH_LIB.normalize(FAKE_MECH_RAW(), { boardRect: MECH_BOARD }), over);
const mechFiles = (ev) => ({ 'exec/mech-measurements.json': ev });
const m13Of = (r) => ((r.json && r.json.findings) || []).filter((f) => f.code === 'M013');
const m14Of = (r) => ((r.json && r.json.findings) || []).filter((f) => f.code === 'M014');
/** 把 J1 的冻结外伸量改成指定值（其余沿用基准锁）。 */
function lockWithOverhang(overhangMm, minEdgeMm) {
  const lk = baseLock();
  lk.items = lk.items.map((it) => (it.ref === 'J1'
    ? Object.assign({}, it, { overhang_mm: overhangMm }, minEdgeMm === undefined ? {} : { min_edge_clearance_mm: minEdgeMm })
    : it));
  return lk;
}

s.test('M013：真实外形层实测外伸 0.5334mm 与冻结 0.8mm 不一致 → 阻断', () => {
  const r = check({ native: true, evidence: mechFiles(realMechEvidence()) });
  const f = H.hasCode(r.json.findings, 'M013', '真实实测与冻结值漂移必须拦', 'error');
  H.ok(/0\.5334/.test(f.msg), `消息必须带真实实测值，实际「${f.msg}」`);
  H.ok(/0\.8/.test(f.msg), '消息必须带冻结值');
  H.eq(f.ref, 'J1', '必须点名器件');
});

s.test('M013：真实实测与冻结值一致（0.508mm，差 0.0254 < 0.05 容差）→ 不报', () => {
  // 冻结值是轮廓几何 20mil=0.508mm；实测用含线宽的保守外包络 21mil=0.5334mm，差 0.0254mm
  const r = check({ native: true, lock: lockWithOverhang(0.508), evidence: mechFiles(realMechEvidence()) });
  H.eq(m13Of(r).length, 0, `真实实测在容差内不该报 M013：${JSON.stringify(m13Of(r))}`);
});

s.test('M013：真实实测板边间距 -0.5334mm 小于要求 0.5mm → 阻断', () => {
  const r = check({ native: true, lock: lockWithOverhang(0.508, 0.5), evidence: mechFiles(realMechEvidence()) });
  const f = H.hasCode(r.json.findings, 'M013', '本体已出板必须拦', 'error');
  H.ok(/-0\.5334/.test(f.msg), `消息必须带真实负间距，实际「${f.msg}」`);
});

s.test('M013：mech 证据不可用 / 损坏 / 未知 schema / units 不对 / 数组非法 → 一律阻断', () => {
  const unavail = H.hasCode(check({ native: true, evidence: mechFiles(realMechEvidence({ available: false, notAvailable: 'mech', reason: '元件外形层分页被截断（TRUNCATED）' })) }).json.findings, 'M013', '不可用必须阻断', 'error');
  H.ok(/TRUNCATED/.test(unavail.msg), `应带真实原因，实际「${unavail.msg}」`);
  const broken = H.hasCode(check({ native: true, evidence: mechFiles('{ 不是 JSON') }).json.findings, 'M013', '损坏必须阻断', 'error');
  H.ok(/损坏/.test(broken.msg), '应说明损坏');
  const unknown = H.hasCode(check({ native: true, evidence: mechFiles(realMechEvidence({ schema: 'pcb-exec/mech-measurements/9' })) }).json.findings, 'M013', '未知 schema 必须阻断', 'error');
  H.ok(/不认识/.test(unknown.msg), '应点名不认识的 schema');
  const units = H.hasCode(check({ native: true, evidence: mechFiles(realMechEvidence({ units: 'mil' })) }).json.findings, 'M013', 'units 不是 mm 必须阻断', 'error');
  H.ok(/mm/.test(units.msg), '应写明单位要求');
  const arr = H.hasCode(check({ native: true, evidence: mechFiles(realMechEvidence({ plug_envelopes: {} })) }).json.findings, 'M013', 'plug_envelopes 非数组必须阻断', 'error');
  H.ok(/plug_envelopes/.test(arr.msg), '应点名字段');
});

s.test('M013：缺 mech 证据文件 → 保持原「缺原生实测」语义', () => {
  const r = check({ native: true, evidence: { 'exec/other.json': {} } });
  const f = H.hasCode(r.json.findings, 'M013', '缺证据必须阻断', 'error');
  H.ok(/缺原生实测插拔包络数据/.test(f.msg), `应保持原语义，实际「${f.msg}」`);
});

s.test('M013：semantics 非 measured / source 非外形层 / bbox 退化 → 不得当实测放行', () => {
  const mk = (over) => {
    const ev = realMechEvidence();
    ev.plug_envelopes = ev.plug_envelopes.map((e) => (e.ref === 'J1' ? Object.assign({}, e, over) : e));
    return ev;
  };
  const cases = [
    [{ semantics: 'upper-bound' }, '上界'],
    [{ semantics: 'reference-only' }, '参考值'],
    [{ semantics: 'measured', source: 'findPrimitives:Component' }, 'Component 摘要'],
    [{ semantics: 'measured', source: 'manual' }, '手工'],
    [{ semantics: 'measured', bbox: null }, 'bbox 缺失'],
    [{ semantics: 'measured', bbox: { x1: 0, y1: 0, x2: 0, y2: 10 } }, 'bbox 退化'],
  ];
  for (const [over, name] of cases) {
    const r = check({ native: true, lock: lockWithOverhang(0.508), evidence: mechFiles(mk(over)) });
    const f = H.hasCode(r.json.findings, 'M013', `${name} 不得当实测放行`, 'error');
    H.ok(/不合格/.test(f.msg), `${name}：应说明证据不合格，实际「${f.msg}」`);
    H.ok(!/小于要求|不一致/.test(f.msg), `${name}：不得进入数值比较（那等于采信了伪造值）`);
  }
});

s.test('M013：legacy layout.measurements 优先且行为不变', () => {
  // legacy 给 0.8（与冻结一致）→ 不报；即使 native 证据给 0.5334 也不得抢过来改判
  const r = check({
    native: true,
    layout: { measurements: { plug_envelopes: [{ ref: 'J1', overhang_mm: 0.8, board_edge_clearance_mm: 0.5 }] } },
    evidence: mechFiles(realMechEvidence()),
  });
  H.eq(m13Of(r).length, 0, `legacy 路径必须保持原行为：${JSON.stringify(m13Of(r))}`);
  const r2 = check({
    native: true,
    layout: { measurements: { plug_envelopes: [{ ref: 'J1', overhang_mm: 1.8, board_edge_clearance_mm: 0.5 }] } },
    evidence: mechFiles(realMechEvidence()),
  });
  H.hasCode(r2.json.findings, 'M013', 'legacy 漂移仍要拦', 'error');
});

s.test('M013：非 native 模式不读 mech 证据（legacy 行为一字未改）', () => {
  const r = check({ native: false, evidence: mechFiles(realMechEvidence()) });
  H.eq(m13Of(r).length, 0, 'legacy 模式缺实测本来就不报，读了证据也不该改判');
  const r2 = check({ native: false, evidence: mechFiles('{ 坏文件') });
  H.eq(m13Of(r2).length, 0, 'legacy 模式不该因损坏的 native 证据而阻断');
});

s.test('M014：只有上界证据且上界超上限 → 阻断并明确标 upper-bound', () => {
  const r = check({
    native: true,
    layout: { clocks: [{ net: 'CLK', max_length_mil: 100 }] },
    evidence: mechFiles(realMechEvidence()),
  });
  const f = H.hasCode(r.json.findings, 'M014', '上界超上限必须拦', 'error');
  H.eq(f.semantics, 'upper-bound', '必须标明是上界');
  H.eq(f.upperBoundMil, 220.68, '必须带真实上界值');
  H.eq(f.upperBoundExceedsMax, true, '应标明已超上限');
  H.ok(/不是源→汇实测路径长度/.test(f.msg), `必须说明非实测，实际「${f.msg}」`);
});

s.test('M014：上界达标（220.68 < 上限 1000）仍必须阻断，不得放行', () => {
  const r = check({
    native: true,
    layout: { clocks: [{ net: 'CLK', max_length_mil: 1000 }] },
    evidence: mechFiles(realMechEvidence()),
  });
  const f = H.hasCode(r.json.findings, 'M014', '上界达标不得放行', 'error');
  H.eq(f.upperBoundExceedsMax, false, '上界确实没超上限');
  H.eq(f.semantics, 'upper-bound', '仍必须标上界');
  H.ok(/不得据此放行/.test(f.msg), `必须明确不放行，实际「${f.msg}」`);
});

s.test('M014：legacy clock_paths 实测语义不变（达标放行 / 超长阻断）', () => {
  const ok = check({
    native: true,
    layout: { clocks: [{ net: 'CLK', max_length_mil: 1000 }], measurements: { clock_paths: [{ net: 'CLK', length_mil: 220.68 }] } },
    evidence: mechFiles(realMechEvidence()),
  });
  H.eq(m14Of(ok).length, 0, 'legacy 实测达标必须仍放行');
  const bad = check({
    native: true,
    layout: { clocks: [{ net: 'CLK', max_length_mil: 100 }], measurements: { clock_paths: [{ net: 'CLK', length_mil: 220.68 }] } },
    evidence: mechFiles(realMechEvidence()),
  });
  H.hasCode(bad.json.findings, 'M014', 'legacy 实测超长必须仍阻断', 'error');
});

s.test('M016：有 mech 证据也不放行 —— 回路面积/反馈/去耦仍 fail-closed', () => {
  const r = check({
    native: true,
    layout: { power_requirements: [{ name: 'VBUS', max_loop_area_mm2: 50, max_feedback_length_mm: 10, decoupling_max_mm: 3 }] },
    evidence: mechFiles(realMechEvidence()),
  });
  const f = H.hasCode(r.json.findings, 'M016', '不可行子项必须仍阻断', 'error');
  H.ok(/缺测量证据/.test(f.msg), `应保持原 fail-closed 语义，实际「${f.msg}」`);
  // 证据里的不可行清单必须齐全，供「本地无证据、必须人工验证」使用
  const ev = realMechEvidence();
  for (const item of ['loop_area_mm2', 'feedback_length_mm', 'decoupling_distance_mm']) {
    H.ok(ev.notMeasured.some((n) => n.rule === 'M016' && n.item === item), `不可行清单必须含 M016.${item}`);
  }
});

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
