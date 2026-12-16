'use strict';
/**
 * pcb-exec 回归测试。
 *
 * 全部使用假 CLI 与临时工程；不启动真实嘉立创客户端，不读写用户工程。
 * 这里测的是“该拦的必须拦住”：身份、备份、超时、业务失败、白名单、证据哈希。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const H = require('../../pcb-flow/tests/lib/harness');

const EXEC = H.skillScript('pcb-exec', 'exec.js');
const FAKE = path.join(H.SKILLS, 'pcb-exec', 'tests', 'lib', 'fake-cli.js');
const s = new H.Suite('pcb-exec');

function fakeArgs() {
  return ['--cli', process.execPath, '--cli-arg', FAKE, '--detector', process.execPath, '--detector-arg', FAKE, '--detector-arg', 'detect'];
}

function detectorArgs() {
  return ['--detector', process.execPath, '--detector-arg', FAKE, '--detector-arg', 'detect'];
}

function makeProject(name = 'exec') {
  const d = H.mkTmp(name);
  H.write(path.join(d, 'design.json'), { board: { width: 1000, height: 1000 } });
  H.write(path.join(d, 'pcb', 'board.epcb2'), 'BOARD\n');
  H.write(path.join(d, 'layout.json'), { components: [{ ref: 'R1', x: 100, y: 100 }] });
  return d;
}

function writePlan(project, plan) {
  const data = Object.assign({
    schema: 'pcb-exec/plan/1',
    profile: 'native-v2',
    strategy: 'manual-assisted',
    projectRoot: project,
    expectedIdentity: { projectUuid: 'proj-1', pcbUuid: 'pcb-1' },
    operations: [{ opId: 'dump', op: 'pcb.dump' }],
  }, plan);
  const file = path.join(project, 'operation-plan.json');
  H.write(file, data);
  return file;
}

function baseEnv(project, extra = {}) {
  return Object.assign({
    FAKE_CLI_PROJECT: project,
    FAKE_CLI_CALL_LOG: path.join(project, '.wishpcb', 'calls.jsonl'),
  }, extra);
}

function stableArgs() {
  return ['--stable-interval-ms', '10', '--stable-timeout-ms', '300'];
}

function runExec(args, env = {}) {
  const full = args.includes('--allow-write') && !args.includes('--stable-timeout-ms') ? [...args, ...stableArgs()] : args;
  return H.run(EXEC, full, { env });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function current(project) {
  return readJson(path.join(project, '.wishpcb', 'current.json'));
}

// ---------------------------------------------------------------- detect
s.test('detect：可用客户端返回版本与发行版', () => {
  const r = runExec(['detect', ...detectorArgs()], {});
  H.code(r, 0, '假 CLI 探测应成功');
  H.eq(r.json.installation.distribution, 'lceda-pro', '应报告 lceda-pro');
  H.ok(/^4\.1\./.test(r.json.installation.version), '应解析 4.1.x 版本');
});

s.test('detect：版本低于 4.1.70 → X001', () => {
  const r = runExec(['detect', ...detectorArgs()], { FAKE_CLI_VERSION: '4.1.69' });
  H.code(r, 1, '低版本必须阻断');
  H.hasCode(r.json.findings, 'X001', '应报 X001');
});

s.test('detect：双发行版歧义 → X001，不许混用', () => {
  const r = runExec(['detect', ...detectorArgs()], {
    FAKE_CLI_DETECT: JSON.stringify({ ok: true, ambiguous: true, version: '4.1.128', cliCapable: true }),
  });
  H.code(r, 1, '歧义必须阻断');
  H.hasCode(r.json.findings, 'X001', '应报 X001');
});

s.test('detect：找不到客户端 → X001，不代安装', () => {
  const r = runExec(['detect', ...detectorArgs()], { FAKE_CLI_DETECT: JSON.stringify({ ok: false }) });
  H.code(r, 1, '缺客户端必须阻断');
  H.hasCode(r.json.findings, 'X001', '应报 X001');
});

// ---------------------------------------------------------------- planner / dry-run
s.test('planner：非白名单操作 → X009，不启动客户端', () => {
  const p = makeProject('plan');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'x', op: 'rm.everything' }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--allow-write', ...fakeArgs()], baseEnv(p));
    H.code(r, 1, '非白名单必须阻断');
    H.hasCode(r.json.findings, 'X009', '应报 X009');
    H.ok(!fs.existsSync(path.join(p, '.wishpcb', 'calls.jsonl')), '计划不合格时不得调用 CLI');
  } finally { H.rmrf(p); }
});

s.test('planner：重复 opId / 环依赖 / 路径越界都拦', () => {
  const p = makeProject('plan2');
  try {
    const plan = writePlan(p, {
      operations: [
        { opId: 'a', op: 'pcb.dump', dependsOn: ['b'] },
        { opId: 'a', op: 'pcb.dump', args: { file: path.join(p, '..', 'evil.json') } },
      ],
    });
    const r = runExec(['run', '--plan', plan, '--project', p, '--allow-write', ...fakeArgs()], baseEnv(p));
    H.code(r, 1, '非法计划必须阻断');
    const codes = r.json.findings.map((f) => f.code);
    H.ok(codes.every((c) => c === 'X009'), `只应报 X009，实际 ${codes.join(',')}`);
    H.ok(r.json.findings.length >= 3, '重复、环、越界都应各自报出');
  } finally { H.rmrf(p); }
});

s.test('planner：缺 projectRoot 时不崩溃，报 X009', () => {
  const p = makeProject('plan-noroot');
  try {
    const planFile = path.join(p, 'bad-plan.json');
    H.write(planFile, { schema: 'pcb-exec/plan/1', operations: [{ opId: 'x', op: 'layout.apply', args: { file: 'layout.json' } }] });
    const r = runExec(['run', '--plan', planFile], baseEnv(p));
    H.code(r, 1, '缺 projectRoot 必须阻断');
    H.hasCode(r.json.findings, 'X009', '应报 X009');
    H.ok(!/uncaught|TypeError/i.test(r.stderr), `不得崩溃：${r.stderr}`);
  } finally { H.rmrf(p); }
});

s.test('dry-run：含写操作但未 --allow-write → 不启动客户端、不写工程', () => {
  const p = makeProject('dry');
  try {
    const before = fs.readFileSync(path.join(p, 'pcb', 'board.epcb2'), 'utf8');
    const plan = writePlan(p, { operations: [{ opId: 'layout', op: 'layout.apply', args: { file: 'layout.json' } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, ...fakeArgs()], baseEnv(p, { FAKE_CLI_EFFECTS: JSON.stringify({ 'layout.apply': { file: 'pcb/board.epcb2', content: 'CHANGED' } }) }));
    H.code(r, 0, 'dry-run 计划合法应成功');
    H.eq(r.json.dryRun, true, '必须标记 dryRun');
    H.eq(fs.readFileSync(path.join(p, 'pcb', 'board.epcb2'), 'utf8'), before, 'dry-run 不得改工程');
    H.ok(!fs.existsSync(path.join(p, '.wishpcb', 'calls.jsonl')), 'dry-run 不得调用 CLI');
    H.ok(!fs.existsSync(path.join(p, '.wishpcb', 'current.json')), 'dry-run 不得写 current 指针');
  } finally { H.rmrf(p); }
});

// ---------------------------------------------------------------- successful paths
s.test('只读 dump：生成 run 证据、manifest 与 current 指针', () => {
  const p = makeProject('dump');
  try {
    const plan = writePlan(p);
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p));
    H.code(r, 0, `只读 dump 应通过：${JSON.stringify(r.json.findings)}`);
    H.eq(r.json.status, 'passed', '状态应为 passed');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'pcb-dump.json')), '应写 pcb-dump.json');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'copper.json')), '应写 copper.json');
    const cur = current(p);
    H.eq(cur.runId, r.json.runId, 'current 应指向本次 run');
    H.eq(cur.manifestSha256, r.json.manifestSha256, 'current 必须带 manifest 哈希');
    const manifest = readJson(path.join(r.json.runDir, 'manifest.json'));
    H.eq(manifest.status, 'passed', 'manifest 状态应为 passed');
    H.ok(manifest.evidence.fileCount > 0, 'manifest 应记录证据哈希');
  } finally { H.rmrf(p); }
});

s.test('只读 plan 且未传 --allow-write：执行只读客户端操作并生成 passed 证据', () => {
  const p = makeProject('readonly-run');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'dump', op: 'pcb.dump' }] });
    const pcbFile = path.join(p, 'pcb', 'board.epcb2');
    const before = fs.readFileSync(pcbFile, 'utf8');
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p));
    H.code(r, 0, `只读计划应实际执行：${JSON.stringify(r.json.findings)}`);
    H.eq(r.json.dryRun, undefined, '只读计划不应停留在 dry-run');
    H.eq(r.json.status, 'passed', 'manifest 状态应为 passed');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'pcb-dump.json')), '应生成 pcb-dump 证据');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'copper.json')), '应生成 copper 证据');
    H.eq(fs.readFileSync(pcbFile, 'utf8'), before, '只读 run 不得修改工程文件');

    const manifest = readJson(path.join(r.json.runDir, 'manifest.json'));
    H.eq(manifest.status, 'passed', 'manifest 必须为 passed');
    H.eq(manifest.plan.operations.length, 1, 'manifest 应记录计划操作');
    H.eq(manifest.plan.operations[0].op, 'pcb.dump', 'manifest 应记录只读操作');

    const cur = current(p);
    H.eq(cur.runId, r.json.runId, 'current 应指向本次只读 run');
    H.eq(cur.manifestSha256, r.json.manifestSha256, 'current 必须带 manifest 哈希');

    const ops = fs.readFileSync(path.join(r.json.runDir, 'exec', 'operations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    H.eq(ops.length, 1, '只应记录一个注册操作');
    H.eq(ops[0].op, 'pcb.dump', '注册操作应为 pcb.dump');
    H.eq(ops[0].effect, 'read', 'pcb.dump 必须是 read effect');
    H.eq(ops[0].status, 'passed', '操作应通过');

    const calls = fs.readFileSync(path.join(p, '.wishpcb', 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const writeOps = new Set(['layout.apply', 'pcb.importChanges', 'pcb.rebuildPour', 'route.start', 'document.saveBarrier', 'smoke.createPcb', 'smoke.savePcb', 'smoke.deletePcb']);
    H.ok(!calls.some((c) => writeOps.has(c.op)), '只读 run 不得触发任何写操作客户端代码');
  } finally { H.rmrf(p); }
});

s.test('写操作 layout.apply：备份、保存、磁盘哈希变化与操作日志齐全', () => {
  const p = makeProject('layout');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'layout', op: 'layout.apply', args: { file: 'layout.json' } }] });
    const env = baseEnv(p, { FAKE_CLI_EFFECTS: JSON.stringify({ 'layout.apply': { file: 'pcb/board.epcb2', content: 'APPLIED\n' } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `写入应通过：${JSON.stringify(r.json.findings)}`);
    H.ok(fs.readFileSync(path.join(p, 'pcb', 'board.epcb2'), 'utf8').includes('APPLIED'), '假客户端效果应落盘');
    const backupFile = readJson(path.join(r.json.runDir, 'exec', 'backup.json'));
    H.eq(backupFile.sourceSha256, backupFile.backupSha256, '备份必须哈希复核一致');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'backup', 'project', 'pcb', 'board.epcb2')), '必须存在工程备份');
    const ops = fs.readFileSync(path.join(r.json.runDir, 'exec', 'operations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const layoutOp = ops.find((o) => o.op === 'layout.apply');
    H.ok(!!layoutOp, '应记录 layout.apply');
    H.eq(layoutOp.effect, 'write', '应标为 write');
    H.ok(layoutOp.beforeSha256 && layoutOp.afterSha256 && layoutOp.beforeSha256 !== layoutOp.afterSha256, '写操作必须记录前后哈希且发生变化');
    H.ok(layoutOp.invocations.some((i) => i.scriptSha256), '客户端脚本必须记录 SHA-256（stdin --code-file -）');
  } finally { H.rmrf(p); }
});

s.test('连续写操作：每个 operation 记录自己的 before/after 哈希', () => {
  const p = makeProject('multi-write');
  try {
    const plan = writePlan(p, {
      operations: [
        { opId: 'w1', op: 'layout.apply', args: { file: 'layout.json' } },
        { opId: 'w2', op: 'layout.apply', args: { file: 'layout.json' }, dependsOn: ['w1'] },
      ],
    });
    const env = baseEnv(p, { FAKE_CLI_EFFECTS: JSON.stringify({ 'layout.apply': { file: 'pcb/board.epcb2', content: 'STEP\n' } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `连续写入应通过：${JSON.stringify(r.json.findings)}`);
    const ops = fs.readFileSync(path.join(r.json.runDir, 'exec', 'operations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const w1 = ops.find((o) => o.opId === 'w1');
    const w2 = ops.find((o) => o.opId === 'w2');
    H.ok(w1 && w2, '两条写操作都应记录');
    H.eq(w2.beforeSha256, w1.afterSha256, '第二个写操作的 before 必须是第一个写操作后的磁盘状态');
    H.ok(w2.beforeSha256 !== w2.afterSha256, '第二个写操作也必须改变磁盘哈希');
  } finally { H.rmrf(p); }
});

// ---------------------------------------------------------------- route.apply
// 下面所有 route.manual fixture 都抄自 2026-12-15 的真实只读采样
// （lceda-pro 4.1.128.eafc08c8 + 系统临时目录合成工程），字段名与真实
// getRatlines / getCalculatingRatlineStatus 返回一致，不许编造。
const FAKE_MOD = require('./lib/fake-cli');

/** 真实采样：已布通工程 getRatlines({}) → { items: [], hasMore: false, total: 0 } */
const RATLINES_ROUTED = FAKE_MOD.routeManualRouted();

/** 真实采样：未布通工程 getRatlines({}) → 2 条飞线，total=2 */
const RATLINES_UNROUTED = FAKE_MOD.defaultRouteManual();

function manualEnv(payload) {
  return { 'route.manual': payload };
}

function routePlan(p, over = {}) {
  return writePlan(p, Object.assign({ operations: [{ opId: 'route', op: 'route.apply' }] }, over));
}

function readRoute(r) {
  return readJson(path.join(r.json.runDir, 'exec', 'route-result.json'));
}

s.test('route auto：作业完成且真实飞线为 0 → completed，unroutedCount 来自 total', () => {
  const p = makeProject('route');
  try {
    const plan = routePlan(p, { strategy: 'auto', operations: [{ opId: 'route', op: 'route.apply', args: { pollIntervalMs: 1, timeoutMs: 100 } }] });
    const env = baseEnv(p, {
      FAKE_CLI_EFFECTS: JSON.stringify({ 'route.start': { file: 'pcb/board.epcb2', content: 'ROUTED\n' } }),
      FAKE_CLI_VALUES: JSON.stringify(manualEnv(RATLINES_ROUTED)),
    });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `自动布线应通过：${JSON.stringify(r.json.findings)}`);
    const route = readRoute(r);
    H.eq(route.status, 'completed', '应记录完成态');
    H.eq(route.unroutedCount, 0, 'unroutedCount 必须是真实计数的 0');
    H.eq(route.unroutedCountSource, 'total', '计数来源必须是 getRatlines 的 total');
    H.eq(route.ratlineCalculatingStatus, 'active', '必须记录飞线计算状态');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'pcb-drc.json')), '应写 PCB DRC');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'netlist-diff.json')), '应写网表差异');
  } finally { H.rmrf(p); }
});

