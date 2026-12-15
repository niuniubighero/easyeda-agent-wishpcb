'use strict';
/**
 * pcb-placement 回归测试。
 *
 * 断言的是具体 code / exit code，不是"没报错"。每个用例都对应一条硬规则：
 * L0 必须人确认、冻结器件永不动、底面不预测旋转、L0 违规候选丢弃、
 * 字典序排序、布线失败必须能变成布局提案、预测必须能被实际铜皮复核。
 */

const path = require('path');
const fs = require('fs');
const H = require('../../pcb-flow/tests/lib/harness');
const F = require('./lib/fixtures');

const PL = H.skillScript('pcb-placement', 'placement.js');
const s = new H.Suite('pcb-placement');

function proj(files = {}) {
  const d = H.mkTmp('placement');
  for (const [rel, content] of Object.entries(files)) H.write(path.join(d, rel), content);
  return d;
}

function run(args, opts) { return H.run(PL, args, opts); }

// ---------------------------------------------------------------- constraints
s.test('完整约束 → exit 0，无 error', () => {
  const d = proj({ 'constraints.json': F.constraints() });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 0, '完整约束必须通过');
    H.eq(r.json.findings.filter((f) => f.level === 'error').length, 0, '不该有 error');
  } finally { H.rmrf(d); }
});

s.test('L0 缺 confirmed_by → C003 阻断（Agent 不许自己确认 L0）', () => {
  const c = F.constraints();
  c.levels.L0[0].confirmed_by = null;
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, '缺人确认必须非零退出');
    H.hasCode(r.json.findings, 'C003', '应报 C003', 'error');
  } finally { H.rmrf(d); }
});

s.test('L0 缺 source → C004', () => {
  const c = F.constraints();
  delete c.levels.L0[1].source;
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.hasCode(r.json.findings, 'C004', '应报 C004', 'error');
  } finally { H.rmrf(d); }
});

s.test('自然语言约束未结构化 → C005 并列出原文', () => {
  const c = F.constraints();
  c.unparsed = [{ text: 'Type-C 沉板 U 形槽内禁任何器件', source: 'req.mechanical.keepouts[0]' }];
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, '未结构化约束必须阻断');
    const hit = H.hasCode(r.json.findings, 'C005', '应报 C005', 'error');
    H.ok(hit.items.length === 1 && /Type-C/.test(hit.items[0]), 'C005 必须带上原文');
  } finally { H.rmrf(d); }
});

s.test('未知 kind → C002', () => {
  const c = F.constraints();
  c.levels.L0.push({ id: 'x', kind: 'vibes', source: 's', confirmed_by: 'u' });
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.hasCode(r.json.findings, 'C002', '应报 C002', 'error');
  } finally { H.rmrf(d); }
});

s.test('L0 内部冲突（同一器件锁到两个面）→ C006', () => {
  const c = F.constraints();
  c.levels.L0.push({ id: 'sensor-front', kind: 'side_fixed', ref: 'U3', side: 'top', source: 's', confirmed_by: 'u' });
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.hasCode(r.json.findings, 'C006', '应报 C006', 'error');
  } finally { H.rmrf(d); }
});

s.test('期望类别缺失 → C013 点名（warn，不阻断）', () => {
  const c = F.constraints();
  c.expected_categories = ['display_connector', 'sensor', 'button', 'external_port', 'antenna'];
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 0, 'warn 不该阻断');
    const hit = H.hasCode(r.json.findings, 'C013', '应报 C013', 'warn');
    H.ok(hit.missing.includes('antenna'), '必须点名缺 antenna');
  } finally { H.rmrf(d); }
});

s.test('derive：文本 keepout 进 unparsed，L0 全部待人确认', () => {
  const d = proj({ 'req.json': F.req() });
  try {
    const out = path.join(d, 'constraints.json');
    const r = run(['constraints', 'derive', '--req', path.join(d, 'req.json'), '--out', out, '--json']);
    H.code(r, 0, 'derive 本身不该失败');
    const c = JSON.parse(fs.readFileSync(out, 'utf8'));
    H.eq(c.unparsed.length, 2, '两条文本 keepout 必须进 unparsed');
    H.ok(c.levels.L0.every((x) => x.confirmed_by === null), '派生的 L0 一律不许自带确认');
    H.ok(c.board.assumed, '圆板框圆心是假定值，必须标出来');

    const chk = run(['constraints', 'check', '--constraints', out, '--json']);
    H.code(chk, 1, '草案必须被拦下');
    H.hasCode(chk.json.findings, 'C003', '草案缺人确认');
    H.hasCode(chk.json.findings, 'C005', '草案有未结构化约束');
    H.hasCode(chk.json.findings, 'C011', '板框假定值必须提示', 'warn');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- electrical（P3.3：显式 viaAnnularMin 链路）
const GOOD_ER = {
  via_annular_min_mil: 5,
  via_annular_source: 'frozen',
  via_annular_evidence: '用户 2026-12-15 冻结：制造厂规格最小环距 5mil',
  confirmed_by: 'user@2026-12-15',
};

s.test('derive：req.electrical_rules 完整 → constraints.electrical.viaAnnularMin 原样传播', () => {
  const req = F.req();
  req.electrical_rules = { ...GOOD_ER };
  const d = proj({ 'req.json': req });
  try {
    const out = path.join(d, 'constraints.json');
    const r = run(['constraints', 'derive', '--req', path.join(d, 'req.json'), '--out', out, '--json']);
    H.code(r, 0, 'derive 不该失败');
    const c = JSON.parse(fs.readFileSync(out, 'utf8'));
    H.ok(c.electrical && c.electrical.viaAnnularMin, '必须生成 electrical.viaAnnularMin');
    H.eq(c.electrical.viaAnnularMin.value, 5, 'value 必须是数值 5');
    H.eq(c.electrical.viaAnnularMin.unit, 'mil', 'unit 固定 mil');
    H.eq(c.electrical.viaAnnularMin.source, 'frozen', 'source 必须原样带过来');
    H.ok(!!c.electrical.viaAnnularMin.evidence, 'evidence 必须带过来');
    H.eq(c.electrical.viaAnnularMin.confirmed_by, 'user@2026-12-15', 'confirmed_by 必须带过来');
  } finally { H.rmrf(d); }
});

s.test('derive：electrical_rules 全 null → 不生成 electrical 字段（null ≠ 0）', () => {
  const req = F.req();
  req.electrical_rules = { via_annular_min_mil: null, via_annular_source: null, via_annular_evidence: null, confirmed_by: null };
  const d = proj({ 'req.json': req });
  try {
    const out = path.join(d, 'constraints.json');
    H.code(run(['constraints', 'derive', '--req', path.join(d, 'req.json'), '--out', out, '--json']), 0, 'derive 不该失败');
    const c = JSON.parse(fs.readFileSync(out, 'utf8'));
    H.eq(c.electrical, undefined, '未提供阈值就不该凭空造 electrical 字段');
  } finally { H.rmrf(d); }
});

s.test('check：electrical.viaAnnularMin 三件套齐 → 不新增 error', () => {
  const c = F.constraints();
  c.electrical = { viaAnnularMin: { value: 5, unit: 'mil', source: 'frozen', evidence: '制造厂规格', confirmed_by: 'user@2026-12-15' } };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 0, `合规阈值不该阻断：${JSON.stringify(r.json.findings)}`);
    H.ok(!r.json.findings.some((f) => ['C033', 'C034'].includes(f.code)), '不该报 C033/C034');
  } finally { H.rmrf(d); }
});

s.test('check：electrical 缺省 → 不影响通过（可选项）', () => {
  const c = F.constraints();
  H.eq(c.electrical, undefined, 'fixture 本身不该带 electrical');
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 0, '没有 electrical 也必须通过');
  } finally { H.rmrf(d); }
});

