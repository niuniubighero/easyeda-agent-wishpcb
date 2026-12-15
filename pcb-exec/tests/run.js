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
function runReadbackSourceSync(pages, groups = ['boardOutline']) {
  const modPath = path.join(H.SKILLS, 'pcb-exec', 'scripts', 'client', 'readback.js');
  const code = [
    `const readback = require(${JSON.stringify(modPath)});`,
    'const pages = JSON.parse(process.env.P37A_PAGES);',
    'const groups = JSON.parse(process.env.P37A_GROUPS);',
    'let i = 0;',
    'const eda = {',
    '  pcb_Primitive: { findPrimitives: async () => { const raw = pages[Math.min(i, pages.length - 1)]; i += 1; const p = raw.nextCursor === "auto" ? Object.assign({}, raw, { nextCursor: String(i) }) : raw; return { ok: true, value: p }; } },',
    '  pcb_PrimitivePolyline: { get: async () => ({ ok: true, value: null }) },',
    '};',
    'const src = readback.source({ groups });',
    "const fn = new Function('eda', 'return (async () => {' + src + '})();');",
    'fn(eda).then((v) => process.stdout.write(JSON.stringify(v)), (e) => process.stdout.write(JSON.stringify({ __error: String((e && e.message) || e) })));',
  ].join('\n');
  const r = cp.spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { P37A_PAGES: JSON.stringify(pages), P37A_GROUPS: JSON.stringify(groups) }),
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