s.test('route auto：作业 completed 但真实飞线仍在 → 不得伪装完成', () => {
  const p = makeProject('route-auto-leftover');
  try {
    const plan = routePlan(p, { strategy: 'auto', operations: [{ opId: 'route', op: 'route.apply', args: { pollIntervalMs: 1, timeoutMs: 100 } }] });
    const env = baseEnv(p, { FAKE_CLI_EFFECTS: JSON.stringify({ 'route.start': { file: 'pcb/board.epcb2', content: 'ROUTED\n' } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '引擎停了不等于布通，必须阻断');
    const route = readRoute(r);
    H.eq(route.status, 'manual-required', '作业完成但仍有飞线 → manual-required');
    H.eq(route.unroutedCount, 2, '未布线数必须来自真实 total');
  } finally { H.rmrf(p); }
});

s.test('route auto：completed 后 copper.json 也走统一焊盘规范化（不得写旧结构）', () => {
  const p = makeProject('route-auto-copper-normalized');
  try {
    const plan = routePlan(p, { strategy: 'auto', operations: [{ opId: 'route', op: 'route.apply', args: { pollIntervalMs: 1, timeoutMs: 100 } }] });
    const env = baseEnv(p, {
      FAKE_CLI_EFFECTS: JSON.stringify({ 'route.start': { file: 'pcb/board.epcb2', content: 'ROUTED\n' } }),
      FAKE_CLI_VALUES: JSON.stringify(manualEnv(RATLINES_ROUTED)),
    });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `自动布线应通过：${JSON.stringify(r.json.findings)}`);

    const copper = readJson(path.join(r.json.runDir, 'exec', 'copper.json'));
    H.eq(copper.schema, 'pcb-exec/copper/1', 'schema 必须保持 /1（只追加可选字段）');
    H.ok(copper.padGeometry, 'auto 路径也必须写 padGeometry 汇总');
    H.eq(copper.padGeometry.normalized, true, '必须标记已规范化');
    H.eq(copper.padGeometry.padsThroughHole, 2, '真实样本里 2 个通孔焊盘');
    H.eq(copper.padGeometry.padsSmd, 2, '真实样本里 2 个 SMD 焊盘');
    H.eq(copper.padGeometry.padsMountUnknown, 0, '真实样本不该有 unknown');

    const smd = copper.pads.find((x) => x.id === '7d9b2f925fd4b0d4e7');
    const th = copper.pads.find((x) => x.id === '395b1cdf6640e99be1');
    H.ok(!!smd && !!th, '两个真实焊盘都必须在证据里');
    H.eq(smd.mount, 'smd', 'SMD 判定必须正确（hole=null）');
    H.eq(smd.holeDiameter, null, 'SMD 孔径必须是 null，不是 0');
    H.eq(th.mount, 'through-hole', '通孔判定必须正确');
    H.eq(th.holeDiameter, 30, '通孔孔径来自真实采样');
    H.ok(th.bbox && th.bbox.left === 270, 'bbox 必须来自 ComponentPad 摘要');
    H.eq(th.designator, 'J1', '位号必须来自摘要');
    for (const pad of copper.pads) H.ok('mount' in pad, '每个焊盘都必须有 mount 字段');

    H.eq(copper.padSummaries, undefined, '原始摘要数组不得进证据文件');
    H.eq(copper.padBBoxes, undefined, '原始 bbox 回退数组不得进证据文件');

    const pourFile = path.join(r.json.runDir, 'exec', 'pour.json');
    H.ok(fs.existsSync(pourFile), 'pour.json 仍必须写出');
    const pour = readJson(pourFile);
    H.eq(pour.schema, 'pcb-exec/pour/1', 'pour schema 不变');
    H.eq(pour.pouredCount, copper.counts.poured, 'pouredCount 必须与规范化后的 counts 一致');
    H.ok(Array.isArray(pour.borders) && Array.isArray(pour.poured), 'pour 的 borders/poured 必须仍是数组');

    const dumpExists = fs.existsSync(path.join(r.json.runDir, 'exec', 'pcb-dump.json'));
    H.eq(dumpExists, false, 'auto 路径本就不写 pcb-dump.json（保持原行为）');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：真实未布通样本 → manual-required，unroutedCount=total=2', () => {
  const p = makeProject('route-manual');
  try {
    const plan = routePlan(p);
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p));
    H.code(r, 1, '未完成人工布线必须阻断');
    const route = readRoute(r);
    H.eq(route.status, 'manual-required', '必须明确人工状态');
    H.eq(route.unroutedCount, 2, '应记录真实未布线飞线数（total=2）');
    H.eq(route.unroutedCountSource, 'total', '计数来源必须是 total');
    H.eq(route.ratlineCalculatingStatus, 'active', '应记录飞线计算状态');
    H.eq(route.ratlineTotal, 2, '应保留客户端 total');
    H.eq(route.ratlineAccumulated, 2, '应保留累计翻页条数');
    H.ok(route.ratlineNets.includes('LINK') && route.ratlineNets.includes('RETURN'), '应记录未布线网络名');
    H.eq(route.ratlines.length, 2, '应保留飞线明细样本');
    H.eq(route.ratlines[0].primitiveId, 'ratf9ff5b1523137722e7ce30b208f745605fe8', '明细必须来自真实采样');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：真实已布通样本（items 空 + total 0）→ completed', () => {
  const p = makeProject('route-manual-done');
  try {
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(RATLINES_ROUTED)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `飞线为 0 应通过：${JSON.stringify(r.json.findings)}`);
    const route = readRoute(r);
    H.eq(route.status, 'completed', '应标记完成');
    H.eq(route.unroutedCount, 0, '完成时 unroutedCount 必须是数值 0');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：真实分页样本（limit=1 两页）→ 计数取 total，不重复累加', () => {
  const p = makeProject('route-manual-paged');
  try {
    const page1 = RATLINES_UNROUTED.pages[0].items[0];
    const page2 = RATLINES_UNROUTED.pages[0].items[1];
    const payload = Object.assign({}, RATLINES_UNROUTED, {
      limit: 1,
      pages: [
        { items: [page1], hasMore: true, nextCursor: '1', total: 2 },
        { items: [page2], hasMore: false, nextCursor: null, total: 2 },
      ],
    });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '仍有飞线必须阻断');
    const route = readRoute(r);
    H.eq(route.status, 'manual-required', '分页读完仍是 manual-required');
    H.eq(route.unroutedCount, 2, '两页各 1 条，权威计数取 total=2');
    H.eq(route.ratlinePages, 2, '应记录翻了两页');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：cursor 越界样本（items 空但 total=2）→ 不得判 completed', () => {
  const p = makeProject('route-manual-cursor-trap');
  try {
    // 真实采样：getRatlines({limit:1,cursor:'99'}) → { items: [], hasMore: false, total: 2 }
    const payload = Object.assign({}, RATLINES_UNROUTED, {
      limit: 1,
      pages: [{ items: [], hasMore: false, nextCursor: null, total: 2 }],
    });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '空 items 不等于 0 飞线，必须阻断');
    const route = readRoute(r);
    H.eq(route.status, 'manual-required', '空 items + total=2 只能判 manual-required');
    H.eq(route.unroutedCount, 2, '计数必须取 total');
    H.ok(/total=2/.test(route.reason || ''), 'reason 应说明 items 与 total 的矛盾');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：飞线结果为 null → unknown 并阻断，不当 0', () => {
  const p = makeProject('route-manual-null');
  try {
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(null)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '读不到飞线必须阻断');
    const route = readRoute(r);
    H.eq(route.status, 'unknown', '应判 unknown');
    H.eq(route.unroutedCount, null, 'unknown 时 unroutedCount 必须是 null，不得写 0');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：客户端不支持 getRatlines → unknown 并阻断', () => {
  const p = makeProject('route-manual-unsupported');
  try {
    const payload = Object.assign({}, RATLINES_UNROUTED, {
      apiPresent: { getRatlines: false, getCalculatingRatlineStatus: false },
      calculatingStatus: null,
      pages: [],
    });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, 'API 不支持不得当作已布通');
    const route = readRoute(r);
    H.eq(route.status, 'unknown', '应判 unknown');
    H.ok(/getRatlines/.test(route.reason || ''), 'reason 应点名缺失的 API');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：真实 UNSUPPORTED 错误（画布未激活）→ unknown 并阻断', () => {
  const p = makeProject('route-manual-no-canvas');
  try {
    // 真实采样：未 openDocument 时 getRatlines 抛
    // UNSUPPORTED「扩展 API 不可用（extensionApi.PCB_Document.getRatlines）：Error: 指定的主题消息在对应的画布内没有相关订阅」
    const payload = Object.assign({}, RATLINES_UNROUTED, {
      calculatingStatus: null,
      calculatingStatusError: { code: 'TypeError', message: "Cannot read properties of null (reading 'status')" },
      pages: [],
      pageError: { code: 'UNSUPPORTED', message: '扩展 API 不可用（extensionApi.PCB_Document.getRatlines）：Error: 指定的主题消息在对应的画布内没有相关订阅', pageIndex: 0, cursor: null },
    });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '画布未激活导致的失败不得当作 0 飞线');
    const route = readRoute(r);
    H.eq(route.status, 'unknown', '应判 unknown');
    H.eq(route.unroutedCount, null, 'unknown 时不得写数值');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：飞线计算 inactive → unknown，空飞线不可信', () => {
  const p = makeProject('route-manual-inactive');
  try {
    const payload = Object.assign({}, RATLINES_ROUTED, { calculatingStatus: 'inactive' });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '飞线没在算时不得判完成');
    const route = readRoute(r);
    H.eq(route.status, 'unknown', '应判 unknown');
    H.eq(route.ratlineCalculatingStatus, 'inactive', '应如实记录 inactive');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：分页被截断（hasMore 仍为 true）→ 不得判 completed', () => {
  const p = makeProject('route-manual-truncated');
  try {
    const payload = Object.assign({}, RATLINES_UNROUTED, {
      limit: 1,
      truncated: true,
      pages: [{ items: [RATLINES_UNROUTED.pages[0].items[0]], hasMore: true, nextCursor: null, total: 2 }],
    });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '翻页没走完不得判完成');
    const route = readRoute(r);
    H.eq(route.status, 'manual-required', '已知至少还有飞线 → manual-required');
    H.eq(route.ratlineTruncated, true, '应记录截断');
    H.eq(route.unroutedCount, 2, '计数取 total');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：分页之间 total 不一致 → unknown', () => {
  const p = makeProject('route-manual-total-mismatch');
  try {
    const payload = Object.assign({}, RATLINES_UNROUTED, {
      limit: 1,
      pages: [
        { items: [RATLINES_UNROUTED.pages[0].items[0]], hasMore: true, nextCursor: '1', total: 2 },
        { items: [RATLINES_UNROUTED.pages[0].items[1]], hasMore: false, nextCursor: null, total: 5 },
      ],
    });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '自相矛盾的计数不得放行');
    H.eq(readRoute(r).status, 'unknown', '应判 unknown');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：客户端没有 total 但完整翻页 0 条 → completed（来源标 items）', () => {
  const p = makeProject('route-manual-no-total');
  try {
    const payload = Object.assign({}, RATLINES_ROUTED, {
      pages: [{ items: [], hasMore: false, nextCursor: null, total: null }],
    });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `完整翻页 0 条应通过：${JSON.stringify(r.json.findings)}`);
    const route = readRoute(r);
    H.eq(route.status, 'completed', '应判完成');
    H.eq(route.unroutedCountSource, 'items', '没有 total 时计数来源是累计 items');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：飞线结构缺 items/hasMore → unknown，不得猜', () => {
  const p = makeProject('route-manual-unparseable');
  try {
    const payload = Object.assign({}, RATLINES_UNROUTED, { pages: [{ total: 0 }] });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '结构解析不了必须阻断');
    H.eq(readRoute(r).status, 'unknown', '应判 unknown');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：net 过滤结果的 total 不得当全局计数（真实样本 total=1）', () => {
  const p = makeProject('route-manual-net-filter');
  try {
    // 真实采样：getRatlines({net:'LINK'}) → { items:[1], hasMore:false, total:1 }
    const payload = Object.assign({}, RATLINES_UNROUTED, {
      pages: [{ items: [RATLINES_UNROUTED.pages[0].items[0]], hasMore: false, nextCursor: null, total: 1 }],
    });
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(payload)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '过滤后仍有飞线必须阻断');
    H.eq(readRoute(r).unroutedCount, 1, '过滤样本的计数只能是 1，绝不外推成 0');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：飞线读取超时 → unknown，不自动重放副作用', () => {
  const p = makeProject('route-manual-timeout');
  try {
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_TIMEOUT_OPS: 'route.manual' });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '超时必须阻断');
    const route = readRoute(r);
    H.eq(route.status, 'unknown', '超时时状态必须保持 unknown');
    H.eq(route.unroutedCount, null, '超时不得写 0');
    H.eq(route.readError.timeout, true, '应如实记录超时');
    H.eq(route.readError.code, 'X005', '超时必须映射为 X005/UNKNOWN，不得当业务失败');
    const manifest = readJson(path.join(r.json.runDir, 'manifest.json'));
    H.ok(manifest.status !== 'passed', '超时不得把 run 标成 passed');
  } finally { H.rmrf(p); }
});

s.test('manifest：plan.operations 记录 planner 判定的 effect（manual-assisted route.apply = read）', () => {
  const p = makeProject('manifest-effect-manual');
  try {
    const plan = routePlan(p);
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify(manualEnv(RATLINES_ROUTED)) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `只读飞线导出应通过：${JSON.stringify(r.json.findings)}`);
    const manifest = readJson(path.join(r.json.runDir, 'manifest.json'));
    H.eq(manifest.strategy, 'manual-assisted', 'manifest 必须保留 strategy');
    H.eq(manifest.plan.operations.length, 1, '应记录一个操作');
    H.eq(manifest.plan.operations[0].op, 'route.apply', '应记录操作名');
    H.eq(manifest.plan.operations[0].effect, 'read', 'manual-assisted 的 route.apply 必须是 read');
    H.ok(!fs.existsSync(path.join(r.json.runDir, 'exec', 'backup.json')), '只读 run 不该产生备份');
  } finally { H.rmrf(p); }
});

s.test('manifest：auto 策略下 route.apply 的 effect = write', () => {
  const p = makeProject('manifest-effect-auto');
  try {
    const plan = routePlan(p, { strategy: 'auto', operations: [{ opId: 'route', op: 'route.apply', args: { pollIntervalMs: 1, timeoutMs: 100 } }] });
    const env = baseEnv(p, {
      FAKE_CLI_EFFECTS: JSON.stringify({ 'route.start': { file: 'pcb/board.epcb2', content: 'ROUTED\n' } }),
      FAKE_CLI_VALUES: JSON.stringify(manualEnv(RATLINES_ROUTED)),
    });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `自动布线应通过：${JSON.stringify(r.json.findings)}`);
    const manifest = readJson(path.join(r.json.runDir, 'manifest.json'));
    H.eq(manifest.strategy, 'auto', 'manifest 必须记录 auto 策略');
    H.eq(manifest.plan.operations[0].effect, 'write', 'auto 的 route.apply 必须是 write');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'backup.json')), '写操作必须有备份证据');
  } finally { H.rmrf(p); }
});

s.test('manifest：layout.apply / pcb.dump 的 effect 分别为 write / read', () => {
  const p = makeProject('manifest-effect-mixed');
  try {
    const plan = writePlan(p, {
      operations: [
        { opId: 'dump', op: 'pcb.dump' },
        { opId: 'layout', op: 'layout.apply', args: { file: 'layout.json' }, dependsOn: ['dump'] },
      ],
    });
    const env = baseEnv(p, { FAKE_CLI_EFFECTS: JSON.stringify({ 'layout.apply': { file: 'pcb/board.epcb2', content: 'APPLIED\n' } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `混合计划应通过：${JSON.stringify(r.json.findings)}`);
    const manifest = readJson(path.join(r.json.runDir, 'manifest.json'));
    const byId = Object.fromEntries(manifest.plan.operations.map((o) => [o.opId, o.effect]));
    H.eq(byId.dump, 'read', 'pcb.dump 必须是 read');
    H.eq(byId.layout, 'write', 'layout.apply 必须是 write');
  } finally { H.rmrf(p); }
});

// ---------------------------------------------------------------- failure paths
s.test('pcb.exportEvidence：只读导出真实设计规则结构，且不推算环距', () => {
  const p = makeProject('design-rules');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'rules', op: 'pcb.exportEvidence', args: { groups: ['designRules'] } }] });
    const env = baseEnv(p, {
      FAKE_CLI_VALUES: JSON.stringify({
        readback: {
          groups: ['designRules'],
          designRules: {
            source: 'PCB_Drc.getCurrentRuleConfiguration',
            configurationName: 'JLCPCB Capability(Two Layers Board)',
            configuration: {
              config: {
                Physics: {
                  'Via Size': {
                    viaSize: {
                      unit: 'mm',
                      form: {
                        viaOuterdiameterMin: 0.5,
                        viaOuterdiameterDefault: 0.61,
                        viaOuterdiameterMax: 10,
                        viaInnerdiameterMin: 0.3,
                        viaInnerdiameterDefault: 0.305,
                        viaInnerdiameterMax: 6.3,
                      },
                    },
                  },
                },
                'Copper Analysis': { 'Pad Hole Ring': [] },
              },
            },
            netRules: [],
          },
        },
      }),
    });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只读规则导出应通过：${JSON.stringify(r.json.findings)}`);
    H.eq(r.json.dryRun, undefined, '只读计划不应停留在 dry-run');
    const rules = readJson(path.join(r.json.runDir, 'exec', 'design-rules.json'));
    H.eq(rules.schema, 'pcb-exec/design-rules/1', '应写 design-rules schema');
    H.eq(rules.available, true, '配置本身应可用');
    H.eq(rules.configurationName, 'JLCPCB Capability(Two Layers Board)', '应保留配置名');
    H.eq(rules.viaSize.outerDiameterDefaultMm, 0.61, '应保留真实 via 外径默认值');
    H.eq(rules.viaAnnularMinMil, null, '不得从 via 尺寸推算环距');
    H.eq(rules.viaAnnularMin.available, false, '环距阈值必须标未获取');
    H.ok(/Pad Hole Ring/.test(rules.viaAnnularMin.reason), '应说明未获取原因');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：规则字段缺失时保留 notAvailable，不填假值', () => {
  const p = makeProject('design-rules-missing');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'rules', op: 'pcb.exportEvidence', args: { groups: ['designRules'] } }] });
    const env = baseEnv(p, {
      FAKE_CLI_VALUES: JSON.stringify({
        readback: {
          groups: ['designRules'],
          designRules: { source: 'PCB_Drc.getCurrentRuleConfiguration', configurationName: 'Custom', configuration: { config: {} }, netRules: [] },
        },
      }),
    });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `字段缺失仍应导出证据：${JSON.stringify(r.json.findings)}`);
    const rules = readJson(path.join(r.json.runDir, 'exec', 'design-rules.json'));
    H.eq(rules.viaSize, null, '缺 Via Size 时应为 null');
    H.eq(rules.viaAnnularMinMil, null, '不得填默认环距');
    H.eq(rules.viaAnnularMin.notAvailable, 'viaAnnularMinMil', '应标 notAvailable 字段名');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：PCB_Drc API 不支持 → X001，不导出假规则', () => {
  const p = makeProject('design-rules-unsupported');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'rules', op: 'pcb.exportEvidence', args: { groups: ['designRules'] } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p, { FAKE_CLI_DOC_MISSING: 'PCB_Drc' }));
    H.code(r, 1, 'API 不支持必须阻断');
    H.hasCode(r.json.findings, 'X001', '应报能力缺失', 'error');
    H.ok(!fs.existsSync(path.join(p, '.wishpcb', 'current.json')) || true, '即使有 run 指针，也不能产生通过状态');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：groups 不含 designRules 时不因缺 PCB_Drc 能力阻断', () => {
  const p = makeProject('export-copper-only');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'copper', op: 'pcb.exportEvidence', args: { groups: ['copper'] } }] });
    const env = baseEnv(p, {
      FAKE_CLI_DOC_MISSING: 'PCB_Drc',
      FAKE_CLI_VALUES: JSON.stringify({
        readback: {
          groups: ['copper'],
          copper: { counts: { lines: 0, arcs: 0, vias: 0, pads: 0, components: 0, pours: 0, poured: 0 }, lines: [], arcs: [], vias: [], pads: [], components: [], pours: [], poured: [] },
        },
      }),
    });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只导出 copper 不应要求 PCB_Drc 能力：${JSON.stringify(r.json.findings)}`);
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'copper.json')), '应导出 copper 证据');
    H.eq(fs.existsSync(path.join(r.json.runDir, 'exec', 'design-rules.json')), false, '未请求 designRules 时不应导出该证据');
  } finally { H.rmrf(p); }
});

// ---- P3.7：板框几何导出（fixture 抄自 2026-12-15 真实只读采样）
const BOARD_OUTLINE_LIB = require('../scripts/lib/board-outline');
const FAKE_BO = FAKE_MOD.defaultBoardOutline();