s.test('check：viaAnnularMin.value = null → C034（null ≠ 0，要表达未提供请删字段）', () => {
  const c = F.constraints();
  c.electrical = { viaAnnularMin: { value: null, unit: 'mil', source: 'frozen', evidence: 'x', confirmed_by: 'u' } };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, '非法阈值必须阻断');
    H.hasCode(r.json.findings, 'C034', '应报 C034', 'error');
  } finally { H.rmrf(d); }
});

s.test('check：viaAnnularMin.value = 0 → C034', () => {
  const c = F.constraints();
  c.electrical = { viaAnnularMin: { value: 0, unit: 'mil', source: 'user', evidence: 'x', confirmed_by: 'u' } };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.hasCode(r.json.findings, 'C034', '0mil 环距非法', 'error');
  } finally { H.rmrf(d); }
});

s.test('check：viaAnnularMin.source 非法 → C034（只允许 user|frozen）', () => {
  const c = F.constraints();
  c.electrical = { viaAnnularMin: { value: 5, unit: 'mil', source: 'agent-guess', evidence: 'x', confirmed_by: 'u' } };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, 'Agent 推测来源必须阻断');
    H.hasCode(r.json.findings, 'C034', '应报 C034', 'error');
  } finally { H.rmrf(d); }
});

s.test('check：viaAnnularMin 缺 evidence → C034', () => {
  const c = F.constraints();
  c.electrical = { viaAnnularMin: { value: 5, unit: 'mil', source: 'user', evidence: '', confirmed_by: 'u' } };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.hasCode(r.json.findings, 'C034', '缺出处必须阻断', 'error');
  } finally { H.rmrf(d); }
});

s.test('check：viaAnnularMin 缺 confirmed_by → C033（人确认不可省）', () => {
  const c = F.constraints();
  c.electrical = { viaAnnularMin: { value: 5, unit: 'mil', source: 'user', evidence: 'x', confirmed_by: null } };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, '缺人确认必须阻断');
    H.hasCode(r.json.findings, 'C033', '应报 C033', 'error');
  } finally { H.rmrf(d); }
});

s.test('check：unit 不是 mil → C034', () => {
  const c = F.constraints();
  c.electrical = { viaAnnularMin: { value: 0.127, unit: 'mm', source: 'user', evidence: 'x', confirmed_by: 'u' } };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.hasCode(r.json.findings, 'C034', '单位必须锁死 mil', 'error');
  } finally { H.rmrf(d); }
});

s.test('check：旧平铺格式缺 viaAnnularMinSource → C034', () => {
  const c = F.constraints();
  c.electrical = { viaAnnularMinMil: 5 };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.hasCode(r.json.findings, 'C034', '平铺格式也必须给来源', 'error');
  } finally { H.rmrf(d); }
});

// ---- P3.8c：padAnnularMin（E010 通孔焊盘环距）传播与校验，与 viaAnnularMin 同构
const GOOD_PAD_ER = {
  pad_annular_min_mil: 6,
  pad_annular_source: 'frozen',
  pad_annular_evidence: '用户 2026-12-16 冻结：制造厂规格通孔焊盘最小环距 6mil',
};

function padAnnular(value = 6, over = {}) {
  return {
    value,
    unit: 'mil',
    source: 'frozen',
    evidence: '用户 2026-12-16 冻结：制造厂规格通孔焊盘最小环距 6mil',
    confirmed_by: 'user@2026-12-16',
    ...over,
  };
}

s.test('derive：req.electrical_rules.pad_annular_* → constraints.electrical.padAnnularMin 原样传播', () => {
  const req = F.req();
  req.electrical_rules = { ...GOOD_PAD_ER, confirmed_by: 'user@2026-12-16' };
  const d = proj({ 'req.json': req });
  try {
    const out = path.join(d, 'constraints.json');
    H.code(run(['constraints', 'derive', '--req', path.join(d, 'req.json'), '--out', out, '--json']), 0, 'derive 不该失败');
    const c = JSON.parse(fs.readFileSync(out, 'utf8'));
    H.ok(c.electrical && c.electrical.padAnnularMin, '必须生成 electrical.padAnnularMin');
    H.eq(c.electrical.padAnnularMin.value, 6, 'value 原样');
    H.eq(c.electrical.padAnnularMin.unit, 'mil', 'unit 固定 mil');
    H.eq(c.electrical.padAnnularMin.source, 'frozen', 'source 原样');
    H.ok(!!c.electrical.padAnnularMin.evidence, 'evidence 原样');
    H.eq(c.electrical.padAnnularMin.confirmed_by, 'user@2026-12-16', 'confirmed_by 共用同一字段');
    H.eq(c.electrical.viaAnnularMin, undefined, 'via 阈值为空时不该凭空生成');
  } finally { H.rmrf(d); }
});

s.test('derive：via 与 pad 阈值同时存在 → 两条都传播', () => {
  const req = F.req();
  req.electrical_rules = {
    via_annular_min_mil: 5, via_annular_source: 'user', via_annular_evidence: '制造厂规格 5mil',
    ...GOOD_PAD_ER, confirmed_by: 'user@2026-12-16',
  };
  const d = proj({ 'req.json': req });
  try {
    const out = path.join(d, 'constraints.json');
    H.code(run(['constraints', 'derive', '--req', path.join(d, 'req.json'), '--out', out, '--json']), 0, 'derive 不该失败');
    const c = JSON.parse(fs.readFileSync(out, 'utf8'));
    H.eq(c.electrical.viaAnnularMin.value, 5, 'via 阈值应传播');
    H.eq(c.electrical.viaAnnularMin.source, 'user', 'via 来源应传播');
    H.eq(c.electrical.padAnnularMin.value, 6, 'pad 阈值应传播');
    H.eq(c.electrical.padAnnularMin.confirmed_by, 'user@2026-12-16', '两条共用人确认');
  } finally { H.rmrf(d); }
});

s.test('derive：pad_annular_min_mil 为 null → 不生成 padAnnularMin（null ≠ 0）', () => {
  const req = F.req();
  req.electrical_rules = { pad_annular_min_mil: null, pad_annular_source: null, pad_annular_evidence: null, confirmed_by: null };
  const d = proj({ 'req.json': req });
  try {
    const out = path.join(d, 'constraints.json');
    H.code(run(['constraints', 'derive', '--req', path.join(d, 'req.json'), '--out', out, '--json']), 0, 'derive 不该失败');
    const c = JSON.parse(fs.readFileSync(out, 'utf8'));
    H.eq(c.electrical, undefined, '两条阈值都为空时不该生成 electrical');
  } finally { H.rmrf(d); }
});

s.test('check：padAnnularMin 三件套齐 → 不新增 error', () => {
  const c = F.constraints();
  c.electrical = { padAnnularMin: padAnnular() };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 0, `合规阈值不该阻断：${JSON.stringify(r.json.findings)}`);
    H.ok(!r.json.findings.some((f) => ['C035', 'C036'].includes(f.code)), '不该报 C035/C036');
  } finally { H.rmrf(d); }
});

s.test('check：padAnnularMin 缺 confirmed_by → C035（人确认不可省）', () => {
  const c = F.constraints();
  c.electrical = { padAnnularMin: padAnnular(6, { confirmed_by: null }) };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, '缺人确认必须阻断');
    H.hasCode(r.json.findings, 'C035', '应报 C035', 'error');
    H.noCode(r.json.findings, 'C033', 'C033 只属于 viaAnnularMin，不该串码');
  } finally { H.rmrf(d); }
});

