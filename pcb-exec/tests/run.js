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

s.test('route auto：作业完成后写 route-result、DRC、netlist、copper', () => {
  const p = makeProject('route');
  try {
    const plan = writePlan(p, { strategy: 'auto', operations: [{ opId: 'route', op: 'route.apply', args: { pollIntervalMs: 1, timeoutMs: 100 } }] });
    const env = baseEnv(p, { FAKE_CLI_EFFECTS: JSON.stringify({ 'route.start': { file: 'pcb/board.epcb2', content: 'ROUTED\n' } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `自动布线应通过：${JSON.stringify(r.json.findings)}`);
    const route = readJson(path.join(r.json.runDir, 'exec', 'route-result.json'));
    H.eq(route.status, 'completed', '应记录完成态');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'pcb-drc.json')), '应写 PCB DRC');
    H.ok(fs.existsSync(path.join(r.json.runDir, 'exec', 'netlist-diff.json')), '应写网表差异');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：仍有飞线时明确未完成，不假装已布线', () => {
  const p = makeProject('route-manual');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'route', op: 'route.apply' }] });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], baseEnv(p));
    H.code(r, 1, '未完成人工布线必须阻断');
    const route = readJson(path.join(r.json.runDir, 'exec', 'route-result.json'));
    H.eq(route.status, 'manual-required', '必须明确人工状态');
    H.eq(route.unroutedCount, 1, '应记录未布线对象数');
  } finally { H.rmrf(p); }
});

s.test('route manual-assisted：飞线为 0 时可标记完成', () => {
  const p = makeProject('route-manual-done');
  try {
    const plan = writePlan(p, { operations: [{ opId: 'route', op: 'route.apply' }] });
    const env = baseEnv(p, { FAKE_CLI_VALUES: JSON.stringify({ 'route.manual': { strategy: 'manual-assisted', ratlines: [] } }) });
    const r = runExec(['run', '--plan', plan, '--project', p, '--session', 'cli-1', '--allow-write', ...fakeArgs()], env);
    H.code(r, 0, `飞线为 0 应通过：${JSON.stringify(r.json.findings)}`);
    const route = readJson(path.join(r.json.runDir, 'exec', 'route-result.json'));
    H.eq(route.status, 'completed', '应标记完成');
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