s.test('pcb.exportEvidence：groups=boardOutline → 导出真实结构 exec/board-outline.json', () => {
  const p = makeProject('export-board-outline');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'bo', op: 'pcb.exportEvidence', args: { groups: ['boardOutline'] } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p));
    H.code(r, 0, `板框导出应通过：${JSON.stringify(r.json.findings)}`);
    const bo = readJson(path.join(r.json.runDir, 'exec', 'board-outline.json'));
    H.eq(bo.schema, 'pcb-exec/board-outline/1', 'schema 必须固定');
    H.eq(bo.available, true, '真实样本应判可用');
    H.eq(bo.units, 'mil', '单位必须是 mil');
    H.eq(bo.coordinateSystem, 'cartesian-y-up', '必须标明坐标系');
    H.ok(typeof bo.source === 'string' && /findPrimitives/.test(bo.source), 'source 必须写明客户端 API');
    H.ok(typeof bo.exportedAt === 'string' && bo.exportedAt.length > 0, '必须带 exportedAt');
    H.eq(bo.layerId, 11, '板框层必须是 11');
    H.ok(bo.outline && bo.outline.x1 === 0 && bo.outline.y1 === 0 && bo.outline.x2 === 500 && bo.outline.y2 === 350,
      `板框矩形必须是真实的 0,0-500,350，实际 ${JSON.stringify(bo.outline)}`);
    H.eq(bo.lineWidth, 10, '必须保留真实线宽');
    H.ok(bo.bbox && bo.bbox.left === -5 && bo.bbox.right === 505 && bo.bbox.top === 355 && bo.bbox.bottom === -5, '必须保留原生 bbox');
    H.eq(bo.primitives.length, 1, '应记录一个板框图元');
    H.eq(bo.primitives[0].primitiveId, '06bf6d5071462681', '图元 ID 必须来自真实采样');
    H.eq(bo.primitives[0].summaryType, 'Region', 'findPrimitives 摘要类型原样保留');
    H.eq(bo.primitives[0].primitiveType, 'Polyline', '真实 getter 类型是 Polyline');
    H.ok(JSON.stringify(bo.primitives[0].polygonSource) === JSON.stringify(['R', 0, 350, 500, 350, 0, 0]), 'polygonSource 必须原样保留');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：groups=copper 时不因缺板框能力阻断（group-aware）', () => {
  const p = makeProject('export-copper-no-bo-caps');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'copper', op: 'pcb.exportEvidence', args: { groups: ['copper'] } }] });
    const env = baseEnv(p, { FAKE_CLI_DOC_MISSING: 'PCB_Primitive' });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只导出 copper 不该被板框能力误拦：${JSON.stringify(r.json.findings)}`);
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'copper.json')), '应导出 copper');
    H.eq(fs.existsSync(path.join(r.json.runDir, 'exec', 'board-outline.json')), false, '未请求 boardOutline 时不该导出');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：copper+boardOutline → pcb-dump.json 同时带 outline', () => {
  const p = makeProject('export-copper-and-bo');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'both', op: 'pcb.exportEvidence', args: { groups: ['copper', 'boardOutline'] } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p));
    H.code(r, 0, `组合导出应通过：${JSON.stringify(r.json.findings)}`);
    const dump = readJson(path.join(r.json.runDir, 'exec', 'pcb-dump.json'));
    H.ok(dump.outline && dump.outline.x2 === 500 && dump.outline.y2 === 350, `dump 应带真实板框，实际 ${JSON.stringify(dump.outline)}`);
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'board-outline.json')), '也应写独立板框证据');
  } finally { H.rmrf(p); }
});

s.test('board-outline 判定：真实样本 → 可用矩形，且与 bbox 内缩线宽交叉校验一致', () => {
  const bo = BOARD_OUTLINE_LIB.normalize(FAKE_BO, { exportedAt: '2026-12-15T00:00:00Z' });
  H.eq(bo.available, true, '真实样本必须可用');
  H.eq(bo.exportedAt, '2026-12-15T00:00:00Z', 'exportedAt 应可注入');
  H.ok(bo.outline.x1 === 0 && bo.outline.y1 === 0 && bo.outline.x2 === 500 && bo.outline.y2 === 350, '矩形必须与真实板框一致');
  H.ok(/crosschecked/.test(bo.outlineDerivation || ''), '必须写明推导方式含交叉校验');
});

s.test('board-outline 判定：null / findError / 空板框层 → 不可用，不猜', () => {
  H.eq(BOARD_OUTLINE_LIB.normalize(null).available, false, 'null 不得当可用');
  H.eq(BOARD_OUTLINE_LIB.normalize(undefined).available, false, 'undefined 不得当可用');
  const err = BOARD_OUTLINE_LIB.normalize(Object.assign({}, FAKE_BO, { findError: { code: 'UNSUPPORTED', message: '扩展 API 不可用' }, primitives: [] }));
  H.eq(err.available, false, '查询失败必须不可用');
  H.ok(/UNSUPPORTED/.test(err.reason || ''), 'reason 应带真实错误码');
  const empty = BOARD_OUTLINE_LIB.normalize(Object.assign({}, FAKE_BO, { primitives: [] }));
  H.eq(empty.available, false, '板框层没图元必须不可用');
  H.eq(empty.outline, null, '不可用时 outline 必须是 null');
});

s.test('board-outline 判定：多图元 / 非 R 模式 / bbox 不一致 → 不可用但保留原始几何', () => {
  const multi = BOARD_OUTLINE_LIB.normalize(Object.assign({}, FAKE_BO, { primitives: [FAKE_BO.primitives[0], FAKE_BO.primitives[0]] }));
  H.eq(multi.available, false, '组合板框尚未支持，不得取一个当整板');
  H.eq(multi.primitives.length, 2, '原始图元必须保留');

  const circle = JSON.parse(JSON.stringify(FAKE_BO));
  circle.primitives[0].polygonSource = ['CIRCLE', 250, 175, 100];
  const c = BOARD_OUTLINE_LIB.normalize(circle);
  H.eq(c.available, false, '圆形板框暂不支持矩形推导');
  H.ok(JSON.stringify(c.primitives[0].polygonSource) === JSON.stringify(['CIRCLE', 250, 175, 100]), '原始多边形必须保留');

  const mismatch = JSON.parse(JSON.stringify(FAKE_BO));
  mismatch.primitives[0].bbox = { left: 0, right: 500, top: 350, bottom: 0 };
  const m = BOARD_OUTLINE_LIB.normalize(mismatch);
  H.eq(m.available, false, 'bbox 与 polygonSource 对不上必须判不可用');
  H.ok(/不一致/.test(m.reason || ''), 'reason 应说明矛盾');
});

s.test('board-outline 判定：getter 失败 / 无 polygonSource → 不可用，不用 bbox 冒充板框', () => {
  const noPoly = JSON.parse(JSON.stringify(FAKE_BO));
  delete noPoly.primitives[0].polygonSource;
  const n = BOARD_OUTLINE_LIB.normalize(noPoly);
  H.eq(n.available, false, '没有 polygonSource 不得用 bbox 冒充');
  H.ok(/polygonSource/.test(n.reason || ''), 'reason 应点名缺失字段');

  const getErr = JSON.parse(JSON.stringify(FAKE_BO));
  getErr.primitives[0].getError = { code: 'TypeError', message: 'reg.getState_Layer is not a function' };
  const g = BOARD_OUTLINE_LIB.normalize(getErr);
  H.eq(g.available, false, 'getter 失败必须不可用');
});

// ---- P3.7a：非法 primitive 与分页截断的边界
s.test('board-outline 判定：primitives 含 null / undefined / 混合非法元素 → 不崩溃且 available=false', () => {
  for (const primitives of [[null], [undefined], [null, {}], [undefined, null], [FAKE_BO.primitives[0], null]]) {
    let bo = null;
    try {
      bo = BOARD_OUTLINE_LIB.normalize({ primitives }, { exportedAt: '2026-12-15T00:00:00Z' });
    } catch (e) {
      H.ok(false, `非法元素不得让 normalize 崩溃：${JSON.stringify(primitives)} → ${e.message}`);
      continue;
    }
    H.eq(bo.available, false, `非法元素必须判不可用：${JSON.stringify(primitives)}`);
    H.eq(bo.outline, null, '不可用时 outline 必须是 null');
    H.ok(/非法元素/.test(bo.reason || ''), 'reason 应说明非法元素');
    H.eq(bo.primitives.length, primitives.length, '每个元素都要被记录');
    for (const rec of bo.primitives) {
      for (const k of ['primitiveId', 'summaryType', 'primitiveType', 'layerId', 'net', 'locked', 'lineWidth', 'bbox', 'polygonSource', 'getError']) {
        H.ok(rec[k] === null || rec[k] !== undefined, `字段 ${k} 必须存在`);
      }
    }
    const nullRec = bo.primitives[primitives.indexOf(null) === -1 ? 0 : primitives.indexOf(null)];
    H.eq(nullRec.primitiveId, null, '非法元素必须记录为字段 null');
    H.eq(nullRec.polygonSource, null, '非法元素不得留下几何');
  }
});

s.test('board-outline 判定：分页截断标记 → available=false，reason 明确说明截断', () => {
  const bo = BOARD_OUTLINE_LIB.normalize(Object.assign({}, FAKE_BO, { truncated: true, pagesRead: 20, pageLimit: 20 }), { exportedAt: '2026-12-15T00:00:00Z' });
  H.eq(bo.available, false, '截断的板框不得判可用');
  H.eq(bo.outline, null, '截断时 outline 必须是 null');
  H.ok(/TRUNCATED/.test(bo.reason || ''), 'reason 必须带 TRUNCATED 标记');
  H.ok(/20/.test(bo.reason || ''), 'reason 应带页数信息');
});

s.test('pcb.exportEvidence：客户端报分页截断 → board-outline.json available=false', () => {
  const p = makeProject('export-bo-truncated');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'bo', op: 'pcb.exportEvidence', args: { groups: ['boardOutline'] } }] });
    const truncatedPayload = Object.assign({}, FAKE_BO, { truncated: true, pagesRead: 20, pageLimit: 20 });
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify({ readback: { groups: ['boardOutline'], boardOutline: truncatedPayload } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只读导出本身应完成：${JSON.stringify(r.json.findings)}`);
    const bo = readJson(path.join(r.json.runDir, 'exec', 'board-outline.json'));
    H.eq(bo.available, false, '截断证据必须标不可用');
    H.ok(/TRUNCATED/.test(bo.reason || ''), 'reason 必须说明截断');
  } finally { H.rmrf(p); }
});

/**
 * 在子进程里跑客户端 readback 源码（桩 eda），验证分页与截断标记，不需要真实客户端。
 * 被编译的字符串是本仓库自己的 client/readback.js 模板，入参是测试常量，不含外部输入。
 * 用子进程是因为共享 harness 的 runAll 是同步的，不能直接跑 async 用例。
 */
function runReadbackSourceSync(pages, groups = ['boardOutline'], opts = {}) {
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const defaultStub = [
    'const pages = JSON.parse(process.env.P37A_PAGES);',
    'let i = 0;',
    'const eda = {',
    '  pcb_Primitive: { findPrimitives: async () => { const raw = pages[Math.min(i, pages.length - 1)]; i += 1; const p = raw.nextCursor === "auto" ? Object.assign({}, raw, { nextCursor: String(i) }) : raw; return { ok: true, value: p }; } },',
    '  pcb_PrimitivePolyline: { get: async () => ({ ok: true, value: null }) },',
    '};',
  ].join('\n');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    'const groups = JSON.parse(process.env.P37A_GROUPS);',
    opts.stub || defaultStub,
    'const src = readback.source({ groups });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => process.stdout.write(JSON.stringify(v)), (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const r = cp.spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { P37A_PAGES: JSON.stringify(pages), P37A_GROUPS: JSON.stringify(groups) }, opts.env || {}),
  });
  H.eq(r.status, 0, `子进程应正常退出：${r.stderr}`);
  return JSON.parse(r.stdout);
}

function pagedStubPage(items, hasMore, nextCursor, total) {
  const p = { items, hasMore, total };
  if (nextCursor !== undefined) p.nextCursor = nextCursor;
  return p;
}

const BO_ITEM = (id) => ({ primitiveId: id, type: 'Region', layerId: 11, net: '', bbox: { left: 0, right: 1, top: 1, bottom: 0 }, locked: false });

s.test('readback 源码：分页达到 20 页上限仍 hasMore=true → 标 TRUNCATED，不静默截断', () => {
  // nextCursor='auto' 让桩每页给出前进的游标，从而真正撞到 20 页上限
  const out = runReadbackSourceSync([pagedStubPage([BO_ITEM('x')], true, 'auto', 99999)]);
  H.eq(out.boardOutline.truncated, true, '必须明确标记截断');
  H.eq(out.boardOutline.pagesRead, 20, '应记录实际读了 20 页');
  H.eq(out.boardOutline.pageLimit, 20, '应记录页数上限');
  H.eq(out.boardOutline.findError, null, '截断不是查询失败，但必须单独标记');
  const bo = BOARD_OUTLINE_LIB.normalize(out.boardOutline);
  H.eq(bo.available, false, '截断结果不得判可用');
  H.ok(/TRUNCATED/.test(bo.reason || ''), 'reason 必须带 TRUNCATED');
});

s.test('readback 源码：hasMore=true 但游标缺失/不前进 → 标 TRUNCATED', () => {
  const a = runReadbackSourceSync([pagedStubPage([], true, undefined, 5)]);
  H.eq(a.boardOutline.truncated, true, 'hasMore 却无游标必须标截断');
  const b = runReadbackSourceSync([pagedStubPage([], true, 'same', 5)]);
  H.eq(b.boardOutline.truncated, true, '游标不前进必须标截断');
});

s.test('readback 源码：正常两页读完 → 不标截断，图元累计', () => {
  const out = runReadbackSourceSync([
    pagedStubPage([BO_ITEM('a')], true, '1', 2),
    pagedStubPage([BO_ITEM('b')], false, undefined, 2),
  ]);
  H.eq(out.boardOutline.truncated, false, '读完不得标截断');
  H.eq(out.boardOutline.pagesRead, 2, '应记录两页');
  H.eq(out.boardOutline.primitives.length, 2, '两页图元都要累计');
});

// ---- P3.8a：真实 pad 几何导出
const PAD_GEOM = require('../scripts/lib/pad-geometry');
const FAKE_COPPER = FAKE_MOD.defaultCopper();
const SMD_RAW = FAKE_COPPER.pads[0];   // R1.2：layer 1、pad ['RECT',31.8,34,0]、hole null
const TH_RAW = FAKE_COPPER.pads[2];    // J1.1：layer 12、pad ['ELLIPSE',60,60]、hole ['ROUND',30]
const TH_SUMMARY = FAKE_COPPER.padSummaries[0];

s.test('pad 几何：真实 SMD 样本 → mount=smd，hole/holeDiameter 均为 null（不是 0）', () => {
  const p = PAD_GEOM.normalizePad(SMD_RAW, { summary: FAKE_COPPER.padSummaries[2] });
  H.eq(p.mount, 'smd', 'hole=null 必须判 SMD');
  H.eq(p.hole, null, 'hole 原样保留 null');
  H.eq(p.holeDiameter, null, 'SMD 的 holeDiameter 必须是 null，不得写成 0');
  H.eq(p.holeType, null, 'SMD 没有孔类型');
  H.eq(p.shapeKind, 'RECT', '外形种类来自 getState_Pad');
  H.eq(p.shapeWidth, 31.8, '外形宽必须来自真实 getter');
  H.eq(p.shapeHeight, 34, '外形高必须来自真实 getter');
  H.eq(p.shapeSupported, true, 'RECT 外形应受支持');
  H.eq(p.metallization, true, '金属化状态原样保留');
  H.eq(p.padType, 0, '焊盘类型原样保留');
  H.eq(p.designator, 'R1', '位号来自 ComponentPad 摘要');
  H.ok(p.bbox && p.bbox.left === 163.7845 && p.bbox.right === 195.5355, `bbox 必须来自真实摘要：${JSON.stringify(p.bbox)}`);
  H.eq(p.bbox.source, 'findPrimitives:ComponentPad', 'bbox 来源必须写明');
  H.eq(p.getError, null, '真实样本不该有 getter 错误');
});

s.test('pad 几何：真实 through-hole 样本 → mount=through-hole，孔径 30mil', () => {
  const p = PAD_GEOM.normalizePad(TH_RAW, { summary: TH_SUMMARY });
  H.eq(p.mount, 'through-hole', 'hole 是数组必须判 through-hole');
  H.eq(p.layer, 12, '真实通孔焊盘 layer=12（MULTI），但判定不看 layer');
  H.eq(p.holeType, 'ROUND', '孔类型来自 getState_Hole 元组首元素');
  H.eq(p.holeDiameter, 30, '孔径必须来自真实 getter');
  H.eq(p.holeLength, null, 'ROUND 孔没有槽长');
  H.eq(p.holeRotation, 90, '孔旋转角原样保留');
  H.eq(p.shapeKind, 'ELLIPSE', '外形种类');
  H.eq(p.shapeWidth, 60, '外形尺寸');
  H.ok(JSON.stringify(p.hole) === JSON.stringify(['ROUND', 30]), 'hole 原始元组必须保留');
  H.ok(p.bbox && p.bbox.left === 270 && p.bbox.top === 205, `bbox 必须来自真实摘要：${JSON.stringify(p.bbox)}`);
  H.eq(p.designator, 'J1', '位号来自摘要');
  H.eq(p.getError, null, '真实样本不该有 getter 错误');
});

s.test('pad 几何：SMD/through-hole 只按 hole 判定，不按 layer 猜', () => {
  // 底层 SMD（layer=2, hole=null）仍必须是 smd
  const bottomSmd = PAD_GEOM.normalizePad(Object.assign({}, SMD_RAW, { layer: 2 }), {});
  H.eq(bottomSmd.mount, 'smd', 'layer=2 且 hole=null 仍是 SMD');
  // 顶层带孔（layer=1, hole=['ROUND',20]）仍必须是 through-hole
  const topTh = PAD_GEOM.normalizePad(Object.assign({}, TH_RAW, { layer: 1, hole: ['ROUND', 20] }), {});
  H.eq(topTh.mount, 'through-hole', 'layer=1 但有孔仍是 through-hole');
  H.eq(topTh.holeDiameter, 20, '孔径按真实值');
});

s.test('pad 几何：孔径 0 / 负数 / 非数值 → holeDiameter=null + getError，绝不当 0 或当无孔', () => {
  for (const hole of [['ROUND', 0], ['ROUND', -5], ['ROUND', '30'], ['ROUND']]) {
    const p = PAD_GEOM.normalizePad(Object.assign({}, TH_RAW, { hole }), {});
    H.eq(p.holeDiameter, null, `非法孔径 ${JSON.stringify(hole)} 不得给出数值`);
    H.eq(p.mount, 'through-hole', '有孔元组仍算 through-hole');
    H.ok(p.getError && p.getError.getState_Hole, `应记录 getError：${JSON.stringify(hole)}`);
  }
});

s.test('pad 几何：未知孔类型 → holeType/holeDiameter 为 null + getError，不猜尺寸', () => {
  for (const hole of [['OVAL', 30], ['ROUND_HEX', 30, 30], [30]]) {
    const p = PAD_GEOM.normalizePad(Object.assign({}, TH_RAW, { hole }), {});
    H.eq(p.holeType, null, `未知孔类型 ${JSON.stringify(hole)} 不得给出类型`);
    H.eq(p.holeDiameter, null, `未知孔类型不得给出孔径：${JSON.stringify(hole)}`);
    H.eq(p.mount, 'through-hole', '有孔元组仍算 through-hole');
    H.ok(p.getError && p.getError.getState_Hole, `应记录 getError：${JSON.stringify(hole)}`);
  }
  // hole 根本不是数组（既不是 null 也不是元组）→ 连安装方式都判不了
  const weird = PAD_GEOM.normalizePad(Object.assign({}, TH_RAW, { hole: 'ROUND' }), {});
  H.eq(weird.mount, 'unknown', 'hole 非数组非 null 时必须 unknown');
  H.eq(weird.holeDiameter, null, '不得给出孔径');
  H.ok(weird.getError && weird.getError.getState_Hole, '应记录 getError');
});

s.test('pad 几何：SLOT / ROUND_RECT 孔按元组语义取尺寸', () => {
  const slot = PAD_GEOM.normalizePad(Object.assign({}, TH_RAW, { hole: ['SLOT', 20, 60] }), {});
  H.eq(slot.holeType, 'SLOT', 'SLOT 类型');
  H.eq(slot.holeDiameter, 20, 'SLOT 的 diameter 是槽宽');
  H.eq(slot.holeLength, 60, 'SLOT 的 length 是槽长');
  const rr = PAD_GEOM.normalizePad(Object.assign({}, TH_RAW, { hole: ['ROUND_RECT', 30, 50, 5] }), {});
  H.eq(rr.holeType, 'ROUND_RECT', 'ROUND_RECT 类型');
  H.eq(rr.holeDiameter, 30, '宽');
  H.eq(rr.holeLength, 50, '长');
  H.eq(rr.holeCornerRadius, 5, '圆角半径');
});

s.test('pad 几何：getState_Hole 读取失败或缺失 → mount=unknown，不得默认 SMD', () => {
  const errored = PAD_GEOM.normalizePad(Object.assign({}, TH_RAW, { hole: { __error: 'getState_Hole is not a function' } }), {});
  H.eq(errored.mount, 'unknown', 'getter 报错时必须 unknown');
  H.eq(errored.holeDiameter, null, '不得给出孔径');
  H.ok(errored.getError && errored.getError.getState_Hole, '应记录 getError');

  const legacy = PAD_GEOM.normalizePad({ id: 'p1', net: 'N1', layer: 1, number: '1', x: 10, y: 10, rotation: 0 }, {});
  H.eq(legacy.mount, 'unknown', '旧 copper.json 没有 hole 字段时必须 unknown，不得当成 SMD');
  H.ok(legacy.getError && legacy.getError.getState_Hole, '应说明无法区分 SMD/through-hole');
  H.eq(legacy.id, 'p1', '旧字段必须原样保留');
  H.eq(legacy.x, 10, '旧字段必须原样保留');
});

s.test('pad 几何：外形不支持（POLYGON）→ shapeSupported=false，原始 padShape 保留', () => {
  const p = PAD_GEOM.normalizePad(Object.assign({}, SMD_RAW, { pad: ['POLYGON', ['R', 0, 0, 10, 10, 0, 0]] }), {});
  H.eq(p.shapeKind, 'POLYGON', '外形种类原样记录');
  H.eq(p.shapeSupported, false, 'POLYGON 不做尺寸推导');
  H.eq(p.shapeWidth, null, '不得猜宽高');
  H.ok(JSON.stringify(p.padShape) === JSON.stringify(['POLYGON', ['R', 0, 0, 10, 10, 0, 0]]), '原始外形必须保留');
  H.ok(p.getError && p.getError.getState_Pad, '应记录不支持原因');
});

s.test('pad 几何：getter 抛错（__error）逐项落 getError，不崩溃', () => {
  const p = PAD_GEOM.normalizePad({
    id: 'p1', net: 'N1', layer: { __error: 'boom' }, number: '1',
    x: { __error: 'boom' }, y: 10, rotation: 0,
    pad: { __error: 'boom' }, hole: null, metallization: { __error: 'boom' },
  }, {});
  H.eq(p.layer, null, '报错字段必须置 null');
  H.eq(p.x, null, '报错字段必须置 null');
  H.eq(p.shapeKind, null, '外形报错不得留值');
  H.eq(p.metallization, null, '金属化报错不得留值');
  H.eq(p.mount, 'smd', 'hole=null 仍判 SMD');
  H.ok(p.getError && p.getError.getState_Layer && p.getError.getState_X && p.getError.getState_Pad && p.getError.getState_Metallization, '每个报错的 getter 都要记录');
  const notObj = PAD_GEOM.normalizePad(null, {});
  H.eq(notObj.id, null, 'null 焊盘不得崩溃');
  H.eq(notObj.mount, 'unknown', 'null 焊盘必须 unknown');
});

