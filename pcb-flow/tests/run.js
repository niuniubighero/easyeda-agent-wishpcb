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
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const H = require('./lib/harness');
const F = require('./lib/fixtures');
const execEvidence = require('../../pcb-exec/scripts/lib/evidence');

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
  if (opts.native) args.push('--native');
  if (opts.profile) args.push('--profile', opts.profile);
  if (opts.route) args.push('--route', opts.route);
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

// ---------------------------------------------------------------- native-v2
/**
 * route-result 合格样本 —— 字段抄自 2026-12-15 的真实只读采样
 * （lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程）：
 * getCalculatingRatlineStatus() = 'active'，getRatlines({}) = { items: [], hasMore: false, total: 0 }。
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

/**
 * 真实采样形状的 SMD 焊盘（P3.8a 起 copper.json 必带 mount / shape* / hole* 字段）。
 * E010 对 mount 缺失或 unknown 的焊盘一律阻断，所以 native fixture 必须带真实字段。
 * 数值抄自 2026-12-15 真机采样（0603：RECT 31.8×34、hole=null、metallization=true）。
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

function goodCopper() {
  return {
    counts: { lines: 1, arcs: 0, vias: 0, pads: 2, components: 1, pours: 0, poured: 0 },
    lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 50, startY: 50, endX: 60, endY: 50, width: 10 }],
    arcs: [],
    vias: [],
    pads: [smdPad('P1', 'N1', 50, 50), smdPad('P2', 'N1', 60, 50, { number: '2' })],
    components: [{ id: 'C1', designator: 'R1', x: 50, y: 50, rotation: 0 }],
    pours: [],
    poured: [],
  };
}

function nativeVerdict(stage, inputHashes = {}) {
  return {
    schema: 'pcb-design-review/verdict/2',
    stage,
    status: 'passed',
    reviewer: 'fresh-reviewer',
    executor: 'implementer',
    reviewPackageSha256: 'pkg-hash',
    inputHashes,
    startedAt: '2026-12-13T00:00:00Z',
    finishedAt: '2026-12-13T00:01:00Z',
    statusHistory: [{ status: 'pending', at: '2026-12-13T00:00:00Z' }, { status: 'reviewing', at: '2026-12-13T00:00:30Z' }, { status: 'passed', at: '2026-12-13T00:01:00Z' }],
    findings: [],
    ok: true,
  };
}

function makeNativeProject(mutate) {
  const d = proj({
    'req.json': F.goodReq(),
    'selection.lock.json': F.goodLock({ items: [] }),
    'design.json': { version: '1.0.0', name: 'native-board', board: { width: F.mm2mil(45), height: F.mm2mil(30), layers: 2 }, parts: [{ id: 'R1', lcsc: 'C123456', value: '10k', ic: null }], schematic: { zones: [{ name: 'power', refs: ['R1'] }], parts: [{ id: 'R1', orientation: 'right', signalDirection: 'left' }] }, pcb: { mode: 'placed', tracks: [], nets: [] } },
    'pcb/board.epcb2': F.epcb2({ outline: F.board(45, 30), comps: [F.comp('R1', { x: 800, y: 600, w: 40, h: 40 })] }),
    'DESIGN.md': '# DESIGN\nversion: 1.0.0\n',
    'BOM.csv': '位号,LCSC,名称,值,封装,贴装面,X(mm),Y(mm),旋转\nR1,C123456,Res,10k,0603,Top,20.32,15.24,0\n',
    'CHECKLIST.md': '# CHECKLIST\nversion: 1.0.0\n- [x] 电气门禁 evidence: .wishpcb/runs/r1/exec/pcb-drc.json\n',
    '纸样_1to1.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"></svg>',
  });
  const fake = F.fakeScripts(H.mkTmp('fake-native'));
  const runDir = path.join(d, '.wishpcb', 'runs', 'r1');
  const evidence = {
    'exec/session.json': { sessionId: 'cli-1', identity: { projectUuid: 'p1' } },
    'exec/capabilities.json': { ok: true, missing: [], classes: {} },
    'exec/operations.jsonl': '{"opId":"dump","op":"pcb.dump","status":"passed"}\n',
    'exec/backup.json': { sourceSha256: 'a', backupSha256: 'a' },
    'exec/sch-drc.json': { result: [] },
    'exec/pcb-drc.json': { result: { violations: [], complete: true } },
    'exec/route-result.json': goodRouteResult(),
    'exec/netlist-diff.json': { diff: [] },
    'exec/design-rules.json': { viaAnnularMinMil: 5 },
    'exec/copper.json': goodCopper(),
    'exec/pcb-dump.json': { outline: { x1: 0, y1: 0, x2: 100, y2: 100 }, components: [{ designator: 'R1', x: 50, y: 50, rotation: 0 }] },
    'exec/pour.json': { borders: [], poured: [] },
    'exec/sch-texts.json': { page: { x1: 0, y1: 0, x2: 100, y2: 100 }, items: [{ text: 'VCC', bbox: { x1: 1, y1: 1, x2: 9, y2: 9 } }] },
    'exec/silkscreen.json': { items: [] },
    'review/ledger.json': { schema: 'pcb-design-review/ledger/1', issues: [] },
    'manifest.json': { schema: 'pcb-exec/manifest/1', status: 'passed', plan: { operations: [{ opId: 'dump', op: 'pcb.dump' }] }, evidence: { sha256: 'e' } },
  };
  for (const [rel, content] of Object.entries(evidence)) H.write(path.join(runDir, rel), content);
  const inputHashes = {
    design: execEvidence.sha256File(path.join(d, 'design.json')),
    lock: execEvidence.sha256File(path.join(d, 'selection.lock.json')),
    bom: execEvidence.sha256File(path.join(d, 'BOM.csv')),
    pcbFile: execEvidence.sha256File(path.join(d, 'pcb', 'board.epcb2')),
    manifest: 'e',
  };
  H.write(path.join(runDir, 'review', 'sch-review.json'), nativeVerdict('S3', inputHashes));
  H.write(path.join(runDir, 'review', 'final-review.json'), nativeVerdict('S5', inputHashes));
  H.write(path.join(runDir, 'exec', 'project-export.json'), { sourceSha256: execEvidence.hashTree(d).sha256, exportSha256: execEvidence.hashTree(d).sha256 });
  const manifestPath = path.join(runDir, 'manifest.json');
  H.write(path.join(d, '.wishpcb', 'current.json'), { schema: 'pcb-exec/current/1', runId: 'r1', runDir: 'runs/r1', manifestPath: 'runs/r1/manifest.json', manifestSha256: execEvidence.sha256File(manifestPath), profile: 'native-v2', status: 'passed' });
  if (mutate) mutate(d, runDir);
  return { d, fake, runDir };
}

function nativeStatus(mutate, opts = {}) {
  const { d, fake } = makeNativeProject(mutate);
  try {
    return status(d, Object.assign({ env: { PCB_REQUIREMENTS_SCRIPTS: fake } }, opts));
  } finally { H.rmrf(d); }
}

s.test('native：完整证据链 → S6，且永不说可以打样', () => {
  const r = nativeStatus();
  H.code(r, 0, `native 全链应通过：${JSON.stringify(r.json.findings)}`);
  H.eq(r.json.stage, 'S6', '应推进到人工 S6');
  H.eq(r.json.profile, 'native-v2', 'current.json 应自动启用 native-v2');
  H.ok(!/可以打样/.test(r.stdout), '输出永不说可以打样');
});

/**
 * P3.3：native 工程带上 constraints.electrical.viaAnnularMin（frozen），
 * 且客户端规则未提供独立环距阈值 —— 电气门禁必须改用 constraints 阈值做几何判定。
 */
