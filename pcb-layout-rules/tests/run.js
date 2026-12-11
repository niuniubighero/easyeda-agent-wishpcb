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

/** 跑一次 mech check。spec/lock/layout 都可覆盖。 */
function check({ spec, lock, layout } = {}) {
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

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