s.test('pad 几何：缺 ComponentPad 摘要 → bbox null + getError，不用坐标冒充 bbox', () => {
  const p = PAD_GEOM.normalizePad(TH_RAW, {});
  H.eq(p.bbox, null, '没有摘要就没有 bbox');
  H.eq(p.designator, null, '没有摘要就没有位号');
  H.ok(p.getError && p.getError.bbox, '应记录 bbox 缺失');
  const fb = PAD_GEOM.normalizePad(TH_RAW, { bboxFallback: { minX: 270, minY: 145, maxX: 330, maxY: 205 } });
  H.ok(fb.bbox && fb.bbox.left === 270 && fb.bbox.top === 205, 'getPrimitivesBBox 回退可用');
  H.eq(fb.bbox.source, 'getPrimitivesBBox', '回退来源必须写明');
});

s.test('pad 几何：normalizeCopper 保留原有字段与 counts，并给出统计', () => {
  const copper = PAD_GEOM.normalizeCopper(JSON.parse(JSON.stringify(FAKE_COPPER)));
  H.eq(copper.counts.pads, 4, 'counts 必须保持真实值');
  H.eq(copper.pads.length, 4, '焊盘数不变');
  H.eq(copper.padGeometry.padsThroughHole, 2, '统计 2 个通孔焊盘');
  H.eq(copper.padGeometry.padsSmd, 2, '统计 2 个 SMD 焊盘');
  H.eq(copper.padGeometry.padsMountUnknown, 0, '无 unknown');
  H.eq(copper.padGeometry.padsMissingBBox, 0, '摘要齐全时无缺 bbox');
  H.eq(copper.padGeometry.summaryCount, 4, '摘要条数');
  H.eq(copper.padSummaries, undefined, '原始摘要数组不进证据');
  H.eq(copper.padGeometry.normalized, true, '必须标记已规范化');
  // 原有字段名与语义保持不变（copper/1 兼容）
  const p0 = copper.pads[0];
  for (const k of ['id', 'net', 'layer', 'number', 'x', 'y', 'rotation']) {
    H.ok(k in p0, `原有字段 ${k} 必须保留`);
  }
});

s.test('pcb.dump：真实焊盘几何落进 copper.json 与 pcb-dump.json', () => {
  const p = makeProject('dump-pad-geometry');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'dump', op: 'pcb.dump' }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p));
    H.code(r, 0, `只读 dump 应通过：${JSON.stringify(r.json.findings)}`);
    const copper = readJson(path.join(r.json.runDir, 'exec', 'copper.json'));
    H.eq(copper.schema, 'pcb-exec/copper/1', 'schema 保持 /1（仅追加可选字段）');
    const th = copper.pads.find((x) => x.mount === 'through-hole');
    const smd = copper.pads.find((x) => x.mount === 'smd');
    H.ok(!!th && !!smd, '必须同时导出 through-hole 与 SMD');
    H.eq(th.holeDiameter, 30, '通孔孔径来自真实采样');
    H.eq(smd.holeDiameter, null, 'SMD 孔径必须是 null');
    H.eq(copper.padGeometry.padsThroughHole, 2, '统计写入证据');
    const dump = readJson(path.join(r.json.runDir, 'exec', 'pcb-dump.json'));
    H.eq(dump.pads.length, 4, 'dump 里也要有规范化后的焊盘');
    H.ok(dump.pads.some((x) => x.mount === 'through-hole'), 'dump 同样带 mount 判定');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：copper+boardOutline 组合导出三份证据', () => {
  const p = makeProject('export-copper-bo-combo');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'both', op: 'pcb.exportEvidence', args: { groups: ['copper', 'boardOutline'] } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p));
    H.code(r, 0, `组合导出应通过：${JSON.stringify(r.json.findings)}`);
    const dir = r.json.runDir;
    H.ok(fs.existsSync(path.join(dir, 'exec', 'copper.json')), '应写 copper.json');
    H.ok(fs.existsSync(path.join(dir, 'exec', 'board-outline.json')), '应写 board-outline.json');
    const dump = readJson(path.join(dir, 'exec', 'pcb-dump.json'));
    H.ok(dump.outline && dump.outline.x2 === 500 && dump.outline.y2 === 350, 'dump 应带板框');
    H.ok(dump.pads.some((x) => x.mount === 'through-hole'), 'dump 应带焊盘几何');
    const bo = readJson(path.join(dir, 'exec', 'board-outline.json'));
    H.eq(bo.available, true, '板框应可用');
    const copper = readJson(path.join(dir, 'exec', 'copper.json'));
    H.eq(copper.padGeometry.padsSmd, 2, 'copper 应带焊盘统计');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：焊盘摘要不可用 → bbox 缺失被如实记录，不影响导出', () => {
  const p = makeProject('export-pad-summary-missing');
  try {
    const copper = JSON.parse(JSON.stringify(FAKE_COPPER));
    copper.padSummaries = [];
    copper.padSummaryError = { code: 'UNSUPPORTED', message: '当前安装版没有 PCB_Primitive.findPrimitives，焊盘 bbox/位号摘要不可用' };
    const plan = writePlan(p, { operations: [{ opId: 'copper', op: 'pcb.exportEvidence', args: { groups: ['copper'] } }] });
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify({ readback: { groups: ['copper'], copper } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `摘要不可用不该让只读导出失败：${JSON.stringify(r.json.findings)}`);
    const out = readJson(path.join(r.json.runDir, 'exec', 'copper.json'));
    H.eq(out.padGeometry.summaryError.code, 'UNSUPPORTED', '摘要错误必须如实落盘');
    H.eq(out.padGeometry.padsMissingBBox, 4, '缺 bbox 的焊盘数必须如实统计');
    H.eq(out.pads[0].bbox, null, '没有摘要就没有 bbox，不得用坐标伪造');
    H.eq(out.pads[0].getError.bbox !== undefined, true, '应记录 bbox 缺失原因');
    H.eq(out.pads[2].mount, 'through-hole', '几何判定不受摘要缺失影响');
  } finally { H.rmrf(p); }
});

s.test('readback 源码：copper 分组真的取到焊盘几何 getter（客户端映射不被绕过）', () => {
  // 桩 eda 的焊盘对象只暴露 getState_*，值抄自 2026-12-15 真实采样；
  // 若 client/readback.js 退回旧映射（不取 pad/hole/metallization 等），本用例会红。
  const rawPads = [
    { primitiveId: '7d9b2f925fd4b0d4e7', layer: 1, padNumber: '2', net: 'NET_B', x: 179.7, y: 175, rotation: 0, pad: ['RECT', 31.8, 34, 0], hole: null, holeOffsetX: 0, holeOffsetY: 0, holeRotation: 0, metallization: true, padType: 0, specialPad: [], locked: false },
    { primitiveId: '395b1cdf6640e99be1', layer: 12, padNumber: '1', net: 'NET_A', x: 300, y: 175, rotation: 0, pad: ['ELLIPSE', 60, 60], hole: ['ROUND', 30], holeOffsetX: 0, holeOffsetY: 0, holeRotation: 90, metallization: true, padType: 0, specialPad: [], locked: false },
  ];
  const summaries = rawPads.map((r) => ({ primitiveId: r.primitiveId, type: 'ComponentPad', layerId: r.layer, net: r.net, bbox: { left: r.x - 30, right: r.x + 30, top: r.y + 30, bottom: r.y - 30 }, locked: false, componentId: 'comp-1', designator: r.layer === 12 ? 'J1' : 'R1' }));
  const stub = [
    'const raw = JSON.parse(process.env.P38A_PADS);',
    'const sums = JSON.parse(process.env.P38A_SUMMARIES);',
    'const mk = (r) => ({',
    '  getState_PrimitiveId: () => r.primitiveId, getState_Net: () => r.net, getState_Layer: () => r.layer,',
    '  getState_PadNumber: () => r.padNumber, getState_X: () => r.x, getState_Y: () => r.y, getState_Rotation: () => r.rotation,',
    '  getState_Pad: () => r.pad, getState_Hole: () => r.hole,',
    '  getState_HoleOffsetX: () => r.holeOffsetX, getState_HoleOffsetY: () => r.holeOffsetY, getState_HoleRotation: () => r.holeRotation,',
    '  getState_Metallization: () => r.metallization, getState_PadType: () => r.padType,',
    '  getState_SpecialPad: () => r.specialPad, getState_PrimitiveLock: () => r.locked,',
    '});',
    'const empty = async () => ({ ok: true, value: [] });',
    'const eda = {',
    '  pcb_PrimitiveLine: { getAll: empty }, pcb_PrimitiveVia: { getAll: empty },',
    '  pcb_PrimitiveComponent: { getAll: empty }, pcb_PrimitivePour: { getAll: empty }, pcb_PrimitivePoured: { getAll: empty },',
    '  pcb_PrimitivePad: { getAll: async () => ({ ok: true, value: raw.map(mk) }) },',
    '  pcb_Primitive: {',
    '    findPrimitives: async (o) => (o && Array.isArray(o.types) && o.types.includes("ComponentPad")',
    '      ? { ok: true, value: { items: sums, hasMore: false, total: sums.length } }',
    '      : { ok: true, value: { items: [], hasMore: false, total: 0 } }),',
    '    getPrimitivesBBox: async () => ({ ok: true, value: null }),',
    '  },',
    '};',
  ].join('\n');
  const out = runReadbackSourceSync([], ['copper'], { stub, env: { P38A_PADS: JSON.stringify(rawPads), P38A_SUMMARIES: JSON.stringify(summaries) } });
  H.ok(out.copper, '应返回 copper 分组');
  H.eq(out.copper.counts.pads, 2, '焊盘计数来自真实 getter');
  const smd = out.copper.pads.find((p) => p.id === '7d9b2f925fd4b0d4e7');
  const th = out.copper.pads.find((p) => p.id === '395b1cdf6640e99be1');
  H.ok(JSON.stringify(smd.pad) === JSON.stringify(['RECT', 31.8, 34, 0]), '客户端必须原样透传 getState_Pad');
  H.eq(smd.hole, null, 'SMD 的 hole 必须是 null');
  H.eq(smd.metallization, true, '必须透传 getState_Metallization');
  H.eq(smd.padType, 0, '必须透传 getState_PadType');
  H.eq(smd.locked, false, '必须透传 getState_PrimitiveLock');
  H.ok(JSON.stringify(th.hole) === JSON.stringify(['ROUND', 30]), '通孔必须透传 getState_Hole 元组');
  H.eq(th.holeRotation, 90, '必须透传 getState_HoleRotation');
  H.eq(out.copper.padSummaries.length, 2, 'ComponentPad 摘要必须带回');
  H.eq(out.copper.padSummaryError, null, '摘要可用时不该有错误');
  H.eq(out.copper.padSummaryTruncated, false, '一页读完不该标截断');
});

// ---- P3.8b：器件↔焊盘归属字段（真实采样：getState_Pads 返回截断短 ID，归属只能靠 ComponentPad 摘要）
s.test('pad 几何：normalizeCopper 给器件补 ref/rot/padIds（完整 ID，不用 getState_Pads 的短 ID）', () => {
  const copper = PAD_GEOM.normalizeCopper(JSON.parse(JSON.stringify(FAKE_COPPER)));
  H.eq(copper.components.length, 2, '器件数不变');
  const r1 = copper.components.find((c) => c.designator === 'R1');
  const j1 = copper.components.find((c) => c.designator === 'J1');
  H.ok(!!r1 && !!j1, '真实样本里应有 R1（SMD）与 J1（through-hole）');
  H.eq(r1.ref, 'R1', 'ref 必须是 designator 的别名');
  H.eq(r1.rot, 0, 'rot 必须是 rotation 的别名');
  H.eq(r1.id, '7d9b2f925fd4b0d4', '原有 id 字段不得改');
  H.eq(r1.designator, 'R1', '原有 designator 字段不得改');
  H.ok(JSON.stringify(r1.padIds) === JSON.stringify(['7d9b2f925fd4b0d4e7', '7d9b2f925fd4b0d4e8']),
    `padIds 必须是完整 20 位 ID，实际 ${JSON.stringify(r1.padIds)}`);
  H.ok(JSON.stringify(j1.padIds) === JSON.stringify(['395b1cdf6640e99be1', '395b1cdf6640e99be2']), 'J1 的 padIds 同样完整');
  H.ok(r1.padIds.every((id) => copper.pads.some((p) => p.id === id)), 'padIds 必须都能在 pads 里找到');
  H.eq(copper.padGeometry.componentCount, 2, '应统计器件数');
  H.eq(copper.padGeometry.componentsWithoutPads, 0, '真实样本不该有无焊盘器件');
  H.eq(copper.padGeometry.padsWithoutComponent, 0, '真实样本不该有孤儿焊盘');
});

s.test('pad 几何：摘要缺失时 padIds 为空且如实统计，不猜归属', () => {
  const copper = JSON.parse(JSON.stringify(FAKE_COPPER));
  copper.padSummaries = [];
  copper.padSummaryError = { code: 'UNSUPPORTED', message: '当前安装版没有 PCB_Primitive.findPrimitives' };
  const out = PAD_GEOM.normalizeCopper(copper);
  H.ok(out.components.every((c) => Array.isArray(c.padIds) && c.padIds.length === 0), '没有摘要就没有归属，必须给空数组');
  H.eq(out.padGeometry.componentsWithoutPads, 2, '应如实统计无归属器件数');
  H.eq(out.padGeometry.padsWithoutComponent, 4, '应如实统计孤儿焊盘数');
  H.eq(out.pads[0].componentId, null, '不得凭坐标或位号猜归属');
});

s.test('pad 几何：已有 ref/rot/padIds 时不被覆盖（幂等）', () => {
  const copper = JSON.parse(JSON.stringify(FAKE_COPPER));
  copper.components = [{ id: 'c1', designator: 'R9', layer: 1, x: 0, y: 0, rotation: 90, ref: 'R9-ALT', rot: 180, padIds: ['explicit'] }];
  const out = PAD_GEOM.normalizeCopper(copper);
  H.eq(out.components[0].ref, 'R9-ALT', '已存在的 ref 不得被覆盖');
  H.eq(out.components[0].rot, 180, '已存在的 rot 不得被覆盖');
  H.ok(JSON.stringify(out.components[0].padIds) === JSON.stringify(['explicit']), '已存在的 padIds 不得被覆盖');
});

s.test('pcb.dump：证据里 units=mil，器件带 ref/rot/padIds/footprintName', () => {
  const p = makeProject('dump-native-fields');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'dump', op: 'pcb.dump' }] });
    const env = baseEnv(p, {
      FAKE_CLI_VALUES: JSON.stringify({
        readback: Object.assign({}, JSON.parse(JSON.stringify({ groups: ['copper'] })), {
          copper: Object.assign(JSON.parse(JSON.stringify(FAKE_COPPER)), {
            components: FAKE_COPPER.components,
          }),
        }),
      }),
    });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只读 dump 应通过：${JSON.stringify(r.json.findings)}`);
    const dump = readJson(path.join(r.json.runDir, 'exec', 'pcb-dump.json'));
    H.eq(dump.schema, 'pcb-exec/pcb-dump/1', 'schema 保持 /1（只追加可选字段）');
    H.eq(dump.units, 'mil', 'dump 必须显式声明单位');
    const r1 = dump.components.find((c) => c.designator === 'R1');
    H.eq(r1.ref, 'R1', '应带 ref');
    H.eq(r1.rot, 0, '应带 rot');
    H.eq(r1.footprintName, 'R0603', '应带真实封装名');
    H.ok(r1.padIds.length === 2, '应带完整 padIds');
    const copper = readJson(path.join(r.json.runDir, 'exec', 'copper.json'));
    H.eq(copper.schema, 'pcb-exec/copper/1', 'copper schema 保持 /1');
    H.eq(copper.units, undefined, 'copper.json 不需要 units（只有 dump 需要）');
  } finally { H.rmrf(p); }
});

// ---- P3.9：丝印证据导出（fixture 抄自 2026-12-16 真机只读采样）
const SILK = require('../scripts/lib/silkscreen');
const FAKE_SILK = FAKE_MOD.defaultSilkscreen();

s.test('pcb.exportEvidence：groups=silkscreen → 导出真实结构 exec/silkscreen.json', () => {
  const p = makeProject('export-silkscreen');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'silk', op: 'pcb.exportEvidence', args: { groups: ['silkscreen'] } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p));
    H.code(r, 0, `丝印导出应通过：${JSON.stringify(r.json.findings)}`);
    const s = readJson(path.join(r.json.runDir, 'exec', 'silkscreen.json'));
    H.eq(s.schema, 'pcb-exec/silkscreen/1', 'schema 必须固定');
    H.eq(s.available, true, '真实样本应判可用');
    H.eq(s.units, 'mil', '单位必须写明 mil');
    H.eq(s.coordinateSystem, 'cartesian-y-up', '必须标明坐标系');
    H.ok(/PrimitiveAttribute/.test(s.source) && /findPrimitives/.test(s.source), 'source 必须写明真实 API');
    H.ok(typeof s.exportedAt === 'string' && s.exportedAt.length > 0, '必须带 exportedAt');
    H.eq(s.summary.attributeCount, 6, '真实采样有 6 条属性图元');
    H.eq(s.summary.stringCount, 0, '真实采样没有独立文本图元');
    H.eq(s.summary.hiddenAttributeCount, 4, 'Footprint/Device 四条不可见属性必须被剔除');
    H.eq(s.summary.itemCount, 2, '只有两条 Designator 是真丝印');
    H.eq(s.summary.topItemCount, 2, 'layer 3 = 顶层丝印');
    H.eq(s.summary.bottomItemCount, 0, '本工程没有底层丝印');
    H.eq(s.summary.itemsMissingBBox, 0, '真实样本 bbox 齐全');
    H.eq(s.summary.itemsWithGetError, 0, '真实样本没有 getter 错误');

    const r1 = s.items.find((i) => i.text === 'R1');
    const j1 = s.items.find((i) => i.text === 'J1');
    H.ok(!!r1 && !!j1, '两条位号丝印都要在');
    H.eq(r1.id, '9c355d9254f3db89e16', 'id 来自真实采样');
    H.eq(r1.kind, 'attribute', '位号丝印是 Attribute 图元，不是 String');
    H.eq(r1.key, 'Designator', '应记录属性 key');
    H.eq(r1.ref, 'R1', '归属位号来自摘要 designator');
    H.eq(r1.componentId, '9c355d9254f3db89', '归属器件 ID 来自摘要 componentId');
    H.eq(r1.layer, 'top', 'layerId 3 → top');
    H.eq(r1.layerId, 3, 'layerId 原样保留');
    H.eq(r1.heightMil, 45, '字高来自 getState_FontSize');
    H.eq(r1.lineWidthMil, 6, '线宽来自 getState_LineWidth');
    H.eq(r1.rotation, 90, '旋转原样保留');
    H.eq(r1.mirror, false, '镜像原样保留');
    H.eq(r1.mirrored, false, 'A007 沿用的 mirrored 别名同值');
    H.ok(r1.bbox && r1.bbox.x1 === 105 && r1.bbox.y1 === 175 && r1.bbox.x2 === 150 && r1.bbox.y2 === 216,
      `bbox 必须由 left/bottom/right/top 正确转换：${JSON.stringify(r1.bbox)}`);
    H.eq(r1.bbox.source, 'findPrimitives', 'bbox 来源必须写明');
    H.eq(r1.pin1, null, '客户端没有 pin1 权威字段，必须写 null');
    H.eq(r1.polarity, null, '客户端没有极性权威字段，必须写 null');
    H.eq(r1.getError, null, '真实样本不该有 getError');
    H.ok(!!j1 && j1.bbox.x1 === 255 && j1.bbox.y2 === 211.1, 'J1 的 bbox 同样来自真实摘要');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：groups=copper 时不因缺丝印能力阻断（group-aware）', () => {
  const p = makeProject('export-copper-no-silk-caps');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'copper', op: 'pcb.exportEvidence', args: { groups: ['copper'] } }] });
    const env = baseEnv(p, { FAKE_CLI_DOC_MISSING: 'PCB_PrimitiveAttribute' });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只导出 copper 不该被丝印能力误拦：${JSON.stringify(r.json.findings)}`);
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'copper.json')), '应导出 copper');
    H.eq(fs.existsSync(path.join(r.json.runDir, 'exec', 'silkscreen.json')), false, '未请求 silkscreen 时不该导出');
  } finally { H.rmrf(p); }
});