function nativeElectricalConstraints() {
  return {
    schema: 'pcb-placement/constraints/1',
    unit: 'mm',
    board: { outline: { type: 'rect', x1: 0, y1: 0, x2: 100, y2: 100 }, thickness_mm: 1.6, edge_clear_mm: 0.3 },
    expected_categories: [],
    levels: {
      L0: [],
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
    electrical: {
      viaAnnularMin: {
        value: 5,
        unit: 'mil',
        source: 'frozen',
        evidence: '用户 2026-12-15 冻结：制造厂规格最小环距 5mil',
        confirmed_by: 'user@2026-12-15',
      },
    },
  };
}

function nativeWithConstraintsThreshold(vias) {
  return nativeStatus((d, runDir) => {
    H.write(path.join(d, 'constraints.json'), nativeElectricalConstraints());
    H.write(path.join(d, 'layout', 'layout_v01', 'meta.json'), { schema: 'pcb-placement/candidate/1', id: 'layout_v01', seed: 1, deltas: [] });
    // 启用布局层后，权威 dump 必须同时满足 placement 的模型格式（ref/pads 映射）
    // 与 aesthetics 的 outline 读取。
    H.write(path.join(runDir, 'exec', 'pcb-dump.json'), {
      units: 'mil',
      outline: { x1: 0, y1: 0, x2: 100, y2: 100 },
      components: [{ ref: 'R1', layer: 1, x: 50, y: 50, rot: 0, footprint: { name: '0603' }, pads: ['P1'] }],
      pads: { P1: { id: 'P1', net: 'N1', layer: 1, number: '1', x: 50, y: 50, rot: 0, pad: ['RECT', 20, 20, 0] } },
    });
    H.write(path.join(d, 'layout', 'score.json'), { schema: 'pcb-placement/score/1', ok: true, ranking: [{ rank: 1, id: 'layout_v01' }] });
    // 客户端规则不再提供独立环距阈值 —— 只能靠 constraints
    H.write(path.join(runDir, 'exec', 'design-rules.json'), {
      schema: 'pcb-exec/design-rules/1',
      available: true,
      configurationName: 'JLCPCB Capability(Two Layers Board)',
      viaAnnularMinMil: null,
      viaAnnularMin: { available: false, notAvailable: 'viaAnnularMinMil', reason: '当前规则配置未暴露独立过孔环距字段' },
    });
    if (vias) {
      const copper = JSON.parse(fs.readFileSync(path.join(runDir, 'exec', 'copper.json'), 'utf8'));
      copper.vias = vias;
      copper.counts.vias = vias.length;
      H.write(path.join(runDir, 'exec', 'copper.json'), copper);
    }
    // constraints 必须比 score 旧，否则触发 F020
    H.touch(path.join(d, 'constraints.json'), '2026-12-14T10:00:00');
    H.touch(path.join(d, 'layout', 'score.json'), '2026-12-15T10:00:00');
    // 工程树被本次 mutate 改过，导出证据的哈希必须重算，否则 R023 会拦
    const h = execEvidence.hashTree(d).sha256;
    H.write(path.join(runDir, 'exec', 'project-export.json'), { sourceSha256: h, exportSha256: h });
  }, { placement: true });
}

s.test('native + constraints 阈值：环距足够 → 电气门禁放行，推进到 S6', () => {
  const r = nativeWithConstraintsThreshold([{ id: 'V1', net: 'N1', x: 55, y: 55, holeDiameter: 12, diameter: 24 }]);
  H.code(r, 0, `constraints 阈值应让电气门禁通过：${JSON.stringify(r.json.findings)}`);
  H.eq(r.json.placement.ok, true, '布局层必须通过（constraints 带 electrical 也要过 check）');
  H.ok(r.json.gates.electrical, '电气门禁应被调用');
  H.eq(r.json.gates.electrical.exit, 0, `电气门禁应通过，实际 ${r.json.gates.electrical.exit}`);
  H.eq(r.json.stage, 'S6', '应推进到人工 S6');
});

s.test('native + constraints 阈值：环距不足 → F025 阻断，不放行 S4.5', () => {
  const r = nativeWithConstraintsThreshold([{ id: 'V1', net: 'N1', x: 55, y: 55, holeDiameter: 12, diameter: 18 }]);
  H.code(r, 1, '环距 3mil < constraints 的 5mil 必须阻断');
  H.hasCode(r.json.findings, 'F025', '应报 F025', 'error');
});

// ---- P3.8b：native run dump 提升到 S3.5 后必须真过或硬失败，不得 0 pads 假绿
/**
 * pcb-exec 格式的 native dump（抄自 2026-12-15 真机只读导出：R1 = 0603 SMD，
 * J1 = 30mil 钻孔 through-hole），带 outline 以模拟 copper+boardOutline 组合导出。
 */
function nativeExecDump(over = {}) {
  const pad = (id, num, net, layer, x, mount, shape, hole, holeDiameter, componentId, designator) => ({
    id, net, layer, number: num, x, y: 175, rotation: 0,
    padShape: shape, shapeKind: shape[0], shapeWidth: shape[1], shapeHeight: shape[2],
    shapeRound: shape[0] === 'RECT' ? shape[3] : null, shapeSupported: true,
    hole, mount, holeType: hole ? hole[0] : null, holeDiameter,
    holeOffsetX: 0, holeOffsetY: 0, holeRotation: hole ? 90 : 0,
    metallization: true, padType: 0, specialPad: [], locked: false,
    bbox: { left: x - 30, right: x + 30, top: 205, bottom: 145, source: 'findPrimitives:ComponentPad' },
    designator, componentId, getError: null,
  });
  return Object.assign({
    schema: 'pcb-exec/pcb-dump/1',
    units: 'mil',
    pcb: { uuid: '5c69d7581b633d31', name: 'PCB1' },
    outline: { x1: 0, y1: 0, x2: 500, y2: 350 },
    counts: { lines: 0, arcs: 0, vias: 0, pads: 4, components: 2, pours: 0, poured: 0 },
    lines: [], arcs: [], vias: [], pours: [], poured: [],
    components: [
      { id: 'c5d4b546d84ad7ae', designator: 'R1', layer: 1, x: 150, y: 175, rotation: 0, footprintName: 'R0603', ref: 'R1', rot: 0, padIds: ['c5d4b546d84ad7aee7', 'c5d4b546d84ad7aee8'] },
      { id: 'e035846db67c0959', designator: 'J1', layer: 1, x: 300, y: 175, rotation: 0, footprintName: 'TH2', ref: 'J1', rot: 0, padIds: ['e035846db67c0959e1', 'e035846db67c0959e2'] },
    ],
    pads: [
      pad('c5d4b546d84ad7aee7', '2', 'NET_B', 1, 179.7, 'smd', ['RECT', 31.8, 34, 0], null, null, 'c5d4b546d84ad7ae', 'R1'),
      pad('c5d4b546d84ad7aee8', '1', 'NET_A', 1, 120.3, 'smd', ['RECT', 31.8, 34, 0], null, null, 'c5d4b546d84ad7ae', 'R1'),
      pad('e035846db67c0959e1', '1', 'NET_A', 12, 300, 'through-hole', ['ELLIPSE', 60, 60], ['ROUND', 30], 30, 'e035846db67c0959', 'J1'),
      pad('e035846db67c0959e2', '2', 'NET_B', 12, 400, 'through-hole', ['ELLIPSE', 60, 60], ['ROUND', 30], 30, 'e035846db67c0959', 'J1'),
    ],
    padGeometry: { normalized: true, padCount: 4, summaryCount: 4, padsThroughHole: 2, padsSmd: 2, padsMountUnknown: 0, padsWithGetError: 0, componentCount: 2, componentsWithoutPads: 0, padsWithoutComponent: 0 },
  }, over);
}

/** 与 native dump 配套的约束（板框 500×350mil = 12.7×8.89mm，L0 空以免与样本器件冲突）。 */
function nativeExecConstraints() {
  return {
    schema: 'pcb-placement/constraints/1',
    unit: 'mm',
    board: { outline: { type: 'rect', x1: 0, y1: 0, x2: 12.7, y2: 8.89 }, thickness_mm: 1.6, edge_clear_mm: 0.3 },
    expected_categories: [],
    levels: {
      L0: [],
      L1: [],
      L2: [
        { id: 'clear', kind: 'clear', mm: 0.16 },
        { id: 'probe', kind: 'probe', mm: 1.0 },
        { id: 'long-net', kind: 'long_net', mm: 40 },
        { id: 'density-cell', kind: 'density_cell', mm: 5 },
      ],
      L3: [{ id: 'grid', kind: 'grid', mm: 0.5 }, { id: 'align-tol', kind: 'align_tol', mm: 0.1 }],
    },
    unparsed: [],
  };
}

function withPlacementArtifacts(d, runDir, dump) {
  H.write(path.join(runDir, 'exec', 'pcb-dump.json'), dump);
  H.write(path.join(d, 'constraints.json'), nativeExecConstraints());
  H.write(path.join(d, 'layout', 'layout_v01', 'meta.json'), { schema: 'pcb-placement/candidate/1', id: 'layout_v01', seed: 1, deltas: [] });
  H.write(path.join(d, 'layout', 'score.json'), { schema: 'pcb-placement/score/1', ok: true, ranking: [{ rank: 1, id: 'layout_v01' }] });
  H.touch(path.join(d, 'constraints.json'), '2026-12-15T10:00:00');
  H.touch(path.join(d, 'layout', 'score.json'), '2026-12-16T10:00:00');
  // 工程树变了，导出证据哈希必须重算，否则 R023 会拦
  const h = execEvidence.hashTree(d).sha256;
  H.write(path.join(runDir, 'exec', 'project-export.json'), { sourceSha256: h, exportSha256: h });
}

s.test('native：run dump 是 pcb-exec 格式 → S3.5 真实通过，不因 0 pads 假绿', () => {
  const r = nativeStatus((d, runDir) => withPlacementArtifacts(d, runDir, nativeExecDump()));
  H.ok(r.json.gates.constraints, 'constraints 门禁应被调用');
  H.eq(r.json.gates.constraints.exit, 0, `约束应通过：${JSON.stringify(r.json.gates.constraints)}`);
  H.ok(r.json.gates.score, 'score 门禁应被调用（说明 dump 真被 placement 读进去了）');
  H.eq(r.json.gates.score.exit, 0, `native dump 应能被真实评分，实际 exit ${r.json.gates.score.exit}；stderr=${(r.json.gates.score.stderr || '').slice(0, 300)}`);
  H.eq(r.json.placement.ok, true, 'placement.ok 必须为 true');
  H.noCode(r.json.findings, 'F018', '不该报布局评分失败');
});

s.test('native：run dump 归属断链 → S3.5 硬失败并报 F018，不静默通过', () => {
  const broken = nativeExecDump();
  broken.pads.forEach((p) => { p.componentId = 'ffffffffffffffff'; });
  const r = nativeStatus((d, runDir) => withPlacementArtifacts(d, runDir, broken));
  H.code(r, 1, '归属断链必须阻断');
  H.hasCode(r.json.findings, 'F018', '应报 F018', 'error');
  H.ok(r.json.gates.score && r.json.gates.score.exit !== 0, 'score 门禁必须非零退出');
  H.eq(r.json.placement.ok, false, 'placement.ok 必须为 false');
  H.eq(r.json.stage, 'S3.5', '应停在 S3.5');
  H.ok(!r.json.gates.mech, '布局层没过，机械门禁不该跑');
});

s.test('native：run dump 是 pads 数组但缺 schema → S3.5 硬失败并报 F018', () => {
  const noSchema = nativeExecDump();
  delete noSchema.schema;
  const r = nativeStatus((d, runDir) => withPlacementArtifacts(d, runDir, noSchema));
  H.code(r, 1, '认不出格式的 dump 必须阻断');
  H.hasCode(r.json.findings, 'F018', '应报 F018', 'error');
});

// ---- P3.8c：E010 经既有 electrical 门禁汇入 F025（flow 逻辑不改）
/** 真实采样形状的金属化通孔焊盘（ELLIPSE 60×60 + ROUND 30mil 孔 → 环距 15mil）。 */
function flowThPad(over = {}) {
  // 放在 0..100 板框正中：外形 25..75 → 板边间距 25mil，满足默认 edgeClearanceMil=20，
  // 这样 A005（P3.9b 起按外形边界判）不会掩盖本用例真正要验的 E010。
  return Object.assign(smdPad('e035846db67c0959e1', 'N1', 50, 50), {
    layer: 12,
    padShape: ['ELLIPSE', 60, 60], shapeKind: 'ELLIPSE', shapeWidth: 60, shapeHeight: 60, shapeRound: null,
    hole: ['ROUND', 30], mount: 'through-hole', holeType: 'ROUND', holeDiameter: 30, holeRotation: 90,
    designator: 'J1', componentId: 'e035846db67c0959',
    bbox: { left: 25, right: 75, top: 75, bottom: 25, source: 'findPrimitives:ComponentPad' },
    x: 50, y: 50,
  }, over);
}

function flowCopperWith(pads) {
  return {
    counts: { lines: 1, arcs: 0, vias: 0, pads: pads.length, components: 1, pours: 0, poured: 0 },
    lines: [{ id: 'L1', net: 'N1', layer: 1, startX: 50, startY: 50, endX: 60, endY: 50, width: 10 }],
    arcs: [], vias: [], pads,
    components: [{ id: 'C1', designator: 'R1', x: 50, y: 50, rotation: 0 }],
    pours: [], poured: [],
  };
}

s.test('native S4.5：有金属化通孔焊盘但缺 pad_annular 阈值 → E010 汇入 F025，停在 S4.5', () => {
  const r = nativeStatus((d, runDir) => {
    H.write(path.join(runDir, 'exec', 'copper.json'), flowCopperWith([flowThPad()]));
  });
  H.code(r, 1, '无阈值时必须 fail-closed 阻断');
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
  const f = H.hasCode(r.json.findings, 'F025', '应映射为 F025', 'error');
  H.ok(/E010/.test(f.msg), `F025 消息应点名 E010，实际「${f.msg}」`);
  H.ok(/pad_annular_min_mil/.test(f.msg), '应提示去 req.electrical_rules 填阈值');
});

s.test('native S4.5：constraints 提供 padAnnularMin 且环距达标 → E010 通过，推进到 S6', () => {
  const r = nativeStatus((d, runDir) => {
    H.write(path.join(runDir, 'exec', 'copper.json'), flowCopperWith([flowThPad()]));
    const c = nativeElectricalConstraints();
    c.electrical.padAnnularMin = {
      value: 5,
      unit: 'mil',
      source: 'frozen',
      evidence: '用户 2026-12-16 冻结：制造厂规格通孔焊盘最小环距 5mil',
      confirmed_by: 'user@2026-12-16',
    };
    H.write(path.join(d, 'constraints.json'), c);
    H.write(path.join(d, 'layout', 'layout_v01', 'meta.json'), { schema: 'pcb-placement/candidate/1', id: 'layout_v01', seed: 1, deltas: [] });
    H.write(path.join(d, 'layout', 'score.json'), { schema: 'pcb-placement/score/1', ok: true, ranking: [{ rank: 1, id: 'layout_v01' }] });
    H.write(path.join(runDir, 'exec', 'pcb-dump.json'), {
      units: 'mil',
      outline: { x1: 0, y1: 0, x2: 100, y2: 100 },
      components: [{ ref: 'R1', layer: 1, x: 50, y: 50, rot: 0, footprint: { name: '0603' }, pads: ['P1'] }],
      pads: { P1: { id: 'P1', net: 'N1', layer: 1, number: '1', x: 50, y: 50, rot: 0, pad: ['RECT', 20, 20, 0], hole: null } },
    });
    H.touch(path.join(d, 'constraints.json'), '2026-12-15T10:00:00');
    H.touch(path.join(d, 'layout', 'score.json'), '2026-12-16T10:00:00');
    const h = execEvidence.hashTree(d).sha256;
    H.write(path.join(runDir, 'exec', 'project-export.json'), { sourceSha256: h, exportSha256: h });
  }, { placement: true });
  H.code(r, 0, `环距 15mil ≥ 5mil 应放行：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'F025', '不该报电气门禁失败');
  H.eq(r.json.stage, 'S6', '应推进到人工 S6');
  H.eq(r.json.gates.electrical.exit, 0, '电气门禁应通过');
});

s.test('native S4.5：constraints 提供 padAnnularMin 但环距不足 → E010 汇入 F025', () => {
  const r = nativeStatus((d, runDir) => {
    H.write(path.join(runDir, 'exec', 'copper.json'), flowCopperWith([flowThPad()]));
    const c = nativeElectricalConstraints();
    c.electrical.padAnnularMin = { value: 20, unit: 'mil', source: 'frozen', evidence: '制造厂规格 20mil', confirmed_by: 'user@2026-12-16' };
    H.write(path.join(d, 'constraints.json'), c);
    H.write(path.join(d, 'layout', 'layout_v01', 'meta.json'), { schema: 'pcb-placement/candidate/1', id: 'layout_v01', seed: 1, deltas: [] });
    H.write(path.join(d, 'layout', 'score.json'), { schema: 'pcb-placement/score/1', ok: true, ranking: [{ rank: 1, id: 'layout_v01' }] });
    H.write(path.join(runDir, 'exec', 'pcb-dump.json'), {
      units: 'mil',
      outline: { x1: 0, y1: 0, x2: 100, y2: 100 },
      components: [{ ref: 'R1', layer: 1, x: 50, y: 50, rot: 0, footprint: { name: '0603' }, pads: ['P1'] }],
      pads: { P1: { id: 'P1', net: 'N1', layer: 1, number: '1', x: 50, y: 50, rot: 0, pad: ['RECT', 20, 20, 0], hole: null } },
    });
    H.touch(path.join(d, 'constraints.json'), '2026-12-15T10:00:00');
    H.touch(path.join(d, 'layout', 'score.json'), '2026-12-16T10:00:00');
    const h = execEvidence.hashTree(d).sha256;
    H.write(path.join(runDir, 'exec', 'project-export.json'), { sourceSha256: h, exportSha256: h });
  }, { placement: true });
  H.code(r, 1, '环距 15mil < 20mil 必须阻断');
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
  const f = H.hasCode(r.json.findings, 'F025', '应映射为 F025', 'error');
  H.ok(/E010/.test(f.msg), `F025 消息应点名 E010，实际「${f.msg}」`);
});

s.test('native：新 schema 丝印证据压焊盘 → A006 汇入 F026', () => {
  const r = nativeStatus((d, runDir) => {
    // 抄自 2026-12-16 真机采样的 silkscreen.json 结构（schema pcb-exec/silkscreen/1）
    H.write(path.join(runDir, 'exec', 'silkscreen.json'), {
      schema: 'pcb-exec/silkscreen/1',
      source: 'PCB_PrimitiveAttribute.getAll + PCB_PrimitiveString.getAll + PCB_Primitive.findPrimitives',
      units: 'mil',
      coordinateSystem: 'cartesian-y-up',
      available: true,
      notAvailable: null,
      truncated: false,
      reason: null,
      summary: { itemCount: 1, attributeCount: 3, stringCount: 0, hiddenAttributeCount: 2, topItemCount: 1, bottomItemCount: 0, itemsMissingBBox: 0, itemsWithGetError: 0 },
      items: [{
        id: '9c355d9254f3db89e16', kind: 'attribute', text: 'R1', ref: 'R1', componentId: '9c355d9254f3db89',
        layerId: 3, layer: 'top', mirror: false, mirrored: false, reverse: false,
        heightMil: 45, lineWidthMil: 6, rotation: 90, alignMode: 3, x: 50, y: 50,
        bbox: { x1: 40, y1: 40, x2: 70, y2: 70, source: 'findPrimitives' },
        pin1: null, polarity: null, key: 'Designator', valueVisible: true, getError: null,
      }],
      exportedAt: '2026-12-16T00:00:00Z',
    });
  });
  H.code(r, 1, '丝印压焊盘必须阻断');
  H.hasCode(r.json.findings, 'F026', '应映射为 F026', 'error');
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
});

s.test('native：丝印证据 available=false → A006/A007/A008 阻断并汇入 F026', () => {
  const r = nativeStatus((d, runDir) => {
    H.write(path.join(runDir, 'exec', 'silkscreen.json'), {
      schema: 'pcb-exec/silkscreen/1',
      source: 'PCB_PrimitiveAttribute.getAll + PCB_PrimitiveString.getAll + PCB_Primitive.findPrimitives',
      units: 'mil',
      available: false,
      notAvailable: 'silkscreen',
      reason: 'pcb_PrimitiveAttribute.getAll 失败：UNSUPPORTED 扩展 API 不可用',
      summary: null,
      items: [],
    });
  });
  H.code(r, 1, '丝印证据不可用必须阻断');
  H.hasCode(r.json.findings, 'F026', '应映射为 F026', 'error');
});

s.test('native：--native 但缺 current → F021', () => {
  const d = proj({ 'req.json': F.goodReq(), 'selection.lock.json': F.goodLock({ items: [] }), 'design.json': { version: '1.0.0' } });
  const fake = F.fakeScripts(H.mkTmp('fake-native-missing'));
  try {
    const r = status(d, { native: true, env: { PCB_REQUIREMENTS_SCRIPTS: fake } });
    H.code(r, 1, '缺 current 必须阻断');
    H.hasCode(r.json.findings, 'F021', '应报 F021', 'error');
  } finally { H.rmrf(d); }
});

s.test('native：manifest 哈希不匹配 → F022，下游不放行', () => {
  const r = nativeStatus((d) => {
    const cur = path.join(d, '.wishpcb', 'current.json');
    const j = JSON.parse(fs.readFileSync(cur, 'utf8'));
    j.manifestSha256 = crypto.createHash('sha256').update('tampered').digest('hex');
    H.write(cur, j);
  });
  H.code(r, 1, '哈希不匹配必须阻断');
  H.hasCode(r.json.findings, 'F022', '应报 F022', 'error');
  H.eq(r.json.gates.mech, undefined, '上游证据无效时不得运行机械门禁');
});

s.test('native：缺 session/backup 身份证据 → F023', () => {
  const r = nativeStatus((d, runDir) => {
    fs.rmSync(path.join(runDir, 'exec', 'session.json'));
    H.write(path.join(runDir, 'manifest.json'), { schema: 'pcb-exec/manifest/1', status: 'passed', plan: { operations: [{ opId: 'x', op: 'layout.apply' }] } });
    const cur = path.join(d, '.wishpcb', 'current.json');
    const j = JSON.parse(fs.readFileSync(cur, 'utf8'));
    j.manifestSha256 = execEvidence.sha256File(path.join(runDir, 'manifest.json'));
    H.write(cur, j);
  });
  H.hasCode(r.json.findings, 'F023', '身份/备份无效必须拦', 'error');
});

// ---- P3.6：F023 只针对真实写操作（route.apply 的 effect 由策略决定）
/** 改写 manifest 的 strategy / plan.operations，并同步 current.json 的哈希（否则触发 F022）。 */
function setManifestPlan(d, runDir, { strategy, operations }) {
  const file = path.join(runDir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (strategy !== undefined) m.strategy = strategy;
  m.plan = Object.assign({}, m.plan, { operations });
  H.write(file, m);
  const cur = path.join(d, '.wishpcb', 'current.json');
  const j = JSON.parse(fs.readFileSync(cur, 'utf8'));
  j.manifestSha256 = execEvidence.sha256File(file);
  H.write(cur, j);
}

function dropBackup(runDir) {
  fs.rmSync(path.join(runDir, 'exec', 'backup.json'), { force: true });
}

s.test('native：manual-assisted 只读 route.apply 的 passed run 无备份 → 不报 F023，nativeValid=true', () => {
  const r = nativeStatus((d, runDir) => {
    dropBackup(runDir);
    setManifestPlan(d, runDir, { strategy: 'manual-assisted', operations: [{ opId: 'route', op: 'route.apply', effect: 'read' }] });
  });
  H.code(r, 0, `只读飞线导出不该被备份要求拦住：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'F023', 'manual-assisted 只读 run 不得报 F023');
  H.eq(r.json.native.valid, true, 'nativeValid 必须为 true，否则下游门禁全不跑');
  H.eq(r.json.stage, 'S6', '应能推进到人工 S6');
  H.ok(r.json.gates.mech, '机械门禁应被放行运行');
  H.ok(r.json.gates.electrical, '电气门禁应被放行运行');
});

s.test('native：auto route.apply 无备份 → 必须报 F023', () => {
  const r = nativeStatus((d, runDir) => {
    dropBackup(runDir);
    setManifestPlan(d, runDir, { strategy: 'auto', operations: [{ opId: 'route', op: 'route.apply', effect: 'write' }] });
  });
  H.code(r, 1, '自动布线是写操作，缺备份必须阻断');
  H.hasCode(r.json.findings, 'F023', '应报 F023', 'error');
  H.eq(r.json.native.valid, false, 'nativeValid 必须为 false');
});

for (const op of ['layout.apply', 'pcb.importChanges', 'pcb.rebuildPour']) {
  s.test(`native：${op} 无备份 → 必须报 F023`, () => {
    const r = nativeStatus((d, runDir) => {
      dropBackup(runDir);
      setManifestPlan(d, runDir, { strategy: 'manual-assisted', operations: [{ opId: 'w', op, effect: 'write' }] });
    });
    H.code(r, 1, `${op} 是写操作，缺备份必须阻断`);
    H.hasCode(r.json.findings, 'F023', '应报 F023', 'error');
  });
}

s.test('native：旧 manifest 无 effect + strategy=manual-assisted → route.apply 按 read，不报 F023', () => {
  const r = nativeStatus((d, runDir) => {
    dropBackup(runDir);
    setManifestPlan(d, runDir, { strategy: 'manual-assisted', operations: [{ opId: 'route', op: 'route.apply' }] });
  });
  H.code(r, 0, `回退判定应按只读处理：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'F023', '不得因为操作名是 route.apply 就当写操作');
  H.eq(r.json.native.valid, true, 'nativeValid 必须为 true');
});

s.test('native：旧 manifest 无 effect + strategy=auto → route.apply 按 write，报 F023', () => {
  const r = nativeStatus((d, runDir) => {
    dropBackup(runDir);
    setManifestPlan(d, runDir, { strategy: 'auto', operations: [{ opId: 'route', op: 'route.apply' }] });
  });
  H.code(r, 1, 'auto 策略下缺备份必须阻断');
  H.hasCode(r.json.findings, 'F023', '应报 F023', 'error');
});

s.test('native：旧 manifest 无 effect 且无 strategy → route.apply 保守按 write，报 F023', () => {
  const r = nativeStatus((d, runDir) => {
    dropBackup(runDir);
    const file = path.join(runDir, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete m.strategy;
    m.plan = Object.assign({}, m.plan, { operations: [{ opId: 'route', op: 'route.apply' }] });
    H.write(file, m);
    const cur = path.join(d, '.wishpcb', 'current.json');
    const j = JSON.parse(fs.readFileSync(cur, 'utf8'));
    j.manifestSha256 = execEvidence.sha256File(file);
    H.write(cur, j);
  });
  H.code(r, 1, '策略未知时不得放宽备份要求');
  H.hasCode(r.json.findings, 'F023', '应报 F023', 'error');
});

s.test('native：effect 与 op 名不一致时以 manifest.effect 为准（write 不得放宽）', () => {
  const r = nativeStatus((d, runDir) => {
    dropBackup(runDir);
    setManifestPlan(d, runDir, { strategy: 'manual-assisted', operations: [{ opId: 'dump', op: 'pcb.dump', effect: 'write' }] });
  });
  H.code(r, 1, 'manifest 说 write 就必须有备份，即使操作名看起来只读');
  H.hasCode(r.json.findings, 'F023', '应报 F023', 'error');
});

s.test('native：effect=read 的 layout.apply 以 manifest 为准，不因操作名强制要备份', () => {
  const r = nativeStatus((d, runDir) => {
    dropBackup(runDir);
    setManifestPlan(d, runDir, { strategy: 'manual-assisted', operations: [{ opId: 'layout', op: 'layout.apply', effect: 'read' }] });
  });
  H.noCode(r.json.findings, 'F023', 'effect 是权威判定，不再按名字猜');
  H.eq(r.json.native.valid, true, 'nativeValid 必须为 true');
});

s.test('native：未知操作名且无 effect → 保守按 write，缺备份报 F023', () => {
  const r = nativeStatus((d, runDir) => {
    dropBackup(runDir);
    setManifestPlan(d, runDir, { strategy: 'manual-assisted', operations: [{ opId: 'x', op: 'something.new' }] });
  });
  H.hasCode(r.json.findings, 'F023', '未知操作不得默认放行', 'error');
});

s.test('native：写操作备份哈希不一致 → 仍报 F023（语义未放宽）', () => {
  const r = nativeStatus((d, runDir) => {
    H.write(path.join(runDir, 'exec', 'backup.json'), { sourceSha256: 'a', backupSha256: 'b' });
    setManifestPlan(d, runDir, { strategy: 'auto', operations: [{ opId: 'route', op: 'route.apply', effect: 'write' }] });
  });
  H.code(r, 1, '备份哈希不一致必须阻断');
  H.hasCode(r.json.findings, 'F023', '应报 F023', 'error');
});

s.test('native：只读 run 有备份也不影响放行（备份不是只读的前提）', () => {
  const r = nativeStatus((d, runDir) => {
    setManifestPlan(d, runDir, { strategy: 'manual-assisted', operations: [{ opId: 'route', op: 'route.apply', effect: 'read' }] });
  });
  H.code(r, 0, `只读 run 带备份同样应通过：${JSON.stringify(r.json.findings)}`);
  H.noCode(r.json.findings, 'F023', '不得报 F023');
});

s.test('native：SCH DRC 失败 → F024，停在 S3', () => {
  const r = nativeStatus((d, runDir) => H.write(path.join(runDir, 'exec', 'sch-drc.json'), { result: [{ code: 'X' }] }));
  H.eq(r.json.stage, 'S3', '应停在 S3');
  H.hasCode(r.json.findings, 'F024', '应映射为 F024', 'error');
});

s.test('native：电气证据失败 → F025，停在 S4.5', () => {
  const r = nativeStatus((d, runDir) => H.write(path.join(runDir, 'exec', 'pcb-drc.json'), { result: { code: 'INCOMPLETE_RESULT' } }));
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
  H.hasCode(r.json.findings, 'F025', '应映射为 F025', 'error');
});

s.test('native：美观硬错误 → F026', () => {
  const r = nativeStatus((d, runDir) => H.write(path.join(runDir, 'exec', 'sch-texts.json'), { page: { x1: 0, y1: 0, x2: 100, y2: 100 }, items: [{ text: 'A', bbox: { x1: 0, y1: 0, x2: 10, y2: 10 } }, { text: 'B', bbox: { x1: 5, y1: 5, x2: 15, y2: 15 } }] }));
  H.hasCode(r.json.findings, 'F026', '美观硬错误必须拦', 'error');
});

// ---- P3.10：A003 的新证据经既有美观门禁汇入 F026（链路证明，不改 flow 逻辑）
s.test('native：原理图文本证据不可用（新 schema）→ F026，停在 S4.5', () => {
  const SCH_TEXTS = require('../../pcb-exec/scripts/lib/sch-texts');
  const raw = require('../../pcb-exec/tests/lib/fake-cli').defaultSchTexts();
  const ev = SCH_TEXTS.normalize(Object.assign({}, raw, {
    activated: false, texts: [], bboxes: [],
  }));
  H.eq(ev.available, false, '前置：未确认激活时证据必须不可用');
  const r = nativeStatus((d, runDir) => H.write(path.join(runDir, 'exec', 'sch-texts.json'), ev));
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
  H.hasCode(r.json.findings, 'F026', '文本证据不可用必须经美观门禁拦住', 'error');
});

s.test('native：真实采样的文本重叠 + 裁切（新 schema）→ F026', () => {
  const SCH_TEXTS = require('../../pcb-exec/scripts/lib/sch-texts');
  const raw = require('../../pcb-exec/tests/lib/fake-cli').defaultSchTexts();
  const ev = SCH_TEXTS.normalize(raw); // 真机采样：MID/OVERLAP 真实相交、EDGE 真实出页
  H.eq(ev.available, true, '前置：真实样本应可用');
  H.eq(ev.items.length, 5, '前置：5 条真实文本');
  const r = nativeStatus((d, runDir) => H.write(path.join(runDir, 'exec', 'sch-texts.json'), ev));
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
  H.hasCode(r.json.findings, 'F026', '真实重叠/裁切必须经美观门禁拦住', 'error');
});

s.test('native：缺 final verdict → F027/F030，停在 S5', () => {
  const r = nativeStatus((d, runDir) => fs.rmSync(path.join(runDir, 'review', 'final-review.json')));
  H.eq(r.json.stage, 'S5', '应停在 S5');
  H.hasCode(r.json.findings, 'F027', '评审状态必须拦', 'error');
  H.hasCode(r.json.findings, 'F030', '必需 verdict 缺失必须拦', 'error');
});

s.test('native：三文档缺失 → F028', () => {
  const r = nativeStatus((d) => fs.rmSync(path.join(d, 'CHECKLIST.md')));
  H.hasCode(r.json.findings, 'F028', '三文档同步必须拦', 'error');
});

s.test('native：布线未完成 → F029，停在 S4.5', () => {
  const r = nativeStatus((d, runDir) => H.write(path.join(runDir, 'exec', 'route-result.json'), { strategy: 'manual-assisted', status: 'manual-required', unroutedCount: 2 }));
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
  H.hasCode(r.json.findings, 'F029', '布线未完成必须拦', 'error');
});

// ---- P3.4：真实飞线证据下的 F029
s.test('native：真实未布通 route-result（total=2）→ F029，停在 S4.5', () => {
  const r = nativeStatus((d, runDir) => H.write(path.join(runDir, 'exec', 'route-result.json'), goodRouteResult({
    status: 'manual-required',
    unroutedCount: 2,
    ratlineTotal: 2,
    ratlineAccumulated: 2,
    ratlineNets: ['LINK', 'RETURN'],
    ratlines: [{ primitiveId: 'ratf9ff5b1523137722e7ce30b208f745605fe8', net: 'LINK', startId: 'f9ff5b1523137722e7', endId: 'ce30b208f745605fe8', start: { x: 179.66000000000003, y: 150 }, end: { x: 320.34, y: 150 }, length: 140.67999999999998, locked: false }],
    note: '仍有 2 条飞线（来源：total）；manual-required 不是完成',
  })));
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
  H.hasCode(r.json.findings, 'F029', '真实飞线未清零必须拦', 'error');
});

s.test('native：route-result status=unknown（飞线无法解析）→ F029，不放行', () => {
  const r = nativeStatus((d, runDir) => H.write(path.join(runDir, 'exec', 'route-result.json'), goodRouteResult({
    status: 'unknown',
    unroutedCount: null,
    unroutedCountSource: null,
    ratlineCalculatingStatus: null,
    reason: '飞线计算状态未获取，空飞线不可信',
  })));
  H.eq(r.json.stage, 'S4.5', '应停在 S4.5');
  H.hasCode(r.json.findings, 'F029', 'unknown 不得当作完成', 'error');
});

s.test('native：缺 route-result.json → F029', () => {
  const r = nativeStatus((d, runDir) => H.rmrf(path.join(runDir, 'exec', 'route-result.json')));
  H.hasCode(r.json.findings, 'F029', '缺布线证据必须拦', 'error');
});

s.test('native：显式 auto 与证据策略不一致 → F029', () => {
  const r = nativeStatus(null, { route: 'auto' });
  H.hasCode(r.json.findings, 'F029', '策略不一致必须拦', 'error');
});

s.test('native：非法 route 值 → F029', () => {
  const r = nativeStatus(null, { route: 'magic' });
  H.hasCode(r.json.findings, 'F029', '非法策略必须拦', 'error');
});

s.test('native：.wishpcb 备份目录不参与 PCB 候选扫描', () => {
  const r = nativeStatus((d, runDir) => {
    H.write(path.join(runDir, 'backup', 'project', 'pcb', 'aaa-old.epcb2'), F.epcb2({ outline: F.board(10, 10) }));
  });
  H.eq(r.json.artifacts.pcb, 'pcb/board.epcb2', '绝不能选中 .wishpcb 里的备份 PCB');
  H.noCode(r.json.findings, 'F016', '备份目录不应制造多副本警告');
});

s.test('native：F024 的 next 命令指向原理图证据与电气门禁', () => {
  const { d, fake } = makeNativeProject((dir, runDir) => H.write(path.join(runDir, 'exec', 'sch-drc.json'), { result: [{ code: 'X' }] }));
  try {
    const r = H.run(FLOW, ['next', '--project', d], { env: { PCB_REQUIREMENTS_SCRIPTS: fake } });
    H.code(r, 1, '失败时 next 也应非零退出');
    H.ok(/sch\.exportEvidence/.test(r.stdout), '应指向 pcb-exec 原理图证据导出');
    H.ok(/electrical\.js check --project .* --stage S3/.test(r.stdout), '应指向 S3 电气门禁');
  } finally { H.rmrf(d); }
});

s.test('legacy：显式 profile 不读取 native 证据，也不伪装原生通过', () => {
  const r = nativeStatus(null, { profile: 'legacy' });
  H.eq(r.json.profile, 'legacy', '显式 profile 应优先');
  H.eq(r.json.native.enabled, false, 'legacy 不启用原生门禁');
  H.ok(r.json.profileWarning && /不把 S4\.5\/S5 当原生通过/.test(r.json.profileWarning), 'legacy 必须给出明确警告');
});

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