s.test('check：padAnnularMin 的 value/unit/source/evidence 非法 → C036', () => {
  const cases = [
    ['value=null', padAnnular(null)],
    ['value=0', padAnnular(0)],
    ['value 非数值', padAnnular('6')],
    ['unit=mm', padAnnular(6, { unit: 'mm' })],
    ['source=agent-guess', padAnnular(6, { source: 'agent-guess' })],
    ['source 缺失', padAnnular(6, { source: null })],
    ['evidence 空串', padAnnular(6, { evidence: '' })],
  ];
  for (const [name, vam] of cases) {
    const c = F.constraints();
    c.electrical = { padAnnularMin: vam };
    const d = proj({ 'constraints.json': c });
    try {
      const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
      H.code(r, 1, `${name} 必须阻断`);
      H.hasCode(r.json.findings, 'C036', `${name} 应报 C036`, 'error');
    } finally { H.rmrf(d); }
  }
});

s.test('check：padAnnularMin 不是对象 → C036，并提示 null ≠ 0', () => {
  const c = F.constraints();
  c.electrical = { padAnnularMin: null };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, 'null 不是合法阈值对象');
    const f = H.hasCode(r.json.findings, 'C036', '应报 C036', 'error');
    H.ok(/null ≠ 0/.test(f.msg), '消息应说明 null ≠ 0');
  } finally { H.rmrf(d); }
});

s.test('check：viaAnnularMin 与 padAnnularMin 各自报错不串码', () => {
  const c = F.constraints();
  c.electrical = {
    viaAnnularMin: padAnnular(5, { confirmed_by: null }),
    padAnnularMin: padAnnular(6, { source: 'agent-guess' }),
  };
  const d = proj({ 'constraints.json': c });
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, '两条都非法必须阻断');
    H.hasCode(r.json.findings, 'C033', 'via 缺确认 → C033', 'error');
    H.hasCode(r.json.findings, 'C036', 'pad 来源非法 → C036', 'error');
    H.noCode(r.json.findings, 'C035', 'pad 有 confirmed_by，不该报 C035');
  } finally { H.rmrf(d); }
});

s.test('explain：C035 / C036 已登记进 RULE_DOC', () => {
  const r35 = run(['explain', 'C035']);
  H.code(r35, 0, 'C035 应可解释');
  H.ok(/padAnnularMin/.test(r35.stdout) && /confirmed_by/.test(r35.stdout), 'C035 说明应点名 padAnnularMin.confirmed_by');
  const r36 = run(['explain', 'C036']);
  H.code(r36, 0, 'C036 应可解释');
  H.ok(/padAnnularMin/.test(r36.stdout), 'C036 说明应点名 padAnnularMin');
});

// ---------------------------------------------------------------- candidates
function candEnv(over = {}) {
  const d = proj({
    'constraints.json': F.constraints(over),
    'pcb-dump.json': F.scene(),
    'pcb-place.json': F.place(),
  });
  return d;
}

s.test('candidates：冻结器件一个都不许动，底面不许预测旋转', () => {
  const d = candEnv();
  try {
    const r = run(['candidates', '--place', path.join(d, 'pcb-place.json'), '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'), '--n', '8', '--seed', '7', '--out', path.join(d, 'layout'), '--json']);
    H.code(r, 0, '生成候选不该失败');
    H.ok(r.json.written.length > 0, '必须写出候选');
    const frozen = new Set(['J2', 'U3', 'SW1', 'J1']);
    for (const w of r.json.written) {
      for (const del of w.deltas) {
        H.ok(!frozen.has(del.ref), `冻结器件 ${del.ref} 被移动了（${w.id}）`);
        if (['U3', 'J1'].includes(del.ref)) H.eq(del.drot || 0, 0, '底面器件不许预测旋转');
      }
    }
    H.ok(r.json.movable.every((x) => !frozen.has(x)), '可动清单里不该有冻结器件');
  } finally { H.rmrf(d); }
});

s.test('candidates：同 seed 可复现', () => {
  const d = candEnv();
  try {
    const args = (out) => ['candidates', '--place', path.join(d, 'pcb-place.json'), '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'), '--n', '6', '--seed', '3', '--out', out, '--json'];
    const a = run(args(path.join(d, 'l1')));
    const b = run(args(path.join(d, 'l2')));
    H.eq(JSON.stringify(a.json.written.map((w) => w.deltas)), JSON.stringify(b.json.written.map((w) => w.deltas)),
      '同 seed 必须给出同一批候选');
  } finally { H.rmrf(d); }
});