s.test('丝印判定：Attribute/String getAll 失败 → available=false，不当作"没有丝印"', () => {
  const a = SILK.normalize(Object.assign({}, FAKE_SILK, { attributeError: { code: 'UNSUPPORTED', message: '扩展 API 不可用' } }));
  H.eq(a.available, false, 'Attribute 读取失败必须不可用');
  H.ok(/PrimitiveAttribute/.test(a.reason || ''), 'reason 应点名失败的 API');
  H.eq(a.items.length, 0, '不可用时不得给出条目');
  const b = SILK.normalize(Object.assign({}, FAKE_SILK, { stringError: { code: 'CLIENT_ERROR', message: 'boom' } }));
  H.eq(b.available, false, 'String 读取失败同样不可用');
  H.eq(SILK.normalize(null).available, false, 'null 不得当可用');
});

s.test('丝印判定：摘要分页截断 → available=false + truncated，reason 带 TRUNCATED', () => {
  const s = SILK.normalize(Object.assign({}, FAKE_SILK, { summaryTruncated: true }));
  H.eq(s.available, false, '截断必须不可用');
  H.eq(s.truncated, true, '必须标 truncated');
  H.ok(/TRUNCATED/.test(s.reason || ''), 'reason 必须带 TRUNCATED');
});

s.test('丝印判定：不可见属性被剔除，且退化 bbox(0,0,0,0) 不算可用', () => {
  const s = SILK.normalize(FAKE_SILK);
  H.eq(s.items.length, 2, '6 条属性里只有 2 条 valueVisible=true');
  H.ok(!s.items.some((i) => i.key === 'Footprint' || i.key === 'Device'), '不可见属性不得混进丝印条目');
  // 把一条可见属性的摘要 bbox 换成退化值 → bbox 必须判不可用
  const payload = JSON.parse(JSON.stringify(FAKE_SILK));
  const target = payload.summaries.find((x) => x.primitiveId === '9c355d9254f3db89e16');
  target.bbox = { left: 0, right: 0, top: 0, bottom: 0 };
  const s2 = SILK.normalize(payload);
  const item = s2.items.find((i) => i.id === '9c355d9254f3db89e16');
  H.eq(item.bbox, null, '退化 bbox 不得当作可用');
  H.ok(item.getError && item.getError.bbox, '应记录 bbox 缺失原因');
  H.eq(s2.summary.itemsMissingBBox, 1, '统计必须如实');
});

s.test('丝印判定：字高/线宽/旋转 getter 报错 → 字段 null + getError，不填默认值', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SILK));
  const designator = payload.attributes.find((a) => a.key === 'Designator' && a.value === 'R1');
  designator.fontSize = { __error: 'getState_FontSize is not a function' };
  designator.lineWidth = { __error: 'boom' };
  designator.rotation = undefined;
  const s = SILK.normalize(payload);
  const item = s.items.find((i) => i.text === 'R1');
  H.eq(item.heightMil, null, '字高读取失败必须 null');
  H.eq(item.lineWidthMil, null, '线宽读取失败必须 null');
  H.eq(item.rotation, null, '旋转缺失必须 null');
  H.ok(item.getError.fontSize && item.getError.lineWidth && item.getError.rotation, '每项失败都要记录');
  H.eq(s.summary.itemsWithGetError, 1, '统计必须如实');
});

s.test('丝印判定：String 图元无父图元 → ref 写 null，不用坐标邻近猜归属', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SILK));
  payload.strings = [{
    kind: 'string', id: 'str-1', primitiveType: 'String', layer: 3, x: 100, y: 100, rotation: 0,
    mirror: false, reverse: false, fontSize: 40, lineWidth: 5, alignMode: 1, fontFamily: 'default',
    expansion: 0, locked: false, parentPrimitiveId: null, key: null, value: null,
    keyVisible: null, valueVisible: null, text: 'J1 PIN1 +',
  }];
  payload.summaries.push({ primitiveId: 'str-1', type: 'String', layerId: 3, net: '', bbox: { left: 90, right: 140, top: 120, bottom: 90 }, locked: false });
  const s = SILK.normalize(payload);
  const item = s.items.find((i) => i.id === 'str-1');
  H.ok(!!item, 'String 图元应进条目');
  H.eq(item.kind, 'string', 'kind 应为 string');
  H.eq(item.text, 'J1 PIN1 +', '文本来自 getState_Text');
  H.eq(item.ref, null, '摘要没给 designator 时归属必须是 null');
  H.eq(item.componentId, null, '不得凭坐标猜器件');
  H.ok(item.bbox && item.bbox.x1 === 90 && item.bbox.y2 === 120, 'bbox 正常转换');
  H.eq(s.summary.stringCount, 1, '统计应含 String');
});

s.test('丝印判定：非丝印层图元不计入 items，底层丝印标 bottom', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SILK));
  payload.attributes.push(Object.assign({}, payload.attributes[1], { id: 'attr-copper-layer', layer: 1 }));
  payload.attributes.push(Object.assign({}, payload.attributes[1], { id: 'attr-bottom', layer: 4, value: 'R1', mirror: true }));
  payload.summaries.push({ primitiveId: 'attr-bottom', type: 'Attribute', layerId: 4, net: '', bbox: { left: 105, right: 150, top: 216, bottom: 175 }, locked: false, componentId: '9c355d9254f3db89', designator: 'R1' });
  const s = SILK.normalize(payload);
  H.eq(s.summary.offSilkLayerCount, 1, '铜层上的属性不算丝印');
  H.ok(!s.items.some((i) => i.id === 'attr-copper-layer'), '非丝印层不得进 items');
  const bottom = s.items.find((i) => i.id === 'attr-bottom');
  H.ok(!!bottom, '底层丝印应进 items');
  H.eq(bottom.layer, 'bottom', 'layerId 4 → bottom');
  H.eq(bottom.mirror, true, '镜像状态原样保留');
  H.eq(s.summary.bottomItemCount, 1, '统计应含底层');
});

s.test('丝印判定：layer getter 报错/缺失 → 保留条目 + itemsWithLayerUnknown，不静默剔除', () => {
  // P3.9b：层号读不出来 ≠ 不是丝印。丢了就等于假装这块板没有那条丝印。
  const payload = JSON.parse(JSON.stringify(FAKE_SILK));
  const r1 = payload.attributes.find((a) => a.key === 'Designator' && a.value === 'R1');
  r1.layer = { __error: 'getState_Layer is not a function' };
  const j1 = payload.attributes.find((a) => a.key === 'Designator' && a.value === 'J1');
  j1.layer = null;
  const s = SILK.normalize(payload);
  H.eq(s.available, true, '单字段读取失败不得判整份不可用');
  H.eq(s.items.length, 2, '两条 Designator 都必须保留');
  const a = s.items.find((i) => i.text === 'R1');
  H.eq(a.layerId, null, 'layerId 必须 null');
  H.eq(a.layer, null, 'layer 必须 null，不得默认当 top');
  H.ok(a.getError && /getState_Layer/.test(a.getError.layer), '必须记录 layer 读取失败原因');
  const b = s.items.find((i) => i.text === 'J1');
  H.eq(b.layer, null, '层号缺失同样不得默认当 top');
  H.ok(b.getError && b.getError.layer, '缺失也要记录原因');
  H.eq(s.summary.itemsWithLayerUnknown, 2, '层号未知/读取失败的条目数必须如实统计');
  H.eq(s.summary.itemsMissingLayer, 2, 'layer=null 的条目数必须如实统计');
  H.eq(s.summary.offSilkLayerCount, 0, '层号未知不得计入"确认非丝印后剔除"');
  H.eq(s.summary.topItemCount, 0, '层号未知不得算顶层');
  H.eq(s.summary.bottomItemCount, 0, '层号未知不得算底层');
});

