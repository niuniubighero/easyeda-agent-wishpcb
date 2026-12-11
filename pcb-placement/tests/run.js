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

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
