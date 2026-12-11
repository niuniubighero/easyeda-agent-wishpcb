'use strict';
/**
 * pcb-flow 回归测试。
 *
 * 覆盖 2026-12-08 实测抓出的 4 个 bug（每个都有专门用例，改回去就会红）：
 *   1. --deliver 被忽略 + 归档件被选中 → F008 假阳性
 *   2. 门禁入口只看 frozen → 上游未通过却放行 S4/S5
 *   3. 环境变量静默回退默认脚本 → F013 永远触发不了
 *   4. F008/F009 消息不带文件名
 *
 * 上游领域结论用假脚本固定（fixtures.fakeScripts），本套件只测编排。
 */
const path = require('path');
const H = require('./lib/harness');
const F = require('./lib/fixtures');

const FLOW = H.skillScript('pcb-flow', 'flow.js');
const s = new H.Suite('pcb-flow');

/** 造一个工程目录。产物清单按需给。 */
function proj(files = {}) {
  const d = H.mkTmp('flow');
  for (const [rel, content] of Object.entries(files)) H.write(path.join(d, rel), content);
  return d;
}

/** 上游全通过的环境变量。 */
const upstream = (d, extra = {}) => ({
  PCB_REQUIREMENTS_SCRIPTS: d,
  PCB_LAYOUT_RULES_SCRIPTS: d,
  PCB_DESIGN_REVIEW_SCRIPTS: d,
  ...extra,
});

function status(project, opts = {}) {
  const args = ['status', '--project', project, '--json'];
  if (opts.deliver) args.push('--deliver', opts.deliver);
  if (opts.strict) args.push('--strict');
  if (opts.placement) args.push('--placement');
  return H.run(FLOW, args, { env: opts.env });
}

// ---------------------------------------------------------------- 边界
s.test('空目录 → 停在 S1，报 F001，不误报 F012', () => {
  const d = proj();
  try {
    const r = status(d);
    H.code(r, 1, '空目录必须非零退出');
    H.eq(r.json.stage, 'S1', '阶段应为 S1');
    H.hasCode(r.json.findings, 'F001', '应报缺 req.json', 'error');
    H.noCode(r.json.findings, 'F012', '没有下游产物，不该报跳阶段');
  } finally { H.rmrf(d); }
});

s.test('目录不存在 → exit 1 且报 F001', () => {
  const base = H.mkTmp('flow');
  const r = status(path.join(base, 'nope'));
  H.code(r, 1, '目录不存在必须非零退出');
  H.hasCode(r.json.findings, 'F001', '应报 F001');
  H.rmrf(base);
});