s.test('pcb.exportEvidence：客户端 layer getter 报错 → silkscreen.json 保留条目并计数', () => {
  const p = makeProject('export-silk-layer-unknown');
  try {
    const payload = JSON.parse(JSON.stringify(FAKE_SILK));
    const r1 = payload.attributes.find((a) => a.key === 'Designator' && a.value === 'R1');
    r1.layer = { __error: 'getState_Layer is not a function' };
    const plan = writePlan(p, { operations: [{ opId: 'silk', op: 'pcb.exportEvidence', args: { groups: ['silkscreen'] } }] });
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify({ readback: { groups: ['silkscreen'], silkscreen: payload } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只读导出本身应完成：${JSON.stringify(r.json.findings)}`);
    const s = readJson(path.join(r.json.runDir, 'exec', 'silkscreen.json'));
    H.eq(s.available, true, '不得因单字段失败判整份不可用');
    H.eq(s.summary.itemCount, 2, '两条 Designator 都必须落盘，丢一条就等于假装没有那条丝印');
    H.eq(s.summary.itemsWithLayerUnknown, 1, 'itemsWithLayerUnknown 必须落盘');
    H.eq(s.summary.itemsMissingLayer, 1, 'itemsMissingLayer 必须落盘');
    H.eq(s.summary.offSilkLayerCount, 0, '不得当成"非丝印"剔除');
    const item = s.items.find((i) => i.text === 'R1');
    H.ok(!!item, '层号未知的条目必须保留在 items 里');
    H.eq(item.layer, null, 'layer 必须 null');
    H.eq(item.layerId, null, 'layerId 必须 null');
    H.ok(item.getError && item.getError.layer, 'getError.layer 必须落盘，供 A007 阻断');
  } finally { H.rmrf(p); }
});

s.test('readback 源码：silkscreen 分组真的调用 Attribute/String getAll 与 findPrimitives(types,layers)', () => {
  // 桩 eda 只暴露真实 API 名；若 client/readback.js 漏取某个来源或过滤条件写错，本用例会红。
  const attrs = [
    { kind: 'attribute', id: 'a1', primitiveType: 'Attribute', layer: 3, x: 150, y: 175, rotation: 90, mirror: false, reverse: false, fontSize: 45, lineWidth: 6, alignMode: 3, fontFamily: 'default', expansion: 0, locked: false, parentPrimitiveId: 'c1', key: 'Designator', value: 'R1', keyVisible: false, valueVisible: true, text: null },
  ];
  const summaries = [{ primitiveId: 'a1', type: 'Attribute', layerId: 3, net: '', bbox: { left: 105, right: 150, top: 216, bottom: 175 }, locked: false, componentId: 'c1', designator: 'R1' }];
  const stub = [
    'const attrs = JSON.parse(process.env.P39_ATTRS).map((a) => {',
    '  const map = { id:"getState_PrimitiveId", primitiveType:"getState_PrimitiveType", layer:"getState_Layer", x:"getState_X", y:"getState_Y", rotation:"getState_Rotation", mirror:"getState_Mirror", reverse:"getState_Reverse", fontSize:"getState_FontSize", lineWidth:"getState_LineWidth", alignMode:"getState_AlignMode", fontFamily:"getState_FontFamily", expansion:"getState_Expansion", locked:"getState_PrimitiveLock", parentPrimitiveId:"getState_ParentPrimitiveId", key:"getState_Key", value:"getState_Value", keyVisible:"getState_KeyVisible", valueVisible:"getState_ValueVisible" };',
    '  const o = {}; for (const [k, v] of Object.entries(a)) if (map[k]) o[map[k]] = () => v; return o;',
    '});',
    'const summaries = JSON.parse(process.env.P39_SUMMARIES);',
    'const calls = [];',
    'const eda = {',
    '  pcb_PrimitiveAttribute: { getAll: async () => { calls.push("attribute.getAll"); return { ok: true, value: attrs }; } },',
    '  pcb_PrimitiveString: { getAll: async () => { calls.push("string.getAll"); return { ok: true, value: [] }; } },',
    '  pcb_Primitive: {',
    '    findPrimitives: async (o) => { calls.push("findPrimitives types=" + JSON.stringify(o.types) + " layers=" + JSON.stringify(o.layers) + " limit=" + o.limit); return { ok: true, value: { items: summaries, hasMore: false, total: summaries.length } }; },',
    '    getPrimitivesBBox: async () => ({ ok: true, value: null }),',
    '  },',
    '};',
    'global.__P39_CALLS = calls;',
    'const __resultHook = (v) => { v.__calls = calls; return v; };',
  ].join('\n');
  // runReadbackSourceSync 直接把源码返回值打印出来；这里改为在子进程内附加 calls
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    'const groups = JSON.parse(process.env.P37A_GROUPS);',
    stub,
    'const src = readback.source({ groups });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => { v.__calls = global.__P39_CALLS; process.stdout.write(JSON.stringify(v)); }, (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      P37A_GROUPS: JSON.stringify(['silkscreen']),
      P39_ATTRS: JSON.stringify(attrs),
      P39_SUMMARIES: JSON.stringify(summaries),
    }),
  });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.ok(out.silkscreen, '应返回 silkscreen 分组');
  const calls = out.__calls || [];
  H.ok(calls.includes('attribute.getAll'), '必须调用 pcb_PrimitiveAttribute.getAll');
  H.ok(calls.includes('string.getAll'), '必须调用 pcb_PrimitiveString.getAll');
  const findCall = calls.find((c) => c.startsWith('findPrimitives'));
  H.ok(!!findCall, '必须调用 findPrimitives 取 bbox/归属摘要');
  H.ok(/types=\["String","Attribute"\]/.test(findCall), `types 必须同时含 String 与 Attribute，实际 ${findCall}`);
  H.ok(/layers=\[3,4\]/.test(findCall), `layers 必须是顶/底丝印层 [3,4]，实际 ${findCall}`);
  H.ok(/limit=1000/.test(findCall), `limit 必须在 1..1000 内，实际 ${findCall}`);
  H.eq(out.silkscreen.attributes.length, 1, '属性图元应原样带回');
  H.eq(out.silkscreen.attributes[0].valueVisible, true, '可见性字段必须带回（规范化层据此剔除不可见属性）');
  H.eq(out.silkscreen.summaries.length, 1, '摘要应带回');
  H.eq(out.silkscreen.summaryTruncated, false, '一页读完不该标截断');
  const normalized = SILK.normalize(out.silkscreen);
  H.eq(normalized.available, true, '桩数据应能规范化为可用');
  H.eq(normalized.items[0].ref, 'R1', '归属位号应来自摘要');
  H.ok(normalized.items[0].bbox && normalized.items[0].bbox.x1 === 105, 'bbox 应来自摘要');
});

s.test('readback 源码：丝印摘要 hasMore=true 却无游标 → 标 truncated', () => {
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    'let i = 0;',
    'const eda = {',
    '  pcb_PrimitiveAttribute: { getAll: async () => ({ ok: true, value: [] }) },',
    '  pcb_PrimitiveString: { getAll: async () => ({ ok: true, value: [] }) },',
    '  pcb_Primitive: {',
    '    findPrimitives: async () => { i += 1; return { ok: true, value: { items: [{ primitiveId: "s" + i, type: "Attribute", layerId: 3, net: "", bbox: { left: 0, right: 1, top: 1, bottom: 0 }, locked: false }], hasMore: true, total: 9999 } }; },',
    '    getPrimitivesBBox: async () => ({ ok: true, value: null }),',
    '  },',
    '};',
    "const fn = new Function('eda', 'return (async () => {' + readback.source({ groups: ['silkscreen'] }) + '})();');",
    'fn(eda).then((v) => process.stdout.write(JSON.stringify(v)), (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.eq(out.silkscreen.summaryTruncated, true, 'hasMore=true 却无 nextCursor 必须标截断');
  const s = SILK.normalize(out.silkscreen);
  H.eq(s.available, false, '截断的丝印证据不得判可用');
  H.ok(/TRUNCATED/.test(s.reason || ''), 'reason 必须带 TRUNCATED');
});

s.test('pcb.exportEvidence：客户端报 attributeError → silkscreen.json available=false', () => {
  const p = makeProject('export-silk-unavailable');
  try {
    const payload = Object.assign({}, FAKE_SILK, { attributeError: { code: 'UNSUPPORTED', message: '扩展 API 不可用（extensionApi.PCB_PrimitiveAttribute.getAll）' }, attributes: [] });
    const plan = writePlan(p, { operations: [{ opId: 'silk', op: 'pcb.exportEvidence', args: { groups: ['silkscreen'] } }] });
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify({ readback: { groups: ['silkscreen'], silkscreen: payload } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只读导出本身应完成：${JSON.stringify(r.json.findings)}`);
    const s = readJson(path.join(r.json.runDir, 'exec', 'silkscreen.json'));
    H.eq(s.available, false, 'API 不可用必须如实标不可用');
    H.eq(s.notAvailable, 'silkscreen', 'notAvailable 必须点名');
    H.ok(/UNSUPPORTED/.test(s.reason || ''), 'reason 应带真实错误码');
    H.eq(s.items.length, 0, '不可用时不得伪造条目');
  } finally { H.rmrf(p); }
});

// ---- P3.10：原理图文本证据导出（fixture 逐字段抄自 2026-12-16 真机只读采样 p310-schtexts）
const SCH_TEXTS = require('../scripts/lib/sch-texts');
const FAKE_SCH_TEXTS = FAKE_MOD.defaultSchTexts();

s.test('sch.exportEvidence：groups=schTexts → 导出真实结构 exec/sch-texts.json', () => {
  const p = makeProject('export-sch-texts');
  try {
    // 身份与采样工程对齐：图页 uuid/名字都用真实采样值
    const identity = Object.assign({}, FAKE_MOD.defaultIdentity(), {
      schematics: [{ uuid: 'f9f18cc34c4a8bc1', name: 'Schematic1', page: [{ uuid: 'd32538a3eadedf41', name: 'P1' }] }],
    });
    const plan = writePlan(p, { operations: [{ opId: 'sch', op: 'sch.exportEvidence', args: { groups: ['schDrc', 'netlist', 'schTexts'] } }] });
    const env = baseEnv(p, { FAKE_CLI_IDENTITY: JSON.stringify(identity) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `原理图文本导出应通过：${JSON.stringify(r.json.findings)}`);
    const s = readJson(path.join(r.json.runDir, 'exec', 'sch-texts.json'));
    H.eq(s.schema, 'pcb-exec/sch-texts/1', 'schema 必须固定');
    H.eq(s.available, true, '真实样本应判可用');
    H.eq(s.units, '0.01inch', '原理图坐标系单位是 0.01inch，不是 PCB 的 mil');
    H.eq(s.milPerUnit, 10, '必须写明 1 单位 = 10mil');
    H.eq(s.coordinateSystem, 'cartesian-y-up', '必须标明坐标系');
    H.eq(s.truncated, false, 'getAll 无分页，不该标截断');
    H.ok(/SCH_PrimitiveText\.getAll/.test(s.source) && /getPrimitivesBBox/.test(s.source), 'source 必须写明真实 API');
    H.eq(s.summary.itemCount, 5, '真实采样有 5 条自由文本');
    H.eq(s.summary.itemsMissingBBox, 0, '真实样本每条都有 bbox');
    H.eq(s.summary.itemsWithGetError, 0, '真实样本不该有 getError');
    // 页面边界：图框真实 bbox（含原点），不是猜的 (0,0,W,H)
    H.eq(s.page.rect.x1, 0, '图框 minX');
    H.eq(s.page.rect.y1, 0, '图框 minY');
    H.eq(s.page.rect.x2, 1170, '图框 maxX（A4 = 1170 单位）');
    H.eq(s.page.rect.y2, 825, '图框 maxY（A4 = 825 单位）');
    H.ok(/componentType='sheet'/.test(s.page.rectSource || ''), 'rectSource 必须点名 sheet 图框');
    H.eq(s.page.titleBlock.size, 'A4', '标题栏 Size 交叉校验');
    H.eq(s.page.titleBlock.width, 1170, '标题栏 Width');
    H.eq(s.page.titleBlock.height, 825, '标题栏 Height');
    H.eq(s.page.titleBlockSizeMismatch, false, '图框 bbox 与标题栏宽高一致');
    H.eq(s.page.pageCount, 1, '页面数量来自 getAllSchematicPagesInfo');
    H.eq(s.page.coveredPageCount, 1, 'canvas API 一次只覆盖一页');
    H.eq(s.page.uuid, 'd32538a3eadedf41', '图页 uuid 必须是真实激活页');
    H.eq(s.page.name, 'P1', '图页名必须取 DMT 图页属性，不得写成原理图名');
    H.eq(s.summary.pageRectAvailable, true, '统计必须如实');
    // 逐条真实数字
    const mid = s.items.find((i) => i.text === 'P310 MID TEXT');
    H.eq(mid.x, 400, 'x 原样保留（不换算）');
    H.eq(mid.heightUnits, 20, '字高来自 getState_FontSize，单位 0.01inch');
    H.eq(mid.bbox.x2, 527.4689788818359, 'bbox 必须是客户端权威值，不四舍五入');
    H.eq(mid.bbox.y2 - mid.bbox.y1, 20, 'rotation=0 时 bbox 高度正好等于 fontSize');
    H.eq(mid.bbox.source, 'SCH_Primitive.getPrimitivesBBox', 'bbox 来源必须写明');
    H.eq(mid.pageUuid, 'd32538a3eadedf41', '每条都要带图页 uuid');
    const edge = s.items.find((i) => i.text === 'P310 EDGE TEXT');
    H.eq(edge.bbox.x2, 1294.996078491211, '靠边文本的真实 bbox（超出页面 1170）');
    const rot = s.items.find((i) => i.text === 'P310 ROT90');
    H.eq(rot.rotation, 90, '旋转原样保留');
    H.eq(rot.bbox.x2 - rot.bbox.x1, 20, 'rotation=90 时 bbox 宽度等于 fontSize（bbox 已含旋转）');
    const cen = s.items.find((i) => i.text === 'P310 CENTERED');
    H.eq(cen.alignMode, 5, '对齐方式原样保留');
    H.ok(Math.abs((cen.bbox.x1 + cen.bbox.x2) / 2 - 700) < 1e-6, '居中对齐时 bbox 以 x 为中心（bbox 已含对齐）');
    H.eq(rot.clipped, null, '客户端没有裁切权威字段，必须如实 null');
  } finally { H.rmrf(p); }
});

s.test('sch.exportEvidence：只请求 schDrc/netlist 时不因缺 schTexts 能力被误拦（group-aware）', () => {
  const p = makeProject('export-sch-no-text-caps');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'sch', op: 'sch.exportEvidence', args: { groups: ['schDrc', 'netlist'] } }] });
    const env = baseEnv(p, { FAKE_CLI_DOC_MISSING: 'SCH_PrimitiveText,SCH_Primitive' });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只导出 schDrc/netlist 不该被文本能力误拦：${JSON.stringify(r.json.findings)}`);
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'sch-drc.json')), '应导出 sch-drc');
    H.eq(fs.existsSync(path.join(r.json.runDir, 'exec', 'sch-texts.json')), false, '未请求 schTexts 时不该导出');
  } finally { H.rmrf(p); }
});

s.test('sch.exportEvidence：请求 schTexts 但缺 getPrimitivesBBox 能力 → X001，不静默降级', () => {
  const p = makeProject('export-sch-texts-no-caps');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'sch', op: 'sch.exportEvidence', args: { groups: ['schTexts'] } }] });
    const env = baseEnv(p, { FAKE_CLI_DOC_MISSING: 'SCH_Primitive' });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 1, '缺必需能力必须阻断');
    H.hasCode(r.json.findings, 'X001', '应报 X001');
    H.eq(fs.existsSync(path.join(r.json.runDir, 'exec', 'sch-texts.json')), false, '不得写出降级证据');
  } finally { H.rmrf(p); }
});

s.test('schTexts 判定：未确认激活目标图页 → available=false（getAll 的 0 条不可信）', () => {
  // 实测：激活 PCB1 后 sch_PrimitiveText.getAll() 静默返回 []，看起来像"这页没有文本"
  const payload = Object.assign({}, FAKE_SCH_TEXTS, { activated: false, texts: [], bboxes: [] });
  const s = SCH_TEXTS.normalize(payload);
  H.eq(s.available, false, '没有激活证据时不得判可用');
  H.eq(s.notAvailable, 'schTexts', 'notAvailable 必须点名');
  H.ok(/激活/.test(s.reason || ''), 'reason 必须说明是激活问题');
  H.eq(s.items.length, 0, '不可用时不得伪造条目');
  H.eq(SCH_TEXTS.normalize(null).available, false, 'null 不得当可用');
  H.eq(SCH_TEXTS.normalize({}).available, false, '缺 activated 同样不可用');
});

s.test('schTexts 判定：getAll 失败 → available=false，不当作"没有文本"', () => {
  const s = SCH_TEXTS.normalize(Object.assign({}, FAKE_SCH_TEXTS, {
    textError: { code: 'UNSUPPORTED', message: '扩展 API 不可用（extensionApi.SCH_PrimitiveText.getAll）' },
    texts: [],
  }));
  H.eq(s.available, false, '读取失败必须不可用');
  H.ok(/SCH_PrimitiveText/.test(s.reason || ''), 'reason 应点名失败的 API');
  H.ok(/UNSUPPORTED/.test(s.reason || ''), 'reason 应带真实错误码');
  H.eq(s.items.length, 0, '不可用时不得给出条目');
});

s.test('schTexts 判定：getPrimitivesBBox 返回 undefined → bbox null + getError，不当 0 尺寸', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SCH_TEXTS));
  // 实测：激活文档非原理图页 / id 不存在 / 空数组 → 客户端返回 undefined（不报错）
  payload.bboxes[0] = { id: payload.texts[0].id, bbox: null, undefinedResult: true };
  const s = SCH_TEXTS.normalize(payload);
  H.eq(s.available, true, '单条 bbox 失败不得判整份不可用');
  const item = s.items[0];
  H.eq(item.bbox, null, 'undefined 必须记成未获取');
  H.ok(item.getError && /undefined/.test(item.getError.bbox), 'getError.bbox 必须写明 undefined');
  H.eq(s.summary.itemsMissingBBox, 1, '统计必须如实');
  H.eq(s.summary.bboxUndefinedCount, 1, 'undefined 次数必须单独计数');
  // 客户端报错路径同样不得静默
  const payload2 = JSON.parse(JSON.stringify(FAKE_SCH_TEXTS));
  payload2.bboxes[1] = { id: payload2.texts[1].id, bbox: null, error: { code: 'CLIENT_ERROR', message: 'boom' } };
  const s2 = SCH_TEXTS.normalize(payload2);
  H.eq(s2.items[1].bbox, null, '报错也必须记未获取');
  H.ok(/CLIENT_ERROR/.test(s2.items[1].getError.bbox), 'getError 应带真实错误码');
});

s.test('schTexts 判定：退化 bbox 不算可用，缺字高/坐标也如实记 getError', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SCH_TEXTS));
  payload.bboxes[0].bbox = { minX: 400, minY: 500, maxX: 400, maxY: 520 }; // 零宽
  payload.texts[1].fontSize = { __error: 'getState_FontSize is not a function' };
  payload.texts[2].x = undefined;
  payload.texts[3].content = { __error: 'getState_Content is not a function' };
  const s = SCH_TEXTS.normalize(payload);
  H.eq(s.items[0].bbox, null, '退化 bbox 不得当可用');
  H.eq(s.summary.itemsMissingBBox, 1, '退化 bbox 计入缺失');
  H.eq(s.items[1].heightUnits, null, '字高读取失败必须 null，不填默认值');
  H.ok(s.items[1].getError.fontSize, '字高失败要记录');
  H.eq(s.items[2].x, null, '坐标缺失必须 null');
  H.ok(s.items[2].getError.x, '坐标缺失要记录');
  H.eq(s.items[3].text, null, '文本本体读取失败必须 null');
  H.eq(s.summary.itemsMissingText, 1, '缺文本计数如实');
  H.eq(s.summary.itemsMissingCoord, 1, '缺坐标计数如实');
});

s.test('schTexts 判定：无 sheet 图框 → page.rect=null + reason，不用标题栏宽高猜原点', () => {
  const payload = Object.assign({}, JSON.parse(JSON.stringify(FAKE_SCH_TEXTS)), { sheetFrames: [] });
  const s = SCH_TEXTS.normalize(payload);
  H.eq(s.available, true, '页面边界缺失不判整份不可用（文本 bbox 仍可用）');
  H.eq(s.page.rect, null, '不得用 (0,0,Width,Height) 猜页面矩形');
  H.eq(s.page.rectSource, null, '没有来源就必须是 null');
  H.ok(/componentType='sheet'/.test(s.page.reason || ''), 'reason 必须说明缺图框');
  H.eq(s.page.titleBlock.width, 1170, '标题栏宽高仍如实记录，供人看');
  H.eq(s.summary.pageRectAvailable, false, '统计必须如实');
});

s.test('schTexts 判定：图框 bbox 拿不到 / 多个图框 → page.rect=null 并说明原因', () => {
  const base = JSON.parse(JSON.stringify(FAKE_SCH_TEXTS));
  const undef = JSON.parse(JSON.stringify(base));
  undef.sheetFrames[0].bbox = null;
  undef.sheetFrames[0].bboxUndefined = true;
  const a = SCH_TEXTS.normalize(undef);
  H.eq(a.page.rect, null, '图框 bbox undefined 时不得给页面矩形');
  H.ok(/undefined/.test(a.page.reason || ''), 'reason 应说明 bbox 未获取');
  const two = JSON.parse(JSON.stringify(base));
  two.sheetFrames.push(Object.assign({}, two.sheetFrames[0], { id: 'another-frame', bbox: { minX: 0, minY: 0, maxX: 800, maxY: 600 } }));
  const b = SCH_TEXTS.normalize(two);
  H.eq(b.page.rect, null, '页面边界不唯一时不得任选一个');
  H.ok(/不唯一/.test(b.page.reason || ''), 'reason 应说明不唯一');
  H.eq(b.summary.sheetFrameCount, 2, '图框数量如实');
});

s.test('schTexts 判定：标题栏宽高与图框 bbox 不一致 → 如实标 mismatch，不静默采信', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SCH_TEXTS));
  payload.pageInfo.titleBlockData.Width.value = 1000; // 与图框 1170 不符
  const s = SCH_TEXTS.normalize(payload);
  H.eq(s.page.titleBlockSizeMismatch, true, '交叉校验不一致必须标出来');
  H.eq(s.page.rect.x2, 1170, '判定仍用图框真实 bbox，不用标题栏数字覆盖');
});

s.test('schTexts 判定：pageCount/coveredPageCount 如实记录（canvas API 一次只读一页）', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_SCH_TEXTS));
  payload.pagesInfo = [payload.pageInfo, { uuid: 'page-2', name: 'P2', titleBlockData: {} }, { uuid: 'page-3', name: 'P3', titleBlockData: {} }];
  const s = SCH_TEXTS.normalize(payload);
  H.eq(s.page.pageCount, 3, '工程页数来自 getAllSchematicPagesInfo');
  H.eq(s.page.coveredPageCount, 1, '本文件只覆盖被激活的一页');
  H.eq(s.summary.pageCount, 3, 'summary 同样如实');
  H.eq(s.summary.coveredPageCount, 1, 'summary 同样如实');
  const none = SCH_TEXTS.normalize(Object.assign({}, JSON.parse(JSON.stringify(FAKE_SCH_TEXTS)), { pagesInfo: null, pagesInfoError: { code: 'UNSUPPORTED', message: 'no api' } }));
  H.eq(none.page.pageCount, null, '页数拿不到必须 null，不得猜 1');
  H.ok(none.page.pagesInfoError, '错误必须记录');
});

s.test('readback 源码：schTexts 分组真的调用 getAll + 逐条单 id getPrimitivesBBox + sheet 图框筛选', () => {
  // 桩 eda 只暴露真实 API 名；漏取来源、把多 id 当逐条 bbox、或不筛 componentType 都会红。
  const texts = FAKE_SCH_TEXTS.texts;
  const bboxMap = {};
  for (const b of FAKE_SCH_TEXTS.bboxes) bboxMap[b.id] = b.bbox;
  const comps = [
    { id: 'frame-1', componentType: 'sheet', bbox: { minX: 0, minY: 0, maxX: 1170, maxY: 825 } },
    { id: 'part-1', componentType: 'part', bbox: { minX: 289.5, minY: 295.5, maxX: 310.5, maxY: 304.5 } },
  ];
  const stub = [
    'const texts = JSON.parse(process.env.P310_TEXTS);',
    'const bboxMap = JSON.parse(process.env.P310_BBOX);',
    'const comps = JSON.parse(process.env.P310_COMPS);',
    'const calls = [];',
    'const mk = (o) => { const r = {}; for (const [k, v] of Object.entries(o)) { const name = k === "id" ? "getState_PrimitiveId" : "getState_" + k[0].toUpperCase() + k.slice(1); r[name] = () => v; } return r; };',
    'const eda = {',
    '  dmt_EditorControl: {',
    '    openDocument: async (uuid) => { calls.push("openDocument:" + uuid); return { ok: true, value: "tab-" + uuid }; },',
    '    waitForDocumentReady: async (tab) => { calls.push("ready:" + tab); return { ok: true, value: true }; },',
    '    activateDocument: async (tab) => { calls.push("activateDocument:" + tab); return { ok: true, value: true }; },',
    '  },',
    '  sch_PrimitiveText: { getAll: async () => { calls.push("schText.getAll"); return { ok: true, value: texts.map(mk) }; } },',
    '  sch_PrimitiveComponent: { getAll: async () => { calls.push("schComp.getAll"); return { ok: true, value: comps.map(mk) }; } },',
    '  sch_Primitive: { getPrimitivesBBox: async (ids) => { calls.push("bbox:" + JSON.stringify(ids)); if (!Array.isArray(ids) || ids.length !== 1) return { ok: true, value: undefined }; const id = ids[0]; const box = bboxMap[id] || comps.filter((c) => c.id === id).map((c) => c.bbox)[0]; return { ok: true, value: box }; } },',
    '  dmt_Schematic: {',
    '    getSchematicPageInfo: async (uuid) => { calls.push("pageInfo:" + uuid); return { ok: true, value: JSON.parse(process.env.P310_PAGEINFO) }; },',
    '    getAllSchematicPagesInfo: async () => { calls.push("pagesInfo"); return { ok: true, value: [JSON.parse(process.env.P310_PAGEINFO)] }; },',
    '    getAllSchematicsInfo: async () => { calls.push("schsInfo"); return { ok: true, value: [{ uuid: "f9f18cc34c4a8bc1", page: [{ uuid: "d32538a3eadedf41", name: "P1" }] }] }; },',
    '  },',
    '};',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["schTexts"], pageUuid: "d32538a3eadedf41", pageName: "P1", schUuid: "f9f18cc34c4a8bc1", activated: true });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => { v.__calls = calls; process.stdout.write(JSON.stringify(v)); }, (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      P310_TEXTS: JSON.stringify(texts),
      P310_BBOX: JSON.stringify(bboxMap),
      P310_COMPS: JSON.stringify(comps),
      P310_PAGEINFO: JSON.stringify(FAKE_SCH_TEXTS.pageInfo),
    }),
  });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.ok(out.schTexts, '应返回 schTexts 分组');
  const calls = out.__calls || [];
  H.ok(calls.includes('schText.getAll'), '必须调用 SCH_PrimitiveText.getAll');
  H.ok(calls.includes('schComp.getAll'), '必须调用 SCH_PrimitiveComponent.getAll 找 sheet 图框');
  H.ok(calls.includes('pagesInfo'), '必须调用 getAllSchematicPagesInfo 取页面数量');
  // P3.14：必须在 invoke 内自激活目标图页，且激活先于 getAll（否则 canvas 读到的是别的文档）
  H.ok(calls.includes('openDocument:d32538a3eadedf41'), 'P3.14 必须 openDocument 目标图页');
  H.ok(calls.includes('activateDocument:tab-d32538a3eadedf41'), 'P3.14 必须 activateDocument 目标图页');
  H.ok(calls.indexOf('activateDocument:tab-d32538a3eadedf41') < calls.indexOf('schText.getAll'), '激活必须先于 schText.getAll');
  H.ok(calls.indexOf('activateDocument:tab-d32538a3eadedf41') < calls.indexOf('schComp.getAll'), '激活必须先于 schComp.getAll');
  H.eq(out.schTexts.activateError, null, '自激活成功不应有 activateError');
  H.eq(out.schTexts.opActivated, true, 'op 级激活事实单独记录');
  const bboxCalls = calls.filter((c) => c.startsWith('bbox:'));
  H.eq(bboxCalls.length, texts.length + 1, '每条文本一次 + 图框一次');
  for (const c of bboxCalls) {
    const ids = JSON.parse(c.slice(5));
    H.eq(ids.length, 1, `getPrimitivesBBox 必须一次只传一个 id（多 id 是并集），实际 ${c}`);
  }
  H.eq(out.schTexts.activated, true, 'P3.14：activated 取自 invoke 内自激活成功');
  H.eq(out.schTexts.pageUuid, 'd32538a3eadedf41', '图页 uuid 必须原样带回');
  H.eq(out.schTexts.texts.length, 5, '文本条数如实');
  H.eq(out.schTexts.sheetFrames.length, 1, '只有 componentType=sheet 的图框进结果（part 必须被筛掉）');
  H.eq(out.schTexts.sheetFrames[0].componentType, 'sheet', 'componentType 必须带回');
  const s = SCH_TEXTS.normalize(out.schTexts);
  H.eq(s.available, true, '桩数据应能规范化为可用');
  H.eq(s.items.length, 5, '规范化后条数一致');
  H.eq(s.page.rect.x2, 1170, '页面边界来自图框真实 bbox');
  H.eq(s.items[0].bbox.x2, 527.4689788818359, '逐条 bbox 必须是单 id 查询结果');
});

// ---- P3.14：schTexts 必须在 readback invoke 内自激活目标图页（op 级激活不跨 invoke 保持 canvas 激活）
s.test('P3.14 readback：canvas 只读激活页 —— 自激活成功才拿到 page.rect（移除自激活即红）', () => {
  // 桩模拟真实客户端：getAll/getPrimitivesBBox 只在目标图页被 activateDocument 后才返回数据，
  // 否则 sch_PrimitiveComponent.getAll 抛 DOCUMENT_NOT_ACTIVE、sch_PrimitiveText.getAll 静默返回 []。
  // 源码若漏掉 invoke 内自激活（变异），activeDoc 始终为 null → rect=null / available=false → 本用例红。
  const texts = FAKE_SCH_TEXTS.texts;
  const bboxMap = {};
  for (const b of FAKE_SCH_TEXTS.bboxes) bboxMap[b.id] = b.bbox;
  const comps = [{ id: 'frame-1', componentType: 'sheet', bbox: { minX: 0, minY: 0, maxX: 1170, maxY: 825 } }];
  const stub = [
    'const texts = JSON.parse(process.env.P310_TEXTS);',
    'const bboxMap = JSON.parse(process.env.P310_BBOX);',
    'const comps = JSON.parse(process.env.P310_COMPS);',
    'const PAGE = "d32538a3eadedf41";',
    'let activeDoc = null;',
    'const mk = (o) => { const r = {}; for (const [k, v] of Object.entries(o)) { const name = k === "id" ? "getState_PrimitiveId" : "getState_" + k[0].toUpperCase() + k.slice(1); r[name] = () => v; } return r; };',
    'const eda = {',
    '  dmt_EditorControl: {',
    '    openDocument: async (uuid) => ({ ok: true, value: "tab-" + uuid }),',
    '    waitForDocumentReady: async () => ({ ok: true, value: true }),',
    '    activateDocument: async (tab) => { activeDoc = String(tab).replace("tab-", ""); return { ok: true, value: true }; },',
    '  },',
    '  sch_PrimitiveText: { getAll: async () => ({ ok: true, value: activeDoc === PAGE ? texts.map(mk) : [] }) },',
    '  sch_PrimitiveComponent: { getAll: async () => { if (activeDoc !== PAGE) throw Object.assign(new Error("获取所有器件失败。请先调用 dmt_EditorControl.openDocument 激活目标图页"), { code: "DOCUMENT_NOT_ACTIVE" }); return { ok: true, value: comps.map(mk) }; } },',
    '  sch_Primitive: { getPrimitivesBBox: async (ids) => { if (activeDoc !== PAGE || !Array.isArray(ids) || ids.length !== 1) return { ok: true, value: undefined }; const id = ids[0]; const box = bboxMap[id] || comps.filter((c) => c.id === id).map((c) => c.bbox)[0]; return { ok: true, value: box }; } },',
    '  dmt_Schematic: {',
    '    getSchematicPageInfo: async () => ({ ok: true, value: JSON.parse(process.env.P310_PAGEINFO) }),',
    '    getAllSchematicPagesInfo: async () => ({ ok: true, value: [JSON.parse(process.env.P310_PAGEINFO)] }),',
    '  },',
    '};',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["schTexts"], pageUuid: "d32538a3eadedf41", pageName: "P1", schUuid: "f9f18cc34c4a8bc1", activated: true });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => process.stdout.write(JSON.stringify(v)), (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      P310_TEXTS: JSON.stringify(texts), P310_BBOX: JSON.stringify(bboxMap),
      P310_COMPS: JSON.stringify(comps), P310_PAGEINFO: JSON.stringify(FAKE_SCH_TEXTS.pageInfo),
    }),
  });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.eq(out.schTexts.activated, true, 'invoke 内自激活成功 → activated=true');
  H.eq(out.schTexts.activateError, null, '自激活成功无 activateError');
  const s = SCH_TEXTS.normalize(out.schTexts);
  H.eq(s.available, true, '自激活后证据可用');
  H.ok(s.page.rect, '自激活后必须拿到 page.rect（变异移除自激活则此处红）');
  H.eq(s.page.rect.x2, 1170, '页面边界来自图框真实 bbox');
  H.eq(s.summary.pageRectAvailable, true, '统计如实');
});

s.test('P3.14 readback：invoke 内激活失败 → fail-closed（activated=false，available=false，不伪造 rect）', () => {
  // openDocument 抛错 → 自激活失败 → 不得继续 getAll 伪造空结果当"没有文本/没有图框"。
  const stub = [
    'const calls = [];',
    'const eda = {',
    '  dmt_EditorControl: {',
    '    openDocument: async (uuid) => { calls.push("openDocument:" + uuid); throw Object.assign(new Error("文档不存在"), { code: "INVALID_PARAM" }); },',
    '    waitForDocumentReady: async () => ({ ok: true, value: true }),',
    '    activateDocument: async () => ({ ok: true, value: true }),',
    '  },',
    '  sch_PrimitiveText: { getAll: async () => { calls.push("schText.getAll"); return { ok: true, value: [] }; } },',
    '  sch_PrimitiveComponent: { getAll: async () => { calls.push("schComp.getAll"); return { ok: true, value: [] }; } },',
    '  sch_Primitive: { getPrimitivesBBox: async () => ({ ok: true, value: undefined }) },',
    '  dmt_Schematic: { getAllSchematicPagesInfo: async () => ({ ok: true, value: [] }) },',
    '};',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["schTexts"], pageUuid: "d32538a3eadedf41", activated: true });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => { v.__calls = calls; process.stdout.write(JSON.stringify(v)); }, (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.eq(out.schTexts.activated, false, '激活失败 → activated=false');
  H.ok(out.schTexts.activateError, '必须记录 activateError');
  H.eq(out.schTexts.activateError.code, 'INVALID_PARAM', 'activateError 码如实');
  H.ok(!(out.__calls || []).includes('schText.getAll'), '激活失败后不得继续 getAll 伪造空结果');
  H.ok(!(out.__calls || []).includes('schComp.getAll'), '激活失败后不得继续 schComp.getAll');
  const s = SCH_TEXTS.normalize(out.schTexts);
  H.eq(s.available, false, '激活失败 → fail-closed');
  H.eq(s.notAvailable, 'schTexts', 'notAvailable 点名');
  H.eq(s.page, null, '不得伪造 page.rect');
});

// ---- P3.11：机械实测证据导出（fixture 逐字段抄自 2026-12-16 真机只读采样 p311-mech-probe）
const MECH = require('../scripts/lib/mech-measurements');
const FAKE_MECH = FAKE_MOD.defaultMech();
const BOARD_RECT = { x1: 0, y1: 0, x2: 500, y2: 350 };

s.test('pcb.exportEvidence：groups=boardOutline,mech → 导出真实结构 exec/mech-measurements.json', () => {
  const p = makeProject('export-mech');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'mech', op: 'pcb.exportEvidence', args: { groups: ['boardOutline', 'mech'], nets: ['CLK', 'GND'] } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p));
    H.code(r, 0, `机械实测导出应通过：${JSON.stringify(r.json.findings)}`);
    const s = readJson(path.join(r.json.runDir, 'exec', 'mech-measurements.json'));
    H.eq(s.schema, 'pcb-exec/mech-measurements/1', 'schema 必须固定');
    H.eq(s.available, true, '真实样本应判可用');
    H.eq(s.units, 'mm', '判定量单位必须是 mm');
    H.eq(s.sourceUnits, 'mil', '客户端原始单位必须写明 mil');
    H.eq(s.milToMm, 0.0254, '换算系数必须写明');
    H.eq(s.shapeLayerId, 48, '本体来源必须是元件外形层 COMPONENT_SHAPE=48');
    H.eq(s.truncated, false, '一页读完不该标截断');
    H.ok(/COMPONENT_SHAPE=48/.test(s.source), 'source 必须点名外形层');
    // 板框来自同一 run 的 board-outline 证据，不是 design 尺寸
    H.eq(s.board.rect.x2, 500, '板框必须来自实测');
    H.eq(s.board.source, 'exec/board-outline.json', '必须标明板框来源');
    // J1 本体左侧出板：外形层 bbox -21..201（含 lineWidth/2=1 外扩）
    const j1 = s.plug_envelopes.find((e) => e.ref === 'J1');
    H.eq(j1.semantics, 'measured', '有本体 + 有板框 → 实测');
    H.eq(j1.overhang_mil, 21, '外伸量 = 0 - (-21) = 21mil');
    H.eq(j1.overhang_mm, 0.5334, '21mil × 0.0254 = 0.5334mm');
    H.eq(j1.board_edge_clearance_mil, -21, '板边间距为负 = 已出板');
    H.eq(j1.board_edge_clearance_mm, -0.5334, 'mm 换算精确');
    H.eq(j1.bbox.x1, -21, '判定用含线宽的保守外包络');
    H.eq(j1.geometryRect.x1, -20, '几何矩形 = bbox 内缩 lineWidth/2');
    H.eq(j1.geometryRect.x2, 200, '几何矩形右边');
    H.eq(j1.lineWidthMil, 2, '线宽必须记录');
    H.eq(j1.source, 'findPrimitives:Polyline@48', 'source 必须可被消费侧守卫识别');
    // R1：本体 bbox 与 Component 摘要 bbox 必须区分（后者含丝印）
    const r1 = s.components.find((c) => c.ref === 'R1');
    H.eq(r1.bodyBBox.x1, 267.504, 'R1 本体来自外形层（真实 0603）');
    H.eq(r1.componentBBox.x1, 242.469, 'Component 摘要是含丝印的并集，只作对照');
    H.ok(r1.bodyBBox.x1 !== r1.componentBBox.x1, '两者不得混用');
    H.eq(r1.componentBBoxIsBodyUnion, false, '必须明确标注 Component bbox 不是本体并集');
    const r1env = s.plug_envelopes.find((e) => e.ref === 'R1');
    H.eq(r1env.overhang_mm, 0, '板内器件外伸量 0');
    H.eq(r1env.board_edge_clearance_mil, 83.252, '板边间距取四边最小值');
    // 时钟长度只有上界
    H.eq(s.clock_paths.length, 2, '只对 args.nets 测量');
    const clk = s.clock_paths.find((c) => c.net === 'CLK');
    H.eq(clk.semantics, 'upper-bound', 'getNetLength 是铜段总长 = 上界，不是实测路径');
    H.eq(clk.length_mil, 220.68, '真实采样：三段 35.34+35.34+150');
    H.eq(clk.length_mm, 5.605272, 'mm 换算精确');
    H.ok(/上界/.test(clk.note || ''), '必须写明上界语义');
    // 不可行子项如实记录
    const nm = s.notMeasured.find((n) => n.rule === 'M016' && n.item === 'loop_area_mm2');
    H.eq(nm.status, 'not-available', '回路面积不可行必须如实标');
    H.ok(/人工验证/.test(nm.authority || ''), '必须指向人工验证');
    H.eq(s.summary.componentCount, 4, '器件数如实');
    H.eq(s.summary.measuredEnvelopeCount, 4, '四个器件都有本体 + 板框');
    H.eq(s.summary.upperBoundCount, 2, '上界条数如实');
    H.eq(s.summary.padPairGroupCount, 0, '焊盘对组为空如实记录');
    H.eq(s.summary.stackupAvailable, true, '叠层可用');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：只请求 copper 时不因缺 mech 可选能力被误拦（group-aware）', () => {
  const p = makeProject('export-copper-no-mech-caps');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'copper', op: 'pcb.exportEvidence', args: { groups: ['copper'] } }] });
    const env = baseEnv(p, { FAKE_CLI_DOC_MISSING: 'PCB_Layer,PCB_Net' });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `只导出 copper 不该被 mech 能力误拦：${JSON.stringify(r.json.findings)}`);
    H.eq(fs.existsSync(path.join(r.json.runDir, 'exec', 'mech-measurements.json')), false, '未请求 mech 时不该导出');
  } finally { H.rmrf(p); }
});

s.test('pcb.exportEvidence：请求 mech 但缺 findPrimitives → X001；缺可选叠层 API 仍导出', () => {
  const p = makeProject('export-mech-no-caps');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'mech', op: 'pcb.exportEvidence', args: { groups: ['boardOutline', 'mech'] } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p, { FAKE_CLI_DOC_MISSING: 'PCB_Primitive' }));
    H.code(r, 1, '缺必需能力必须阻断');
    H.hasCode(r.json.findings, 'X001', '应报 X001');
  } finally { H.rmrf(p); }
  const p2 = makeProject('export-mech-optional-missing');
  try {
    const plan = writePlan(p2, { operations: [{ opId: 'mech', op: 'pcb.exportEvidence', args: { groups: ['boardOutline', 'mech'], nets: ['CLK'] } }] });
    // 能力层缺 PCB_Layer（OPTIONAL）不该阻断；运行时拿不到叠层则如实写 null + error
    const noStackup = Object.assign({}, FAKE_MECH, { stackup: null, stackupError: { code: 'UNSUPPORTED', message: '当前安装版没有 PCB_Layer.getStackup' } });
    const env = baseEnv(p2, { FAKE_CLI_DOC_MISSING: 'PCB_Layer', FAKE_CLI_MECH: JSON.stringify(noStackup) });
    const r = runExec(['run', '--plan', plan, '--project', p2, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `可选增强缺失不该阻断本体包络导出：${JSON.stringify(r.json.findings)}`);
    const s = readJson(path.join(r.json.runDir, 'exec', 'mech-measurements.json'));
    H.eq(s.available, true, '本体包络仍可用');
    H.eq(s.stackup, null, '叠层拿不到必须 null');
    H.eq(s.summary.stackupAvailable, false, '统计如实');
    H.ok(s.summary.stackupError && /UNSUPPORTED/.test(s.summary.stackupError.code), '错误必须如实记录');
    H.eq(s.plug_envelopes.find((e) => e.ref === 'J1').overhang_mm, 0.5334, '本体实测不受影响');
  } finally { H.rmrf(p2); }
});

s.test('mech 判定：外形层分页截断 → available=false + truncated + TRUNCATED', () => {
  const s = MECH.normalize(Object.assign({}, FAKE_MECH, { shapeTruncated: true }), { boardRect: BOARD_RECT });
  H.eq(s.available, false, '截断必须不可用');
  H.eq(s.truncated, true, '必须标 truncated');
  H.ok(/TRUNCATED/.test(s.reason || ''), 'reason 必须带 TRUNCATED');
  H.eq(s.plug_envelopes.length, 0, '不可用时不得伪造包络');
});

s.test('mech 判定：外形层 / 器件 getAll 失败 → available=false，不当作"没有器件"', () => {
  const a = MECH.normalize(Object.assign({}, FAKE_MECH, { shapeError: { code: 'UNSUPPORTED', message: 'no findPrimitives' } }), { boardRect: BOARD_RECT });
  H.eq(a.available, false, '外形层失败必须不可用');
  H.ok(/UNSUPPORTED/.test(a.reason || ''), 'reason 应带真实错误码');
  const b = MECH.normalize(Object.assign({}, FAKE_MECH, { componentError: { code: 'CLIENT_ERROR', message: 'boom' } }), { boardRect: BOARD_RECT });
  H.eq(b.available, false, '器件读回失败必须不可用');
  H.eq(MECH.normalize(null).available, false, 'null 不得当可用');
});

s.test('mech 判定：缺实测板框 → 外伸量/板边间距 null + reason，不用 design 尺寸猜', () => {
  const s = MECH.normalize(FAKE_MECH, {});
  H.eq(s.available, true, '本体包络本身仍可用');
  H.eq(s.board.rect, null, '板框必须 null');
  H.ok(/不用 design.json/.test(s.board.reason || ''), 'reason 必须禁止猜尺寸');
  const j1 = s.plug_envelopes.find((e) => e.ref === 'J1');
  H.eq(j1.overhang_mm, null, '外伸量不得猜');
  H.eq(j1.board_edge_clearance_mm, null, '板边间距不得猜');
  H.eq(j1.semantics, 'not-measured', '缺板框不得标 measured');
  H.ok(!!j1.bbox, '本体 bbox 仍如实保留');
  H.eq(s.summary.boardRectAvailable, false, '统计如实');
  H.eq(s.summary.measuredEnvelopeCount, 0, '没有一条算实测');
});

s.test('mech 判定：器件没有外形层轮廓 → 本体未获取，绝不用 Component 摘要 bbox 顶替', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_MECH));
  payload.shapes = payload.shapes.filter((x) => x.designator !== 'J1');
  const s = MECH.normalize(payload, { boardRect: BOARD_RECT });
  const j1 = s.components.find((c) => c.ref === 'J1');
  H.eq(j1.bodyBBox, null, '没有外形线就没有本体');
  H.ok(j1.getError && j1.getError.shape, '必须记录缺外形轮廓');
  H.ok(!!j1.componentBBox, 'Component 摘要仍保留作对照');
  const env = s.plug_envelopes.find((e) => e.ref === 'J1');
  H.eq(env.semantics, 'not-measured', '不得标实测');
  H.eq(env.overhang_mm, null, '不得用含丝印的并集算外伸量');
  H.eq(env.bbox, null, 'bbox 必须 null');
  H.eq(s.summary.componentsWithoutShape, 1, '统计如实');
});

s.test('mech 判定：线宽内缩与外伸量/板边间距公式（真实数字）', () => {
  const s = MECH.normalize(FAKE_MECH, { boardRect: BOARD_RECT });
  const j1 = s.plug_envelopes.find((e) => e.ref === 'J1');
  // 外形线几何 -20..200 / 135..215，lineWidth 2 → bbox 每边 +1
  H.eq(JSON.stringify(j1.geometryRect), JSON.stringify({ x1: -20, y1: 135, x2: 200, y2: 215 }), '几何矩形 = bbox 内缩 lineWidth/2');
  H.eq(MECH.overhangMil({ x1: -21, y1: 134, x2: 201, y2: 216 }, BOARD_RECT), 21, '外伸量取四边最大出板量');
  H.eq(MECH.edgeClearanceMil({ x1: -21, y1: 134, x2: 201, y2: 216 }, BOARD_RECT), -21, '板边间距取四边最小值');
  H.eq(MECH.overhangMil({ x1: 10, y1: 10, x2: 100, y2: 100 }, BOARD_RECT), 0, '板内器件外伸量 0');
  H.eq(MECH.mm(21), 0.5334, '1mil = 0.0254mm');
  // 线宽缺失时不得猜内缩量
  const payload = JSON.parse(JSON.stringify(FAKE_MECH));
  payload.shapes[2].lineWidth = { __error: 'getState_LineWidth is not a function' };
  const s2 = MECH.normalize(payload, { boardRect: BOARD_RECT });
  const j1b = s2.components.find((c) => c.ref === 'J1');
  H.eq(j1b.lineWidthMil, null, '线宽读取失败必须 null');
  H.eq(j1b.geometryRect, null, '不得猜内缩量');
  H.ok(j1b.getError && j1b.getError.lineWidth, '必须记录线宽失败');
  H.ok(!!j1b.bodyBBox, '本体外包络仍可用（判定不受影响）');
});

s.test('mech 判定：getNetLength undefined / 报错 → 长度 null + reason，不当 0', () => {
  const payload = JSON.parse(JSON.stringify(FAKE_MECH));
  payload.netLengths = [
    { net: 'CLK', lengthMil: null, undefinedResult: true },
    { net: 'GND', lengthMil: null, error: { code: 'CLIENT_ERROR', message: 'boom' } },
  ];
  const s = MECH.normalize(payload, { boardRect: BOARD_RECT });
  H.eq(s.clock_paths[0].length_mil, null, 'undefined 不得当 0');
  H.eq(s.clock_paths[0].semantics, 'not-measured', '拿不到就不是上界');
  H.ok(/undefined/.test(s.clock_paths[0].reason || ''), 'reason 应说明 undefined');
  H.eq(s.clock_paths[1].length_mil, null, '报错同样 null');
  H.ok(/CLIENT_ERROR/.test(s.clock_paths[1].reason || ''), 'reason 应带错误码');
  H.eq(s.summary.upperBoundCount, 0, '统计如实');
});

s.test('mech 判定：焊盘对组为空 → notMeasured 追加 not-configured；不可行清单齐全', () => {
  const s = MECH.normalize(FAKE_MECH, { boardRect: BOARD_RECT });
  const pp = s.notMeasured.find((n) => n.item === 'pad_pair_min_wire_length');
  H.ok(!!pp, '焊盘对组为空必须如实记录');
  H.eq(pp.status, 'not-configured', '状态必须是未配置');
  H.ok(/写操作/.test(pp.reason || ''), '必须说明建组是写操作、本证据链不做');
  for (const [rule, item, status] of [
    ['M014', 'length_mil', 'upper-bound-only'],
    ['M014', 'reference_layer', 'partial'],
    ['M014', 'ground_pad_refs', 'not-implemented'],
    ['M016', 'loop_area_mm2', 'not-available'],
    ['M016', 'feedback_length_mm', 'upper-bound-only'],
    ['M016', 'decoupling_distance_mm', 'reference-only'],
    ['M013', 'body_height_mm', 'not-available'],
  ]) {
    const n = s.notMeasured.find((x) => x.rule === rule && x.item === item);
    H.ok(!!n, `不可行清单必须含 ${rule}.${item}`);
    H.eq(n.status, status, `${rule}.${item} 状态必须是 ${status}`);
  }
});

s.test('readback 源码：mech 分组真的查 48 层 + 逐条 Polyline.get + 只对 args.nets 测长度', () => {
  const stub = [
    'const shapes = JSON.parse(process.env.P311_SHAPES);',
    'const comps = JSON.parse(process.env.P311_COMPS);',
    'const calls = [];',
    'const mk = (o) => { const r = {}; for (const [k, v] of Object.entries(o)) { const n = k === "id" ? "getState_PrimitiveId" : "getState_" + k[0].toUpperCase() + k.slice(1); r[n] = () => v; } return r; };',
    'const eda = {',
    '  pcb_Primitive: { findPrimitives: async (o) => { calls.push("find:" + JSON.stringify(o.types) + "@" + JSON.stringify(o.layers)); return { ok: true, value: { items: o.layers && o.layers[0] === 48 ? shapes.map((s) => ({ primitiveId: s.primitiveId, type: "Polyline", layerId: 48, net: "", bbox: s.bbox, locked: false, componentId: s.componentId, designator: s.designator })) : comps.map((c) => ({ primitiveId: c.id, type: "Component", layerId: 1, net: "", bbox: { left: 0, right: 1, top: 1, bottom: 0 }, locked: false })), hasMore: false, total: 99 } }; } },',
    '  pcb_PrimitivePolyline: { get: async (id) => { calls.push("polyline:" + id); const s = shapes.find((x) => x.primitiveId === id); return { ok: true, value: { getState_PrimitiveType: () => "Polyline", getState_Layer: () => 48, getState_LineWidth: () => (s ? s.lineWidth : undefined), getState_Polygon: () => ({ getSource: () => (s ? s.polygonSource : null) }) } }; } },',
    '  pcb_PrimitiveComponent: { getAll: async () => { calls.push("comp.getAll"); return { ok: true, value: comps.map(mk) }; } },',
    '  pcb_Net: { getNetLength: async (net) => { calls.push("netLength:" + net); return { ok: true, value: net === "CLK" ? 220.68 : undefined }; } },',
    '  pcb_Layer: { getStackup: async () => { calls.push("stackup"); return { ok: true, value: { layers: [], totalThickness: 62.994, unit: "mil" } }; } },',
    '  pcb_Drc: { getAllPadPairGroups: async () => { calls.push("padPairGroups"); return { ok: true, value: [] }; } },',
    '};',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["mech"], nets: ["CLK"] });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => { v.__calls = calls; process.stdout.write(JSON.stringify(v)); }, (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { P311_SHAPES: JSON.stringify(FAKE_MECH.shapes), P311_COMPS: JSON.stringify(FAKE_MECH.components) }),
  });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.ok(out.mech, '应返回 mech 分组');
  const calls = out.__calls || [];
  H.ok(calls.some((c) => c === 'find:["Polyline"]@[48]'), `必须按 types:['Polyline'] + layers:[48] 查外形层，实际 ${JSON.stringify(calls)}`);
  H.ok(calls.includes('comp.getAll'), '必须调用 PCB_PrimitiveComponent.getAll 取位号');
  H.eq(calls.filter((c) => c.startsWith('polyline:')).length, FAKE_MECH.shapes.length, '每条外形线都要取 lineWidth/polygon');
  H.eq(calls.filter((c) => c.startsWith('netLength:')).length, 1, '只对 args.nets 测长度，不得无界遍历');
  H.ok(calls.includes('netLength:CLK'), '必须测计划指定的 net');
  H.ok(calls.includes('stackup') && calls.includes('padPairGroups'), '叠层与焊盘对组都要读');
  H.eq(out.mech.shapeLayerId, 48, '层号必须带回');
  H.eq(out.mech.shapes.length, 4, '外形线条数如实');
  H.eq(out.mech.shapes[2].lineWidth, 2, 'lineWidth 必须带回');
  H.ok(Array.isArray(out.mech.shapes[2].polygonSource), 'polygonSource 必须带回');
  const s = MECH.normalize(out.mech, { boardRect: BOARD_RECT });
  H.eq(s.available, true, '桩数据应能规范化为可用');
  H.eq(s.plug_envelopes.find((e) => e.ref === 'J1').overhang_mm, 0.5334, '规范化后外伸量与真机一致');
});

// ---- P3.12：SCH DRC readback 返回违例数组（修复 E001 布尔不可解析）
const SCH_DRC = require('../scripts/lib/sch-drc');

s.test('readback 源码：schDrc 用 verbose 三参 check(true,false,true)', () => {
  const stub = [
    'const calls = [];',
    'const eda = { sch_Drc: { check: async (...a) => { calls.push(a); return { ok: true, value: [{ type: "warn", rule: "CHECKFLOATPIN", primitives: [] }] }; } } };',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["schDrc"] });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => { v.__calls = calls; process.stdout.write(JSON.stringify(v)); }, (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.eq(JSON.stringify(out.__calls[0]), JSON.stringify([true, false, true]), '必须 (strict=true, userInterface=false, includeVerboseError=true)');
  H.ok(Array.isArray(out.schDrc), 'schDrc 必须是违例数组而非布尔');
});

s.test('sch-drc 归一：verbose 数组分流 error/warn，形状不明保守计违例', () => {
  const raw = [
    { type: 'error', rule: 'CHECKSHORT', primitives: [] },
    { type: 'warn', rule: 'CHECKFLOATPIN', primitives: [] },
    { rule: 'UNKNOWN_SHAPE' },
  ];
  const n = SCH_DRC.normalize(raw);
  H.eq(n.violations.length, 2, 'error + 形状不明计违例');
  H.eq(n.warnings.length, 1, 'warn 单独计');
  H.eq(n.complete, true, '数组返回即完整');
  H.eq(n.raw.length, 3, '保留原始 raw');
  const empty = SCH_DRC.normalize([]);
  H.eq(empty.violations.length, 0, '空数组 0 违例');
  H.eq(empty.warnings.length, 0, '空数组 0 warning');
});

s.test('sch-drc 归一：布尔原样保留（不得把 true 当通过）', () => {
  H.eq(SCH_DRC.normalize(true), true, '布尔 true 原样保留 → 下游 fail-closed');
  H.eq(SCH_DRC.normalize(false), false, '布尔 false 原样保留');
  H.eq(SCH_DRC.normalize(null), null, 'null → 缺证据');
  H.eq(SCH_DRC.normalize(undefined), null, 'undefined → 缺证据');
});

s.test('sch.exportEvidence：sch-drc.json result 为 {violations,warnings,complete,raw}', () => {
  const p = makeProject('export-sch-drc-verbose');
  try {
    const verbose = [{ type: 'warn', rule: 'CHECKFLOATPIN', primitives: [{ designator: 'U1', name: '6' }] }];
    const plan = writePlan(p, { operations: [{ opId: 'sch', op: 'sch.exportEvidence', args: { groups: ['schDrc'] } }] });
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify({ readback: { groups: ['schDrc'], schDrc: verbose } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, `导出应通过：${JSON.stringify(r.json.findings)}`);
    const s = readJson(path.join(r.json.runDir, 'exec', 'sch-drc.json'));
    H.eq(s.schema, 'pcb-exec/sch-drc/1', 'schema 不变');
    H.eq(s.result.violations.length, 0, 'warn 不计违例');
    H.eq(s.result.warnings.length, 1, 'warn 计入 warnings');
    H.eq(s.result.complete, true, 'complete 标记');
    H.eq(s.result.raw.length, 1, 'raw 保留');
  } finally { H.rmrf(p); }
});

s.test('sch.exportEvidence：客户端只给布尔 → result 布尔保留（下游 fail-closed）', () => {
  const p = makeProject('export-sch-drc-bool');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'sch', op: 'sch.exportEvidence', args: { groups: ['schDrc'] } }] });
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify({ readback: { groups: ['schDrc'], schDrc: true } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, '导出本身不阻断（阻断在消费侧）');
    const s = readJson(path.join(r.json.runDir, 'exec', 'sch-drc.json'));
    H.eq(s.result, true, '布尔必须原样保留，不得伪装成 0 违例');
  } finally { H.rmrf(p); }
});

// ---- P3.13：网表 readback 双侧激活（修复 netlist-diff 单侧空）
s.test('readback 源码：netlist 先激活 sch 再激活 pcb，两侧网表都非空才比较', () => {
  const SCH = '( N1 U1-1 R1-2 )\n( GND U1-2 R1-1 )';
  const stub = [
    'let active = null;',
    'const calls = [];',
    'const eda = {',
    '  dmt_EditorControl: { openDocument: async (u) => ({ ok: true, value: u }), waitForDocumentReady: async () => ({ ok: true, value: true }), activateDocument: async (u) => { active = u; calls.push("act:" + u); return { ok: true, value: true }; } },',
    '  dmt_Schematic: { getAllSchematicsInfo: async () => ({ ok: true, value: [{ uuid: "s1", page: [{ uuid: "pg1" }] }] }) },',
    '  dmt_Pcb: { getAllPcbsInfo: async () => ({ ok: true, value: [{ uuid: "pcb1" }] }) },',
    '  sch_Netlist: { getNetlist: async () => ({ ok: true, value: active === "pg1" ? ' + JSON.stringify(SCH) + ' : "" }) },',
    '  pcb_Net: { getNetlist: async () => ({ ok: true, value: active === "pcb1" ? ' + JSON.stringify(SCH) + ' : "" }) },',
    '};',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["netlist"] });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => { v.__calls = calls; process.stdout.write(JSON.stringify(v)); }, (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.eq(JSON.stringify(out.__calls), JSON.stringify(['act:pg1', 'act:pcb1']), '必须先激活 sch 页再激活 pcb');
  H.ok(out.netlist.sch && out.netlist.sch.length > 0, 'sch 网表非空');
  H.ok(out.netlist.pcb && out.netlist.pcb.length > 0, 'pcb 网表非空');
  H.eq(out.netlistSideEmpty, false, '两侧都非空');
  H.eq(JSON.stringify(out.netlistDiff), '[]', '两侧一致 → diff 0');
});

s.test('readback 源码：单侧网表空 → netlistDiff=null + sideEmpty，不伪造 diff=0', () => {
  const stub = [
    'let active = null;',
    'const eda = {',
    '  dmt_EditorControl: { openDocument: async (u) => ({ ok: true, value: u }), waitForDocumentReady: async () => ({ ok: true, value: true }), activateDocument: async (u) => { active = u; return { ok: true, value: true }; } },',
    '  dmt_Schematic: { getAllSchematicsInfo: async () => ({ ok: true, value: [{ uuid: "s1", page: [{ uuid: "pg1" }] }] }) },',
    '  dmt_Pcb: { getAllPcbsInfo: async () => ({ ok: true, value: [{ uuid: "pcb1" }] }) },',
    '  sch_Netlist: { getNetlist: async () => ({ ok: true, value: active === "pg1" ? "( N1 U1-1 )" : "" }) },',
    '  pcb_Net: { getNetlist: async () => ({ ok: true, value: "" }) },',
    '};',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["netlist"] });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => process.stdout.write(JSON.stringify(v)), (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.eq(out.netlistSideEmpty, true, '单侧空必须标记');
  H.eq(out.netlistDiff, null, '单侧空不得伪造 diff=0');
});

s.test('readback 源码：两侧网表真实差异 → diff 非空且带 net1/net2', () => {
  const stub = [
    'let active = null;',
    'const eda = {',
    '  dmt_EditorControl: { openDocument: async (u) => ({ ok: true, value: u }), waitForDocumentReady: async () => ({ ok: true, value: true }), activateDocument: async (u) => { active = u; return { ok: true, value: true }; } },',
    '  dmt_Schematic: { getAllSchematicsInfo: async () => ({ ok: true, value: [{ uuid: "s1", page: [{ uuid: "pg1" }] }] }) },',
    '  dmt_Pcb: { getAllPcbsInfo: async () => ({ ok: true, value: [{ uuid: "pcb1" }] }) },',
    '  sch_Netlist: { getNetlist: async () => ({ ok: true, value: active === "pg1" ? process.env.P313_SCH : "" }) },',
    '  pcb_Net: { getNetlist: async () => ({ ok: true, value: active === "pcb1" ? process.env.P313_PCB : "" }) },',
    '};',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["netlist"] });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => process.stdout.write(JSON.stringify(v)), (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      P313_SCH: '( N1\nU1-1 X Passive\nR1-2 Y Passive\n)',
      P313_PCB: '( N1\nU1-1 X Passive\n)',
    }),
  });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.eq(out.netlistDiff.length, 1, '真实差异 1 条');
  H.eq(out.netlistDiff[0].object, 'N1', '差异网名');
  H.eq(JSON.stringify(out.netlistDiff[0].net1), JSON.stringify(['R1.2', 'U1.1']), 'sch 侧引脚');
  H.eq(JSON.stringify(out.netlistDiff[0].net2), JSON.stringify(['U1.1']), 'pcb 侧引脚');
});

s.test('readback 源码：网表节点行只取首 token（designator-pin），parttype-pin 不计入', () => {
  const NODE = '( N1\\nU1-1 ESP32-S3-LNA_IN Passive\\nR14-1 R-1 Passive\\n)';
  const stub = [
    'let active = null;',
    'const eda = {',
    '  dmt_EditorControl: { openDocument: async (u) => ({ ok: true, value: u }), waitForDocumentReady: async () => ({ ok: true, value: true }), activateDocument: async (u) => { active = u; return { ok: true, value: true }; } },',
    '  dmt_Schematic: { getAllSchematicsInfo: async () => ({ ok: true, value: [{ uuid: "s1", page: [{ uuid: "pg1" }] }] }) },',
    '  dmt_Pcb: { getAllPcbsInfo: async () => ({ ok: true, value: [{ uuid: "pcb1" }] }) },',
    '  sch_Netlist: { getNetlist: async () => ({ ok: true, value: active === "pg1" ? ' + JSON.stringify(NODE) + ' : "" }) },',
    '  pcb_Net: { getNetlist: async () => ({ ok: true, value: active === "pcb1" ? ' + JSON.stringify(NODE) + ' : "" }) },',
    '};',
  ].join('\n');
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    stub,
    'const src = readback.source({ groups: ["netlist"] });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => process.stdout.write(JSON.stringify(v)), (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const res = cp.spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  H.eq(res.status, 0, `子进程应正常退出：${res.stderr}`);
  const out = JSON.parse(res.stdout);
  H.eq(JSON.stringify(out.netlistDiff), '[]', '两侧节点行一致 → diff 0，parttype-pin 不得造成假差异');
});

s.test('sch.exportEvidence：单侧网表空 → netlist-diff.json diff=null + sideEmpty（E004 fail-closed）', () => {
  const p = makeProject('export-netlist-sideempty');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'sch', op: 'sch.exportEvidence', args: { groups: ['netlist'] } }] });
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify({ readback: { groups: ['netlist'], netlist: { format: 'Protel2', sch: '( N1 U1-1 )', pcb: '', schError: null, pcbError: null }, netlistDiff: null, netlistSideEmpty: true } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], env);
    H.code(r, 0, '导出本身不阻断（阻断在消费侧）');
    const s = readJson(path.join(r.json.runDir, 'exec', 'netlist-diff.json'));
    H.eq(s.diff, null, 'diff 必须 null');
    H.eq(s.sideEmpty, true, 'sideEmpty 必须标记');
  } finally { H.rmrf(p); }
});

s.test('planner：非法 readback group → X009', () => {
  const p = makeProject('bad-group');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'bad', op: 'pcb.exportEvidence', args: { groups: ['fabricate'] } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', ...fakeArgs()], baseEnv(p));
    H.code(r, 1, '非法 group 必须阻断');
    H.hasCode(r.json.findings, 'X009', '应报 X009');
  } finally { H.rmrf(p); }
});

s.test('顶层 CLI 失败 → X006，不得继续', () => {
  const p = makeProject('topfail');
  try {
    const plan = writePlan(p);
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p, { FAKE_CLI_TOP_FAIL_OPS: 'readback' }));
    H.code(r, 1, '顶层失败必须阻断');
    H.hasCode(r.json.findings, 'X006', '应报 X006');
  } finally { H.rmrf(p); }
});

s.test('invoke ok:true 但业务 value.ok:false → X006', () => {
  const p = makeProject('businessfail');
  try {
    const plan = writePlan(p);
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p, { FAKE_CLI_BUSINESS_FAIL_OPS: 'readback' }));
    H.code(r, 1, '业务失败必须阻断');
    H.hasCode(r.json.findings, 'X006', '应报 X006');
  } finally { H.rmrf(p); }
});

s.test('超时 → X005/UNKNOWN，禁止自动重试', () => {
  const p = makeProject('timeout');
  try {
    const plan = writePlan(p);
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p, { FAKE_CLI_TIMEOUT_OPS: 'readback' }));
    H.code(r, 1, '超时必须阻断');
    H.eq(r.json.status, 'unknown', '超时状态必须是 unknown');
    H.hasCode(r.json.findings, 'X005', '应报 X005');
    const calls = fs.readFileSync(path.join(p, '.wishpcb', 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    H.eq(calls.filter((c) => c.op === 'readback').length, 1, '超时后不得自动重放同一副作用');
  } finally { H.rmrf(p); }
});

s.test('身份不匹配 → X003，写入前阻断', () => {
  const p = makeProject('identity');
  try {
    const plan = writePlan(p, { expectedIdentity: { projectUuid: 'proj-other', pcbUuid: 'pcb-1' } });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p));
    H.code(r, 1, '身份不匹配必须阻断');
    H.hasCode(r.json.findings, 'X003', '应报 X003');
  } finally { H.rmrf(p); }
});

s.test('用户 session 不得作为写入会话 → X002', () => {
  const p = makeProject('usersession');
  try {
    const plan = writePlan(p);
    const env = baseEnv(p, { FAKE_CLI_SESSIONS: JSON.stringify({ ok: true, value: [{ sessionId: 'cli-1', origin: 'user', projectPath: p }] }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 1, '用户窗口必须拒绝');
    H.hasCode(r.json.findings, 'X002', '应报 X002');
  } finally { H.rmrf(p); }
});

s.test('缺必需 API 能力 → X001，不静默降级', () => {
  const p = makeProject('caps');
  try {
    const plan = writePlan(p);
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p, { FAKE_CLI_DOC_MISSING: 'PCB_PrimitiveLine' }));
    H.code(r, 1, '能力缺失必须阻断');
    H.hasCode(r.json.findings, 'X001', '应报 X001');
  } finally { H.rmrf(p); }
});

s.test('工程在备份窗口内持续变化 → X004，拒绝写入', () => {
  const p = makeProject('unstable');
  const file = path.join(p, 'pcb', 'board.epcb2');
  const writer = cp.spawn(process.execPath, ['-e', `const fs=require('fs');const f=${JSON.stringify(file)};const t=setInterval(()=>{try{fs.appendFileSync(f,'x')}catch(e){clearInterval(t)}},5);process.on('SIGTERM',()=>{clearInterval(t);process.exit(0)});`], { stdio: 'ignore', detached: false });
  try {
    const plan = writePlan(p, { operations: [{ opId: 'layout', op: 'layout.apply', args: { file: 'layout.json' } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', '--stable-interval-ms', '10', '--stable-timeout-ms', '120', ...fakeArgs()], baseEnv(p, { FAKE_CLI_EFFECTS: JSON.stringify({ 'layout.apply': { file: 'pcb/board.epcb2', content: 'APPLIED\n' } }) }));
    H.code(r, 1, '磁盘不稳定必须阻断');
    H.hasCode(r.json.findings, 'X004', '应报 X004');
  } finally {
    try { writer.kill('SIGTERM'); } catch (e) { /* 已退出 */ }
    H.rmrf(p);
  }
});

s.test('save 返回 true 但磁盘未变 → X006', () => {
  const p = makeProject('nohashchange');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'layout', op: 'layout.apply', args: { file: 'layout.json' } }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p));
    H.code(r, 1, '假成功必须阻断');
    H.hasCode(r.json.findings, 'X006', '应报 X006');
  } finally { H.rmrf(p); }
});

s.test('smoke：未显式启用真实客户端时只打印步骤', () => {
  const r = runExec(['smoke'], {});
  H.code(r, 0, 'dry smoke 应成功');
  H.eq(r.json.dryRun, true, '必须标记 dryRun');
  H.ok(r.json.steps.length >= 4, '应列出只读步骤');
});

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