s.test('candidates：L0 违规候选必须丢弃（把可动器件全冻住 → C040）', () => {
  const c = F.constraints();
  for (const ref of ['U1', 'U2', 'U9']) {
    c.levels.L0.push({ id: `pin-${ref}`, kind: 'at_fixed', ref, x: 0, y: 0, tolerance_mm: 0, source: 'test', confirmed_by: 'test' });
  }
  const d = candEnv(c);
  try {
    const r = run(['candidates', '--place', path.join(d, 'pcb-place.json'), '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'), '--n', '4', '--out', path.join(d, 'layout'), '--json']);
    H.code(r, 1, '没有可动器件必须非零退出');
    H.hasCode(r.json.findings, 'C040', '应报 C040', 'error');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- score
function layoutDir(d, metas) {
  for (const [id, deltas] of Object.entries(metas)) {
    H.write(path.join(d, 'layout', id, 'meta.json'), { schema: 'pcb-placement/candidate/1', id, seed: 1, deltas });
  }
  return path.join(d, 'layout');
}

s.test('score：L0 违规候选排最后，blocked 少的排前面', () => {
  const d = candEnv();
  try {
    const dir = layoutDir(d, {
      layout_v01: [],
      layout_v02: [{ ref: 'U1', dx: 0.5, dy: 0, drot: 0, kind: 'nudge' }],
      layout_v03: [{ ref: 'J2', dx: 2, dy: 0, drot: 0, kind: 'nudge' }],
    });
    const r = run(['score', '--dir', dir, '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 0, '有可用候选就不该失败');
    const byId = Object.fromEntries(r.json.candidates.map((x) => [x.id, x]));
    H.ok(byId.layout_v03.l0.violations > 0, '挪动冻结器件 J2 必须判 L0 违规');
    H.eq(r.json.ranking[r.json.ranking.length - 1].id, 'layout_v03', 'L0 违规必须排最后');
    H.ok(byId.layout_v02.l2.meanFree >= byId.layout_v01.l2.meanFree, '把 U1 挪向缺口应让出口变多');
    H.ok(fs.existsSync(path.join(dir, 'score.json')), '必须写出 score.json');
  } finally { H.rmrf(d); }
});

s.test('score：全部候选违反 L0 → C041 阻断', () => {
  const d = candEnv();
  try {
    const dir = layoutDir(d, { layout_v01: [{ ref: 'J2', dx: 3, dy: 0, drot: 0, kind: 'nudge' }] });
    const r = run(['score', '--dir', dir, '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.code(r, 1, '全违规必须非零退出');
    H.hasCode(r.json.findings, 'C041', '应报 C041', 'error');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- Top-K 真布线验证
// 用 node 假扮 python：fake-route.js 读预测 dump 写 tracks，fake-drc.js 按 tracks 出三指标。
// 验证的是整条链：deltas → 预测 dump（mil）→ 布线器消费 → DRC 三指标 → 字典序压过几何分。
const RC = require('../scripts/lib/routecheck');
const MD = require('../scripts/lib/model');

s.test('loadModel：component.pads 引用找不到的 ID → 硬失败（短 ID 假阴性防御）', () => {
  // 客户端 API 把 primitiveId 截断成短 ID（'e8'），对不回 pads 表的完整 20 位 ID。
  // 静默 skip 会让 pads=0、score 全 0 还显示"通过" —— 必须 throw，不许假阴性。
  const d = proj({});
  try {
    const badDump = path.join(d, 'bad.json');
    H.write(badDump, {
      units: 'mil',
      components: [{ ref: 'U1', layer: 1, x: 100, y: 100, rot: 0, footprint: { name: 'FP' }, pads: ['e8', 'e9'] }],
      pads: { '0ca0a7c90fdfc4cbe8': { id: '0ca0a7c90fdfc4cbe8', net: 'SIG', layer: 1, number: '1', x: 100, y: 100, rot: 0, pad: ['RECT', 20, 20, 0], hole: null } },
    });
    let threw = null;
    try { MD.loadModel(badDump); } catch (e) { threw = e; }
    H.ok(threw, '归属不全必须 throw');
    H.ok(/归属不全|找不到/.test(threw.message), '错误信息必须点明归属问题');
    // 完整归属的 dump 正常通过
    const okDump = path.join(d, 'ok.json');
    H.write(okDump, F.dump([{ ref: 'U1', layer: 1, x: 100, y: 100, pads: [F.pad('u1_1', 1, 'SIG', 100, 100, 20, 20)] }]));
    const m = MD.loadModel(okDump);
    H.eq(m.pads.length, 1, '完整归属正常加载');
  } finally { H.rmrf(d); }
});

s.test('routecheck.parseDrc：真实格式解析三指标', () => {
  const text = [
    'tracks 726  vias 173  pads(net) 226',
    '=== VIOLATIONS (gap < 5.5 mil) : 2 ===',
    '=== OPEN NETS : 7 ===',
    '  I2C_SCL       5 pads,  4 split',
    '=== 3V3 PLANE (L16) INTEGRITY ===',
    '  islands holding a 3V3 point: 3',
    '=== GND PLANE (L15) INTEGRITY ===',
    '  islands holding a GND point: 1',
    'VERDICT: FAIL',
  ].join('\n');
  const m = RC.parseDrc(text);
  H.eq(m.violations, 2, 'violations');
  H.eq(m.openNets, 7, 'openNets');
  H.eq(m.islands, 3, 'islands 取 3V3/GND 的 max');
  H.eq(m.verdict, 'FAIL', 'verdict');
  H.eq(m.parseError, null, '不该报解析错误');
});

s.test('routecheck.parseDrc：格式变化 → parseError，不给假 0', () => {
  const m = RC.parseDrc('route.py crashed\nTraceback ...');
  H.ok(m.parseError, '必须报 parseError');
  H.eq(m.violations, null, '不许给假 0');
});

s.test('score --route-py：真布线三指标字典序压过几何分', () => {
  const d = candEnv();
  try {
    // fake route.py：读 cwd/pcb-dump.json，把 U1 位置嵌进 tracks
    H.write(path.join(d, 'fake-route.js'), `
      const fs = require('fs');
      const dump = JSON.parse(fs.readFileSync('pcb-dump.json', 'utf8'));
      const u1 = dump.components.find((c) => c.ref === 'U1');
      fs.writeFileSync('pcb-tracks.json', JSON.stringify({ tracks: [{ u1x: u1 ? u1.x : 0 }], vias: [] }));
    `);
    // fake drc_full.py：U1 没动过 → 0 开路 PASS；动过 → 1 开路 FAIL（exit 1，stdout 仍完整）
    H.write(path.join(d, 'fake-drc.js'), `
      const fs = require('fs');
      const t = JSON.parse(fs.readFileSync('pcb-tracks.json', 'utf8'));
      const open = Math.abs(t.tracks[0].u1x - 800) < 1 ? 0 : 1;
      console.log('=== VIOLATIONS (gap < 5.5 mil) : 0 ===');
      console.log('=== OPEN NETS : ' + open + ' ===');
      console.log('  islands holding a 3V3 point: 1');
      console.log('  islands holding a GND point: 1');
      console.log('VERDICT: ' + (open ? 'FAIL' : 'PASS'));
      process.exit(open ? 1 : 0);
    `);
    // v01 不动 U1（真布线 0 开路）；v02 挪 U1（几何分更高，但真布线 1 开路）
    const dir = layoutDir(d, {
      layout_v01: [],
      layout_v02: [{ ref: 'U1', dx: 0.5, dy: 0, drot: 0, kind: 'nudge' }],
    });
    const r = run(['score', '--dir', dir, '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'),
      '--python', process.execPath, '--route-py', path.join(d, 'fake-route.js'),
      '--drc-py', path.join(d, 'fake-drc.js'), '--topk', '2', '--json']);
    H.code(r, 0, '真布线验证跑通就不该失败');
    H.eq(r.json.routed, true, 'routed 标记');
    const byId = Object.fromEntries(r.json.candidates.map((x) => [x.id, x]));
    H.ok(byId.layout_v01.route && byId.layout_v01.route.ok, 'v01 route 结果必须存在');
    H.eq(byId.layout_v01.route.openNets, 0, 'v01 U1 未动 → 0 开路');
    H.eq(byId.layout_v02.route.openNets, 1, 'v02 U1 挪动 → 1 开路（exit 1 也要拿到 stdout）');
    H.eq(r.json.ranking[0].id, 'layout_v01', '真布线 0 开路的必须排第一，压过几何分更高的 v02');
    // 预测 dump 真的写进了候选工作目录（route.py 的输入）
    H.ok(fs.existsSync(path.join(dir, 'routecheck', 'layout_v01', 'pcb-dump.json')), 'routecheck 工作目录必须有预测 dump');
    H.ok(fs.existsSync(path.join(dir, 'routecheck', 'layout_v01', 'drc.log')), 'drc.log 必须留档');
  } finally { H.rmrf(d); }
});

s.test('score --route-py：全部候选真布线失败 → C061 阻断（不许拿几何分冒充验证）', () => {
  const d = candEnv();
  try {
    H.write(path.join(d, 'bad-route.js'), 'process.exit(3);');
    H.write(path.join(d, 'bad-drc.js'), 'process.exit(0);');
    const dir = layoutDir(d, { layout_v01: [] });
    const r = run(['score', '--dir', dir, '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'),
      '--python', process.execPath, '--route-py', path.join(d, 'bad-route.js'),
      '--drc-py', path.join(d, 'bad-drc.js'), '--json']);
    H.code(r, 1, '全部验证失败必须非零退出');
    H.hasCode(r.json.findings, 'C060', '单候选失败报 C060', 'warn');
    H.hasCode(r.json.findings, 'C061', '全部失败报 C061', 'error');
  } finally { H.rmrf(d); }
});

// keepout 的 exclude_refs：连接器/天线本体压在沉板槽/禁铜区上是合法的，
// 不豁免就会误伤自己（12-11 空气质检仪 J1 实证）。
function keepoutEnv(ko) {
  const c = F.constraints();
  c.levels.L0.push(ko);
  return proj({
    'constraints.json': c,
    'pcb-dump.json': F.scene(),
    'pcb-place.json': F.place(),
  });
}

s.test('keepout 无豁免：压区焊盘 C021 + 出口被禁布区堵死', () => {
  const ko = {
    id: 'u1-zone', kind: 'keepout', side: 'top',
    geometry: { x1: F.mm(780), y1: F.mm(580), x2: F.mm(820), y2: F.mm(620) },
    source: 'req.mechanical.keepouts[9]', confirmed_by: 'user@2026-12-11', why: 'U1 周边禁布',
  };
  const d = keepoutEnv(ko);
  try {
    const dir = layoutDir(d, { layout_v01: [] });
    const r = run(['score', '--dir', dir, '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'), '--json']);
    const cnd = r.json.candidates.find((x) => x.id === 'layout_v01');
    H.ok(cnd.l0.violations > 0, 'U1 焊盘压禁布区必须判 L0 违规');
    H.hasCode(cnd.l0.findings, 'C021', '应报 C021');
    const u1 = cnd.l0.findings.find((f) => f.code === 'C021' && f.ref === 'U1');
    H.ok(u1, 'C021 必须点名 U1');
    // 无豁免时禁布区把 U1 的 +x 缺口也堵了 → blockedPads 比豁免版多 1（见下一个用例）
    H.ok(cnd.l2.blockedPads >= 1, 'U1 出口应被禁布区堵死');
  } finally { H.rmrf(d); }
});

s.test('keepout exclude_refs：豁免器件不报 C021，出口不被自己的禁布区堵', () => {
  const ko = {
    id: 'u1-zone', kind: 'keepout', side: 'top',
    geometry: { x1: F.mm(780), y1: F.mm(580), x2: F.mm(820), y2: F.mm(620) },
    exclude_refs: ['U1'],
    source: 'req.mechanical.keepouts[9]', confirmed_by: 'user@2026-12-11', why: 'U1 周边禁布但 U1 本体豁免',
  };
  const d = keepoutEnv(ko);
  try {
    const chk = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.eq(chk.json.findings.filter((f) => f.level === 'error').length, 0, 'exclude_refs 结构合法');
    const dir = layoutDir(d, { layout_v01: [] });
    const r = run(['score', '--dir', dir, '--dump', path.join(d, 'pcb-dump.json'),
      '--constraints', path.join(d, 'constraints.json'), '--json']);
    const cnd = r.json.candidates.find((x) => x.id === 'layout_v01');
    H.ok(!cnd.l0.findings.some((f) => f.code === 'C021' && f.ref === 'U1'), '豁免器件不许报 C021');
    // 豁免后 U1 的 +x 缺口不再被禁布区堵 → blockedPads 应与无禁布区基线一致
    const bd = proj({ 'constraints.json': F.constraints(), 'pcb-dump.json': F.scene(), 'pcb-place.json': F.place() });
    try {
      const baseDir = layoutDir(bd, { layout_v01: [] });
      const base = run(['score', '--dir', baseDir, '--dump', path.join(bd, 'pcb-dump.json'),
        '--constraints', path.join(bd, 'constraints.json'), '--json']);
      const bcnd = base.json.candidates.find((x) => x.id === 'layout_v01');
      H.eq(cnd.l2.blockedPads, bcnd.l2.blockedPads, '豁免后 blockedPads 应与无禁布区基线一致');
    } finally { H.rmrf(bd); }
  } finally { H.rmrf(d); }
});

s.test('keepout exclude_refs 非数组 → C001', () => {
  const ko = {
    id: 'bad-exclude', kind: 'keepout', side: 'top',
    geometry: { x1: 0, y1: 0, x2: 1, y2: 1 },
    exclude_refs: 'U1',
    source: 'x', confirmed_by: 'user@2026-12-11', why: '非法结构',
  };
  const d = keepoutEnv(ko);
  try {
    const r = run(['constraints', 'check', '--constraints', path.join(d, 'constraints.json'), '--json']);
    H.hasCode(r.json.findings, 'C001', '应报 C001', 'error');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- propose
const FAILS = [
  'ESCAPE-BLOCKED net=SIG pad=1 at (800.0, 600.0) L1',
  'ESCAPE-BLOCKED net=LCD pad=1 at (200.0, 200.0) L1',
  'VIA-CROWD net=GND at (900.0, 700.0)',
  '3V3 pad 2: no via site within reach',
  'SPLIT net=QSPI_D1 3 of 4 pads escaped',
].join('\n');

s.test('propose：冻结器件提案被拒，可动器件给出带预测的动作', () => {
  const d = candEnv();
  try {
    H.write(path.join(d, 'fails.txt'), FAILS);
    const r = run(['propose', '--dump', path.join(d, 'pcb-dump.json'), '--constraints', path.join(d, 'constraints.json'),
      '--fails', path.join(d, 'fails.txt'), '--json']);
    H.code(r, 0, 'propose 不该失败');
    const j2 = r.json.proposals.find((p) => p.ref === 'J2');
    H.ok(j2 && j2.kind === 'rejected' && j2.l0_safe === false, '屏接口 J2 被 L0 冻结，提案必须被拒');
    const u1 = r.json.proposals.find((p) => p.ref === 'U1' && p.placement);
    H.ok(u1, 'U1 必须有可执行提案');
    H.ok(u1.predicted && u1.predicted.meanFreeAfter >= u1.predicted.meanFreeBefore, '提案必须带预测改善');
    H.hasCode(r.json.findings, 'P002', 'VIA-CROWD 必须被判为布线器参数问题');
    H.ok(r.json.router.mapped >= 2, '带坐标的失败记录必须对回焊盘');
  } finally { H.rmrf(d); }
});

// 12-10 空气质检仪教训：0.4mm 的 J2/U1 被 L0 冻结、出口被堵，7 轮重布死磕布线器参数。
// 冻结的细间距器件不许挪/转，但留铜环不动器件本体 —— 系统必须自己给出 keepout_ring。
s.test('propose：冻结的细间距器件出口被堵 → 必须给 keepout_ring（不许只 rejected）', () => {
  // J2 改成 0.4mm 双焊盘（细间距），at_fixed 冻结；U9 环形焊盘把它全堵死
  const comps = [
    { ref: 'J2', layer: 1, x: 200, y: 200, pads: [
      F.pad('j2_1', 1, 'LCD', 200 - 0.2 / F.MIL, 200, 12, 40),
      F.pad('j2_2', 2, 'LCD_RST', 200 + 0.2 / F.MIL, 200, 12, 40),
    ] },
    { ref: 'U9', layer: 1, x: 200, y: 200, pads: F.ringPads('u9', 200, 200, 40, 20, 'GND', []) },
    { ref: 'U1', layer: 1, x: 800, y: 600, pads: [F.pad('u1_1', 1, 'SIG', 800, 600, 20, 20)] },
    { ref: 'U2', layer: 1, x: 800, y: 600, pads: F.ringPads('u2', 800, 600, 55, 20, 'GND', [0]) },
    { ref: 'U3', layer: 2, x: 1200, y: 900, pads: [F.pad('u3_1', 1, 'SENS', 1200, 900, 30, 30, { layer: 2 })] },
    { ref: 'SW1', layer: 1, x: 60, y: 600, pads: [F.pad('sw1_1', 1, 'KEY', 60, 600, 30, 30)] },
    { ref: 'J1', layer: 2, x: 800, y: 40, pads: [F.pad('j1_1', 1, 'VBUS', 800, 40, 40, 30, { layer: 2 })] },
  ];
  const d = proj({
    'constraints.json': F.constraints(),
    'pcb-dump.json': F.dump(comps),
    'pcb-place.json': F.place(),
  });
  try {
    H.write(path.join(d, 'fails.txt'), 'ESCAPE-BLOCKED net=LCD pad=1 at (192.3, 200.0) L1\nESCAPE-BLOCKED net=LCD_RST pad=2 at (207.7, 200.0) L1');
    const r = run(['propose', '--dump', path.join(d, 'pcb-dump.json'), '--constraints', path.join(d, 'constraints.json'),
      '--fails', path.join(d, 'fails.txt'), '--json']);
    H.code(r, 0, 'propose 不该失败');
    const ring = r.json.proposals.find((p) => p.ref === 'J2' && p.kind === 'keepout_ring');
    H.ok(ring, '冻结的 0.4mm 细间距器件出口被堵，必须给出 keepout_ring 提案');
    H.ok(ring.l0_safe === true && ring.frozen === true, '留铜环不动器件本体，必须 L0 安全且标注 frozen');
    H.ok(ring.params.radius_mm >= 1.0, '留铜环半径不小于 1mm');
    H.ok(!r.json.proposals.some((p) => p.ref === 'J2' && p.kind === 'rejected'), '给了 keepout_ring 就不该再只 rejected');
  } finally { H.rmrf(d); }
});

s.test('propose：只有布线器参数问题 → P000（不许为了改布局而改布局）', () => {
  const d = candEnv();
  try {
    H.write(path.join(d, 'fails.txt'), 'VIA-CROWD net=GND at (900.0, 700.0)');
    const r = run(['propose', '--dump', path.join(d, 'pcb-dump.json'), '--constraints', path.join(d, 'constraints.json'),
      '--fails', path.join(d, 'fails.txt'), '--json']);
    H.ok(!r.json.proposals.some((p) => p.placement && p.l0_safe), '不该给出布局提案');
    H.hasCode(r.json.findings, 'P000', '应报 P000');
  } finally { H.rmrf(d); }
});

s.test('propose：对不回焊盘的失败记录 → P005，不许当布局依据', () => {
  const d = candEnv();
  try {
    H.write(path.join(d, 'fails.txt'), 'ESCAPE-BLOCKED net=NOPE pad=9 at (5000.0, 5000.0) L1');
    const r = run(['propose', '--dump', path.join(d, 'pcb-dump.json'), '--constraints', path.join(d, 'constraints.json'),
      '--fails', path.join(d, 'fails.txt'), '--json']);
    H.hasCode(r.json.findings, 'P005', '应报 P005');
    H.eq(r.json.router.unmapped, 1, '该记录必须算对不回');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- verify
s.test('verify：预测与实际一致 → exit 0', () => {
  const d = candEnv();
  try {
    const base = F.scene();
    const moved = F.scene();
    // U1 挪 +0.5mm（19.685 mil），其余不动 —— 模拟客户端落板后的 dump
    for (const c of moved.components) {
      if (c.ref !== 'U1') continue;
      c.x += 19.685;
      for (const id of c.pads) { moved.pads[id].x += 19.685; }
    }
    H.write(path.join(d, 'base.json'), base);
    H.write(path.join(d, 'new.json'), moved);
    H.write(path.join(d, 'meta.json'), { schema: 'pcb-placement/candidate/1', id: 'layout_v01', deltas: [{ ref: 'U1', dx: 0.5, dy: 0, drot: 0 }] });
    const r = run(['verify', '--meta', path.join(d, 'meta.json'), '--dump', path.join(d, 'base.json'),
      '--new-dump', path.join(d, 'new.json'), '--json']);
    H.code(r, 0, '一致必须通过');
  } finally { H.rmrf(d); }
});

s.test('verify：实际铜皮与预测不符 → C050 阻断', () => {
  const d = candEnv();
  try {
    const base = F.scene();
    const moved = F.scene();
    for (const c of moved.components) {
      if (c.ref !== 'U1') continue;
      c.x += 60; // 预测是 19.685 mil，落板却是 60 mil
      for (const id of c.pads) { moved.pads[id].x += 60; }
    }
    H.write(path.join(d, 'base.json'), base);
    H.write(path.join(d, 'new.json'), moved);
    H.write(path.join(d, 'meta.json'), { schema: 'pcb-placement/candidate/1', id: 'layout_v01', deltas: [{ ref: 'U1', dx: 0.5, dy: 0, drot: 0 }] });
    const r = run(['verify', '--meta', path.join(d, 'meta.json'), '--dump', path.join(d, 'base.json'),
      '--new-dump', path.join(d, 'new.json'), '--json']);
    H.code(r, 1, '不一致必须非零退出');
    H.hasCode(r.json.findings, 'C050', '应报 C050', 'error');
  } finally { H.rmrf(d); }
});

s.test('rules / explain 可用', () => {
  const r = run(['explain', 'C003', '--json']);
  H.code(r, 0, 'explain 必须成功');
  H.ok(/confirmed_by/.test(r.json.text), 'C003 说明必须提到 confirmed_by');
  const bad = run(['explain', 'NOPE', '--json']);
  H.code(bad, 2, '未知 code 必须 exit 2');
});

// ---------------------------------------------------------------- native dump 适配（P3.8b）
/**
 * pcb-exec 的 native dump 样本 —— 逐字段抄自 2026-12-15 真机只读导出
 * （lceda-pro 4.1.128.eafc08c8，临时合成工程 p38b-native-dump：
 * R1 = 0603 SMD 两焊盘，J1 = 自定义两脚 through-hole，钻孔 ROUND 30mil）。
 * 归属字段 `components[].padIds` 与 `pads[].componentId` 都来自客户端
 * findPrimitives({types:['ComponentPad']})，是完整 20 位 ID。
 */
function nativeDump(over = {}) {
  const base = {
    schema: 'pcb-exec/pcb-dump/1',
    units: 'mil',
    pcb: { uuid: '5c69d7581b633d31', name: 'PCB1' },
    counts: { lines: 0, arcs: 0, vias: 0, pads: 4, components: 2, pours: 0, poured: 0 },
    lines: [], arcs: [], vias: [], pours: [], poured: [],
    components: [
      { id: 'c5d4b546d84ad7ae', designator: 'R1', layer: 1, x: 150, y: 175, rotation: 0, footprintName: 'R0603', footprintUuid: '6fc3a9e2015d7e9d', ref: 'R1', rot: 0, padIds: ['c5d4b546d84ad7aee7', 'c5d4b546d84ad7aee8'] },
      { id: 'e035846db67c0959', designator: 'J1', layer: 1, x: 300, y: 175, rotation: 0, footprintName: 'TH2', footprintUuid: '729083bfff0d6a4c', ref: 'J1', rot: 0, padIds: ['e035846db67c0959e1', 'e035846db67c0959e2'] },
    ],
    pads: [
      { id: 'c5d4b546d84ad7aee7', net: 'NET_B', layer: 1, number: '2', x: 179.7, y: 175, rotation: 0, padShape: ['RECT', 31.8, 34, 0], shapeKind: 'RECT', shapeWidth: 31.8, shapeHeight: 34, shapeRound: 0, shapeSupported: true, hole: null, mount: 'smd', holeType: null, holeDiameter: null, holeLength: null, holeCornerRadius: null, holeOffsetX: 0, holeOffsetY: 0, holeRotation: 0, metallization: true, padType: 0, specialPad: [], locked: false, bbox: { left: 163.7845, right: 195.5355, top: 192.008, bottom: 157.99200000000002, source: 'findPrimitives:ComponentPad' }, designator: 'R1', componentId: 'c5d4b546d84ad7ae', getError: null },
      { id: 'c5d4b546d84ad7aee8', net: 'NET_A', layer: 1, number: '1', x: 120.3, y: 175, rotation: 0, padShape: ['RECT', 31.8, 34, 0], shapeKind: 'RECT', shapeWidth: 31.8, shapeHeight: 34, shapeRound: 0, shapeSupported: true, hole: null, mount: 'smd', holeType: null, holeDiameter: null, holeLength: null, holeCornerRadius: null, holeOffsetX: 0, holeOffsetY: 0, holeRotation: 0, metallization: true, padType: 0, specialPad: [], locked: false, bbox: { left: 104.46449999999999, right: 136.2155, top: 192.008, bottom: 157.99200000000002, source: 'findPrimitives:ComponentPad' }, designator: 'R1', componentId: 'c5d4b546d84ad7ae', getError: null },
      { id: 'e035846db67c0959e1', net: 'NET_A', layer: 12, number: '1', x: 300, y: 175, rotation: 0, padShape: ['ELLIPSE', 60, 60], shapeKind: 'ELLIPSE', shapeWidth: 60, shapeHeight: 60, shapeRound: null, shapeSupported: true, hole: ['ROUND', 30], mount: 'through-hole', holeType: 'ROUND', holeDiameter: 30, holeLength: null, holeCornerRadius: null, holeOffsetX: 0, holeOffsetY: 0, holeRotation: 90, metallization: true, padType: 0, specialPad: [], locked: false, bbox: { left: 270, right: 330, top: 205, bottom: 145, source: 'findPrimitives:ComponentPad' }, designator: 'J1', componentId: 'e035846db67c0959', getError: null },
      { id: 'e035846db67c0959e2', net: 'NET_B', layer: 12, number: '2', x: 400, y: 175, rotation: 0, padShape: ['ELLIPSE', 60, 60], shapeKind: 'ELLIPSE', shapeWidth: 60, shapeHeight: 60, shapeRound: null, shapeSupported: true, hole: ['ROUND', 30], mount: 'through-hole', holeType: 'ROUND', holeDiameter: 30, holeLength: null, holeCornerRadius: null, holeOffsetX: 0, holeOffsetY: 0, holeRotation: 90, metallization: true, padType: 0, specialPad: [], locked: false, bbox: { left: 370, right: 430, top: 205, bottom: 145, source: 'findPrimitives:ComponentPad' }, designator: 'J1', componentId: 'e035846db67c0959', getError: null },
    ],
    padGeometry: { normalized: true, padCount: 4, summaryCount: 4, summaryTruncated: false, summaryError: null, unmatchedSummaries: 0, padsMissingBBox: 0, padsThroughHole: 2, padsSmd: 2, padsMountUnknown: 0, padsWithGetError: 0, componentCount: 2, componentsWithoutPads: 0, padsWithoutComponent: 0 },
  };
  const merged = Object.assign(base, over);
  const d = proj({ 'pcb-dump.json': merged });
  return path.join(d, 'pcb-dump.json');
}

/** 断言 loadModel 抛错，并且错误信息里点名了原因。 */
function throwsWith(file, re, msg) {
  let err = null;
  try { MD.loadModel(file); } catch (e) { err = e; }
  H.ok(!!err, `${msg}：必须硬失败，不得静默返回 0 pads`);
  if (err) H.ok(re.test(err.message), `${msg}：错误信息应点名原因，实际「${err.message}」`);
}

s.test('native dump：真实样本转换成功（comps/pads/refs/through-hole sides 全对）', () => {
  const f = nativeDump();
  const d = path.dirname(f);
  try {
    const m = MD.loadModel(f);
    H.eq(m.native, true, '应标记为 native 模型');
    H.eq(m.units, 'mm', '内部单位仍是 mm');
    H.eq(m.unitsAssumed, false, '带了 units:mil 就不该标假定');
    H.eq(m.comps.length, 2, '两个器件');
    H.eq(m.pads.length, 4, '四个焊盘（绝不能是 0）');
    const r1 = m.comps.find((c) => c.ref === 'R1');
    const j1 = m.comps.find((c) => c.ref === 'J1');
    H.ok(!!r1 && !!j1, 'designator→ref 映射必须生效');
    H.eq(r1.footprint, 'R0603', 'footprintName→footprint');
    H.eq(j1.footprint, 'TH2', 'footprintName→footprint');
    H.eq(r1.rot, 0, 'rotation→rot');
    H.ok(Math.abs(r1.x - 150 * 0.0254) < 1e-9, `x 应换算成 mm（150mil=3.81mm），实际 ${r1.x}`);
    H.ok(Math.abs(r1.y - 175 * 0.0254) < 1e-9, `y 应换算成 mm（175mil=4.445mm），实际 ${r1.y}`);
    H.eq(r1.pads.length, 2, 'R1 两个焊盘');
    H.eq(j1.pads.length, 2, 'J1 两个焊盘');
    const smd = r1.pads.find((p) => p.number === '1');
    const th = j1.pads.find((p) => p.number === '1');
    H.eq(smd.mount, 'smd', 'SMD 判定');
    H.eq(smd.hole, null, 'SMD 无钻孔');
    H.ok(smd.sides.length === 1 && smd.sides[0] === 'top', 'SMD 只算一面');
    H.eq(th.mount, 'through-hole', 'through-hole 判定');
    H.ok(th.sides.includes('top') && th.sides.includes('bottom'), '通孔焊盘必须按两面算');
    H.ok(Math.abs(th.hole - 30 * 0.0254) < 1e-9, `孔径 30mil 应换算成 0.762mm，实际 ${th.hole}`);
    H.ok(Math.abs(th.w - 60 * 0.0254) < 1e-9, 'shapeWidth 应换算成 mm');
    H.eq(th.net, 'NET_A', '网络必须带过来');
    H.ok(!!th.bbox, 'bbox 应保留');
    // toDump 仍必须输出 legacy 格式（route.py / drc_full.py 依赖）
    const back = MD.toDump(m);
    H.eq(back.units, 'mil', 'toDump 单位仍是 mil');
    H.ok(Array.isArray(back.components) && back.components.length === 2, 'toDump 器件数不变');
    H.eq(Object.keys(back.pads).length, 4, 'toDump 焊盘表仍是 id→对象');
    const backPad = back.pads[Object.keys(back.pads)[0]];
    H.ok(Array.isArray(backPad.pad) && backPad.pad[0] === 'RECT', 'toDump 焊盘外形仍是 legacy 元组');
    H.ok('hole' in backPad, 'toDump 必须保留 hole 字段');
  } finally { H.rmrf(d); }
});


s.test('native dump：缺 padIds 时按 pads[].componentId 反查归属', () => {
  const f = nativeDump({});
  const d = path.dirname(f);
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const c of raw.components) delete c.padIds;
    fs.writeFileSync(f, JSON.stringify(raw));
    const m = MD.loadModel(f);
    H.eq(m.comps.length, 2, '两个器件都要建出来');
    H.eq(m.pads.length, 4, '靠 componentId 反查也要拿全 4 个焊盘');
    const j1 = m.comps.find((c) => c.ref === 'J1');
    H.eq(j1.pads.length, 2, 'J1 的两个通孔焊盘归属正确');
    H.ok(j1.pads.every((p) => p.mount === 'through-hole'), 'J1 全是通孔');
  } finally { H.rmrf(d); }
});

s.test('native dump：pads 是数组但 schema 不被识别 → 硬失败', () => {
  const d = proj({ 'pcb-dump.json': { schema: 'some/other-schema', units: 'mil', components: [{ ref: 'R1', layer: 1, x: 0, y: 0, rot: 0, pads: [] }], pads: [{ id: 'p1' }] } });
  try {
    throwsWith(path.join(d, 'pcb-dump.json'), /schema 未被识别/, 'pads 数组 + 未知 schema');
  } finally { H.rmrf(d); }
});

s.test('native dump：未知 pcb-exec schema → 硬失败', () => {
  const d = proj({ 'pcb-dump.json': { schema: 'pcb-exec/whatever/9', units: 'mil', components: [], pads: [] } });
  try {
    throwsWith(path.join(d, 'pcb-dump.json'), /不认识的 pcb-exec schema/, '未知 schema');
  } finally { H.rmrf(d); }
});

s.test('native dump：components 非空但转换后 pads=0 → 硬失败（不许假绿）', () => {
  const d = proj({
    'pcb-dump.json': {
      schema: 'pcb-exec/pcb-dump/1', units: 'mil',
      components: [{ id: 'c1', designator: 'R1', layer: 1, x: 0, y: 0, rotation: 0, ref: 'R1', rot: 0, padIds: [] }],
      pads: [],
    },
  });
  try {
    throwsWith(path.join(d, 'pcb-dump.json'), /没有任何归属焊盘/, 'component 无焊盘');
  } finally { H.rmrf(d); }
});

s.test('native dump：component 缺 designator/ref → 硬失败', () => {
  const d = proj({
    'pcb-dump.json': {
      schema: 'pcb-exec/pcb-dump/1', units: 'mil',
      components: [{ id: 'c1', layer: 1, x: 0, y: 0, rotation: 0, padIds: ['p1'] }],
      pads: [{ id: 'p1', componentId: 'c1', number: '1', net: 'N', layer: 1, x: 0, y: 0, rotation: 0, padShape: ['RECT', 10, 10, 0], shapeKind: 'RECT', shapeWidth: 10, shapeHeight: 10, shapeSupported: true, mount: 'smd', hole: null, getError: null }],
    },
  });
  try {
    throwsWith(path.join(d, 'pcb-dump.json'), /缺 designator\/ref/, '缺位号');
  } finally { H.rmrf(d); }
});

s.test('native dump：padIds 指向不存在的焊盘 → 硬失败（归属断链）', () => {
  const f = nativeDump({});
  const d = path.dirname(f);
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    raw.components[0].padIds = ['deadbeefdeadbeef', raw.components[0].padIds[1]];
    fs.writeFileSync(f, JSON.stringify(raw));
    throwsWith(f, /在 pads 数组里找不到/, 'padIds 断链');
  } finally { H.rmrf(d); }
});

s.test('native dump：pad 缺 componentId 或指向不存在的器件 → 硬失败', () => {
  const f = nativeDump({});
  const d = path.dirname(f);
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    delete raw.pads[0].componentId;
    fs.writeFileSync(f, JSON.stringify(raw));
    throwsWith(f, /缺 componentId/, 'pad 缺 componentId');

    const raw2 = JSON.parse(fs.readFileSync(f, 'utf8'));
    raw2.pads[0].componentId = 'ffffffffffffffff';
    fs.writeFileSync(f, JSON.stringify(raw2));
    throwsWith(f, /不在 components 列表里/, 'componentId 对不上');
  } finally { H.rmrf(d); }
});

s.test('native dump：mount=unknown → 硬失败，不得默认当 SMD', () => {
  const f = nativeDump({});
  const d = path.dirname(f);
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    raw.pads[0].mount = 'unknown';
    raw.pads[0].hole = null;
    fs.writeFileSync(f, JSON.stringify(raw));
    throwsWith(f, /mount=.*无法区分 SMD 与 through-hole/, 'mount unknown');
  } finally { H.rmrf(d); }
});

s.test('native dump：shapeSupported=false → 硬失败', () => {
  const f = nativeDump({});
  const d = path.dirname(f);
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    raw.pads[0].shapeSupported = false;
    raw.pads[0].shapeKind = 'POLYGON';
    fs.writeFileSync(f, JSON.stringify(raw));
    throwsWith(f, /外形不受支持/, 'POLYGON 外形');
  } finally { H.rmrf(d); }
});

s.test('native dump：影响几何的 getError → 硬失败；非几何 getError 不阻断', () => {
  const f = nativeDump({});
  const d = path.dirname(f);
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    raw.pads[0].getError = { getState_Pad: 'boom' };
    fs.writeFileSync(f, JSON.stringify(raw));
    throwsWith(f, /几何 getter 读取失败/, 'getState_Pad 报错');

    const raw2 = JSON.parse(fs.readFileSync(f, 'utf8'));
    raw2.pads[0].getError = { getState_Metallization: 'boom' };
    fs.writeFileSync(f, JSON.stringify(raw2));
    const m = MD.loadModel(f);
    H.eq(m.pads.length, 4, '非几何 getter 报错不该阻断布局建模');
  } finally { H.rmrf(d); }
});

s.test('native dump：缺 x/y/rotation/shapeWidth/holeDiameter → 逐项硬失败', () => {
  const cases = [
    ['x', /缺 x\/y/, (p) => { delete p.x; }],
    ['y', /缺 x\/y/, (p) => { delete p.y; }],
    ['rotation', /缺 rotation/, (p) => { delete p.rotation; }],
    ['shapeWidth', /shapeWidth\/shapeHeight 缺失或非正数/, (p) => { p.shapeWidth = null; }],
    ['shapeHeight=0', /shapeWidth\/shapeHeight 缺失或非正数/, (p) => { p.shapeHeight = 0; }],
    ['number', /缺 number/, (p) => { delete p.number; }],
    ['通孔 holeDiameter=null', /缺有效 holeDiameter/, (p) => { p.mount = 'through-hole'; p.hole = ['ROUND', 30]; p.holeDiameter = null; }],
    ['通孔 holeDiameter=0', /缺有效 holeDiameter/, (p) => { p.mount = 'through-hole'; p.hole = ['ROUND', 0]; p.holeDiameter = 0; }],
  ];
  for (const [name, re, mutate] of cases) {
    const f = nativeDump({});
    const d = path.dirname(f);
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      mutate(raw.pads[0]);
      fs.writeFileSync(f, JSON.stringify(raw));
      throwsWith(f, re, `缺 ${name}`);
    } finally { H.rmrf(d); }
  }
});

s.test('native dump：units 缺失时按 mil 处理并标 unitsAssumed', () => {
  const f = nativeDump({});
  const d = path.dirname(f);
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    delete raw.units;
    fs.writeFileSync(f, JSON.stringify(raw));
    const m = MD.loadModel(f);
    H.eq(m.unitsAssumed, true, '应标记单位是假定的');
    H.eq(m.pads.length, 4, '仍应正常转换');
  } finally { H.rmrf(d); }
});

s.test('native dump：copper/1 也可作为 dump 输入（字段布局一致）', () => {
  const f = nativeDump({});
  const d = path.dirname(f);
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    raw.schema = 'pcb-exec/copper/1';
    delete raw.pcb;
    fs.writeFileSync(f, JSON.stringify(raw));
    const m = MD.loadModel(f);
    H.eq(m.pads.length, 4, 'copper/1 也应能建模');
  } finally { H.rmrf(d); }
});

s.test('legacy dump：结构不变、行为不变（pads 是 id→对象表）', () => {
  const d = proj({ 'pcb-dump.json': F.scene() });
  try {
    const m = MD.loadModel(path.join(d, 'pcb-dump.json'));
    H.eq(m.native, undefined, 'legacy 模型不该带 native 标记');
    H.ok(m.comps.length > 0 && m.pads.length > 0, 'legacy 仍应正常建模');
  } finally { H.rmrf(d); }
});

s.test('legacy dump：缺 components/pads 仍按原样报错', () => {
  const d = proj({ 'pcb-dump.json': { units: 'mil' } });
  try {
    throwsWith(path.join(d, 'pcb-dump.json'), /dump 结构不对/, 'legacy 缺字段');
  } finally { H.rmrf(d); }
});

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