s.test('有 design+pcb 但无 req/lock → F001+F003+F012 跳阶段', () => {
  const d = proj({
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  try {
    const r = status(d);
    H.code(r, 1, '跳阶段必须非零退出');
    H.hasCode(r.json.findings, 'F001', '缺 req.json');
    H.hasCode(r.json.findings, 'F003', '缺选型锁');
    H.hasCode(r.json.findings, 'F012', '应判定为跳阶段');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- bug 1：产物选取
s.test('BUG1 回归：--deliver 优先于"最浅"', () => {
  const d = proj({
    'design.json': '{"v":"root"}',
    'deliver/design.json': '{"v":"deliver"}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  try {
    const r = status(d, { deliver: path.join(d, 'deliver') });
    H.eq(r.json.artifacts.design, 'deliver/design.json', '给了 --deliver 就该取交付包里的那份');
  } finally { H.rmrf(d); }
});

s.test('BUG1 回归：归档目录不进候选（即使字母序更靠前）', () => {
  const d = proj({
    'design.json': '{}',
    '_archive_2layer/pcb/x.epcb2': F.epcb2({ outline: F.board(10, 10) }),
    'deliver/pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  try {
    const r = status(d);
    H.eq(r.json.artifacts.pcb, 'deliver/pcb/x.epcb2', '归档件不能被选中');
    // 归档被排除后只剩 1 份候选 → 不该报 F016；报了就说明归档进了候选池
    H.noCode(r.json.findings, 'F016', '归档排除后只剩 1 份，不该报副本');
  } finally { H.rmrf(d); }
});

s.test('BUG1 回归：不选归档件 → 不产生 F008 假阳性', () => {
  // 归档件比 design 旧；真 PCB 比 design 新。选中归档件会误报 F008。
  const d = proj({
    'design.json': '{}',
    '_archive_2layer/pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
    'deliver/pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  try {
    H.touch(path.join(d, 'design.json'), '2026-12-05T01:10:00');
    H.touch(path.join(d, '_archive_2layer/pcb/x.epcb2'), '2026-12-04T16:05:00');
    H.touch(path.join(d, 'deliver/pcb/x.epcb2'), '2026-12-05T01:12:00');
    const r = status(d);
    H.noCode(r.json.findings, 'F008', '真 PCB 比 design 新，不该报 F008');
  } finally { H.rmrf(d); }
});

s.test('F016 报 pcb 多份副本并截断长列表', () => {
  const files = { 'design.json': '{}', 'pcb/main.epcb2': F.epcb2({ outline: F.board(45, 30) }) };
  for (let i = 0; i < 9; i += 1) files[`work/p${i}/pcb/x.epcb2`] = F.epcb2({ outline: F.board(45, 30) });
  const d = proj(files);
  try {
    const r = status(d);
    const f16 = r.json.findings.find((f) => f.code === 'F016' && /pcb/.test(f.msg));
    H.ok(f16, '应报 pcb 副本');
    H.ok(f16.files.length === 10, `候选应为 10 份，实际 ${f16.files.length}`);
    H.ok(/等共 10 份/.test(f16.msg), '超过 6 份应截断并说明总数');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- bug 2：门禁入口
s.test('BUG2 回归：上游未通过 → S4/S5 一律不放行', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    // 锁里 frozen=true，但 select check 失败 —— 旧实现只看 frozen，会放行
    const r = status(d, { env: upstream(fake, { FAKE_SELECT_EXIT: '1' }) });
    H.eq(r.json.upstreamOk, false, '上游未通过时 upstreamOk 必须为 false');
    H.ok(!r.json.gates.mech, 'S4 机械门禁不该运行');
    H.ok(!r.json.gates.review, 'S5 评审不该运行');
    H.noCode(r.json.findings, 'F010', '不该报机械阻断');
    H.noCode(r.json.findings, 'F011', '不该报评审阻断');
    H.hasCode(r.json.findings, 'F004', '应报选型门禁未通过');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('BUG2 回归：需求门禁未通过同样不放行下游', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake, { FAKE_REQ_EXIT: '1' }) });
    H.eq(r.json.upstreamOk, false, 'upstreamOk 必须 false');
    H.ok(!r.json.gates.mech && !r.json.gates.review, 'S4/S5 都不该跑');
    H.eq(r.json.stage, 'S1', '应停在 S1');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

// ---------------------------------------------------------------- 阶段推进
s.test('上游通过 + 机械阻断 → F010，停在 S4，S5 未运行', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake, { FAKE_MECH_EXIT: '1' }) });
    H.code(r, 1, '机械阻断必须非零退出');
    H.hasCode(r.json.findings, 'F010', '应报机械阻断');
    H.eq(r.json.stage, 'S4', '应停在 S4');
    H.ok(!r.json.gates.review, '机械未过不该跑评审');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('机械通过 + 评审阻断 → F011，停在 S5', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake, { FAKE_REVIEW_EXIT: '1' }) });
    H.code(r, 1, '评审阻断必须非零退出');
    H.hasCode(r.json.findings, 'F011', '应报评审阻断');
    H.eq(r.json.stage, 'S5', '应停在 S5');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('上游全通过 → S6，且输出永不说"可以打样"', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake) });
    H.eq(r.json.ok, true, '无阻断时 ok 为 true');
    H.eq(r.json.stage, 'S6', '应到 S6');
    const text = H.run(FLOW, ['status', '--project', d], { env: upstream(fake) }).stdout;
    H.ok(!/可以打样(?!，|决定|由)/.test(text.replace(/不说"可以打样"|不代表"可以打样"|永远不说"可以打样"/g, '')),
      '报告里不许出现"可以打样"的结论');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

// ---------------------------------------------------------------- bug 3：环境变量
s.test('BUG3 回归：env 指向不存在路径 → F013 且不放行下游', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const env = upstream(fake, { PCB_LAYOUT_RULES_SCRIPTS: path.join(fake, 'nope') });
    const r = status(d, { env });
    H.hasCode(r.json.findings, 'F013', '脚本不可用必须报 F013');
    H.eq(r.json.stage, 'S4', '机械门禁不可用 → 停在 S4');
    H.ok(!r.json.gates.review, '机械不可用时不该跑评审');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('BUG3 回归：env 独占 —— 真的用指定脚本，不回退默认', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    // 假 mech 退出码 42，默认 mech.js 不可能返回 42
    const r = status(d, { env: upstream(fake, { FAKE_MECH_EXIT: '42' }) });
    H.ok(r.json.gates.mech, 'mech 门禁应运行');
    H.eq(r.json.gates.mech.exit, 42, '必须用 env 指定的脚本，而不是静默回退默认实现');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

// ---------------------------------------------------------------- 时序
s.test('design 比 PCB 新 → F008，且消息带具体文件名', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    H.touch(path.join(d, 'pcb/x.epcb2'), '2026-12-01T10:00:00');
    H.touch(path.join(d, 'design.json'), '2026-12-02T10:00:00');
    H.touch(path.join(d, 'selection.lock.json'), '2026-12-03T10:00:00');
    H.touch(path.join(d, 'req.json'), '2026-12-04T10:00:00');
    const r = status(d, { env: upstream(fake) });
    const f8 = H.hasCode(r.json.findings, 'F008', '应报 F008');
    H.ok(/design\.json/.test(f8.msg) && /pcb\/x\.epcb2/.test(f8.msg), `F008 消息必须带两份文件名，实际: ${f8.msg}`);
    H.hasCode(r.json.findings, 'F005', 'req 比锁新应报 F005');
    H.hasCode(r.json.findings, 'F009', '锁比 PCB 新应报 F009', 'warn');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('--strict 把 F009 从 warn 升为 error', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    H.touch(path.join(d, 'pcb/x.epcb2'), '2026-12-01T10:00:00');
    H.touch(path.join(d, 'design.json'), '2026-12-01T10:00:00');
    H.touch(path.join(d, 'selection.lock.json'), '2026-12-02T10:00:00');
    const env = upstream(fake);
    const loose = status(d, { env });
    H.hasCode(loose.json.findings, 'F009', '非 strict 下 F009 是 warn', 'warn');
    const strict = status(d, { env, strict: true });
    H.hasCode(strict.json.findings, 'F009', 'strict 下 F009 升为 error', 'error');
    H.code(strict, 1, 'strict 下 F009 升级后必须非零退出');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

// ---------------------------------------------------------------- 交付包
s.test('不给 --deliver → 报 F015', () => {
  const d = proj({ 'design.json': '{}' });
  try {
    const r = status(d);
    H.hasCode(r.json.findings, 'F015', '未指定交付包应报 F015', 'warn');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- 真上游联调
s.test('联调：真实 req.js/select.js/mech.js 链路能跑通（防参数传错）', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({
      outline: F.board(45, 30),
      // 沉板连接器：本体跨右板边（唇口外伸），焊盘留在板上
      comps: [F.comp('J1', { x: 1772, y: 590, w: 456, h: 327, pads: [{ num: 1, x: -150, y: 0, w: 40, h: 40 }] })],
    }),
  });
  try {
    const r = status(d); // 不给 env → 用默认安装的真实脚本
    H.ok(r.json.gates.req, '真实 req.js 应被调用');
    H.eq(r.json.gates.req.exit, 0, `真实 req.js 应通过，实际 exit ${r.json.gates.req.exit}`);
    H.ok(r.json.gates.select, '真实 select.js 应被调用');
    H.eq(r.json.gates.select.exit, 0, `真实 select.js 应通过，实际 exit ${r.json.gates.select.exit}`);
    H.ok(r.json.gates.mech, '真实 mech.js 应被调用');
    H.noCode(r.json.findings, 'F013', '默认安装齐全，不该报脚本不可用');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- 布局候选层（S3.5）
const PF = require('../../pcb-placement/tests/lib/fixtures');

/** 一个上游全通过 + 布局层产物齐备的工程。 */
function placementProj(over = {}) {
  const files = {
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
    'constraints.json': PF.constraints(),
    'pcb-dump.json': PF.scene(),
    'layout/layout_v01/meta.json': { schema: 'pcb-placement/candidate/1', id: 'layout_v01', seed: 1, deltas: [] },
    'layout/score.json': { schema: 'pcb-placement/score/1', ok: true, ranking: [{ rank: 1, id: 'layout_v01' }] },
    ...over,
  };
  return proj(files);
}

s.test('无 constraints.json 且未加 --placement → 只给 F017 warn，不阻断老工程', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake) });
    H.code(r, 0, '未启用布局层不该阻断');
    H.hasCode(r.json.findings, 'F017', '应提示布局层未启用', 'warn');
    H.eq(r.json.placement.on, false, 'placement.on 必须为 false');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('--placement 但缺 constraints.json → F017 阻断，停在 S1', () => {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock(),
    'design.json': '{}',
    'pcb/x.epcb2': F.epcb2({ outline: F.board(45, 30) }),
  });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake), placement: true });
    H.code(r, 1, '强制启用后缺约束必须非零退出');
    H.hasCode(r.json.findings, 'F017', '应报 F017', 'error');
    H.eq(r.json.stage, 'S1', '应停在 S1');
    H.ok(!r.json.gates.mech, '布局层没过，机械门禁不该跑');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('有 constraints 但缺 dump/score → F018 阻断，停在 S3.5，机械门禁不放行', () => {
  const d = placementProj();
  H.rmrf(path.join(d, 'layout'));
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake) });
    H.code(r, 1, '缺布局评分产物必须非零退出');
    H.hasCode(r.json.findings, 'F018', '应报 F018', 'error');
    H.eq(r.json.stage, 'S3.5', '应停在 S3.5');
    H.ok(!r.json.gates.mech, '布局层未过，机械门禁不该跑');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('布局层产物齐备 → 真实 placement.js 门禁通过，流程推进', () => {
  const d = placementProj();
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake) });
    H.ok(r.json.gates.constraints, 'constraints check 应被调用');
    H.eq(r.json.gates.constraints.exit, 0, '约束应通过');
    H.ok(r.json.gates.score, 'score 应被调用');
    H.eq(r.json.gates.score.exit, 0, `布局评分应通过，实际 exit ${r.json.gates.score.exit}`);
    H.eq(r.json.placement.ok, true, 'placement.ok 必须为 true');
    H.noCode(r.json.findings, 'F017', '不该报约束问题');
    H.noCode(r.json.findings, 'F018', '不该报布局评分问题');
    H.ok(r.json.gates.mech, '布局层通过后机械门禁应运行');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('constraints 比 score 新 → F020', () => {
  const d = placementProj();
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    H.touch(path.join(d, 'layout/score.json'), '2026-12-10T10:00:00');
    H.touch(path.join(d, 'constraints.json'), '2026-12-11T10:00:00');
    const r = status(d, { env: upstream(fake) });
    H.hasCode(r.json.findings, 'F020', '应报 F020', 'error');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

s.test('有布线失败记录但没有 proposals.json → F019 warn', () => {
  const d = placementProj({ 'route-fails.txt': 'ESCAPE-BLOCKED net=SIG pad=1 at (800.0, 600.0) L1' });
  const fake = H.mkTmp('fakes');
  try {
    F.fakeScripts(fake);
    const r = status(d, { env: upstream(fake) });
    H.hasCode(r.json.findings, 'F019', '应报 F019', 'warn');
  } finally { H.rmrf(d); H.rmrf(fake); }
});

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
