'use strict';
/**
 * exec.js — pcb-exec 唯一入口。
 *
 * 本 skill 不判断 PCB 是否正确，只负责“安全地做并取证”。
 * 所有原生写入都必须经过白名单操作计划、身份守卫、可验证备份、读回和证据哈希。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const bridgeLib = require('./lib/bridge');
const capabilities = require('./lib/capabilities');
const evidence = require('./lib/evidence');
const identity = require('./lib/identity');
const backup = require('./lib/backup');
const planner = require('./lib/planner');
const guarded = require('./lib/guarded-invoke');

function parseArgv(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (['json', 'allow-write', 'allow-real-client', 'headless'].includes(key)) {
      opts[key] = true;
    } else if (key === 'cli-arg' || key === 'detector-arg') {
      opts[key] = opts[key] || [];
      opts[key].push(next);
      i += 1;
    } else {
      opts[key] = next === undefined || next.startsWith('--') ? true : next;
      if (opts[key] !== true) i += 1;
    }
  }
  return opts;
}

function out(data, asJson) {
  if (asJson) console.log(JSON.stringify(data, null, 2));
  else console.log(data.text || JSON.stringify(data, null, 2));
}

function fail(code, msg, fix) {
  return { ok: false, findings: [{ code, level: 'error', msg, fix }] };
}

function normalizeSessions(value) {
  const list = Array.isArray(value) ? value : ((value && (value.sessions || value.value)) || []);
  return list.map((s) => ({
    sessionId: s.sessionId || s.id || s.session || null,
    origin: s.origin || s.source || null,
    projectPath: s.projectPath || s.project || s.path || null,
    title: s.title || s.windowTitle || null,
    raw: s,
  }));
}

function bridgeFromOpts(opts) {
  const installation = bridgeLib.detectInstallation({
    cli: opts.cli || null,
    cliArgs: opts['cli-arg'] || [],
    detector: opts.detector || null,
    detectorArgs: opts['detector-arg'] || [],
  });
  return bridgeLib.createBridge({
    installation,
    cli: opts.cli || installation.executable,
    cliArgs: opts['cli-arg'] || [],
    timeoutMs: opts['timeout-ms'] ? Number(opts['timeout-ms']) : 120000,
  });
}

function chooseSession(bridge, opts, projectRoot) {
  const sessions = normalizeSessions(bridge.listSessions());
  if (opts.session) {
    const found = sessions.find((s) => s.sessionId === opts.session);
    if (!found) return { ok: false, ...fail('X002', `找不到 session ${opts.session}`, '运行 session list 后选择有效会话') };
    if (found.origin !== 'cli') return { ok: false, ...fail('X002', '不能把用户打开的窗口当作 pcb-exec 自有写入会话', '用 exec 自己的 headless 会话，或让用户显式关闭该窗口') };
    return { ok: true, session: found.sessionId, sessions };
  }
  const root = projectRoot ? path.resolve(projectRoot) : null;
  const match = sessions.find((s) => s.origin === 'cli' && (!root || !s.projectPath || path.resolve(s.projectPath) === root || path.resolve(s.projectPath).startsWith(root + path.sep)));
  if (!match) return { ok: false, ...fail('X002', '没有匹配的 CLI 自有会话', '先用 exec smoke/open 创建 headless 会话，或传 --session') };
  return { ok: true, session: match.sessionId, sessions };
}

function cmdDetect(opts) {
  try {
    const installation = bridgeLib.detectInstallation({
      cli: opts.cli || null,
      cliArgs: opts['cli-arg'] || [],
      detector: opts.detector || null,
      detectorArgs: opts['detector-arg'] || [],
    });
    return { ok: true, findings: [], installation };
  } catch (e) {
    return { ok: false, findings: [{ code: e.code || 'X001', level: 'error', msg: e.message, fix: '不代下载、不代安装；让用户处理客户端后重跑' }], installation: null };
  }
}

function cmdSnapshot(opts) {
  try {
    const bridge = bridgeFromOpts(opts);
    if (!opts.session) return { ok: false, findings: [{ code: 'X002', level: 'error', msg: '缺少 --session', fix: '传 --session <id>' }] };
    const value = identity.snapshot({ bridge, session: opts.session, timeoutMs: opts['timeout-ms'] ? Number(opts['timeout-ms']) : 60000 });
    return { ok: true, findings: [], identity: value };
  } catch (e) {
    return { ok: false, findings: [{ code: e.code || 'X001', level: 'error', msg: e.message, fix: '检查 CLI 与会话状态' }] };
  }
}

async function cmdRun(opts) {
  if (!opts.plan) return fail('X009', '缺少 --plan', '传操作计划 JSON');
  const loaded = planner.load(opts.plan, { projectRoot: opts.project });
  if (!loaded.ok) return { ok: false, findings: loaded.findings, plan: loaded };

  const projectRoot = path.resolve(opts.project || loaded.projectRoot || '.');
  const allowWrite = !!opts['allow-write'];
  const ops = loaded.data.operations || [];
  const hasWrite = ops.some((op) => planner.effectOf(loaded.data, op) === 'write');

  if (!allowWrite) {
    return {
      ok: true,
      dryRun: true,
      findings: [],
      projectRoot,
      plan: { path: loaded.path, sha256: loaded.sha256, operations: ops.map((o) => ({ opId: o.opId, op: o.op, effect: planner.effectOf(loaded.data, o) })) },
      note: hasWrite ? '计划含写操作；未传 --allow-write，未启动客户端，也未写工程' : '只读计划已通过白名单校验',
    };
  }

  const startedAt = new Date().toISOString();
  const stableWait = {
    intervalMs: opts['stable-interval-ms'] ? Number(opts['stable-interval-ms']) : 120,
    timeoutMs: opts['stable-timeout-ms'] ? Number(opts['stable-timeout-ms']) : 3000,
  };
  const run = evidence.resolveRunDir(projectRoot, opts.out);
  const findings = [];
  let status = 'failed';
  let bridge = null;
  let installation = null;
  let caps = null;
  let session = null;
  let snapshot = null;
  let backupResult = null;

  try {
    evidence.writeEvidence(run.runDir, 'plan.json', loaded.data);
    installation = bridgeLib.detectInstallation({ cli: opts.cli || null, cliArgs: opts['cli-arg'] || [], detector: opts.detector || null, detectorArgs: opts['detector-arg'] || [] });
    bridge = bridgeLib.createBridge({ installation, cli: opts.cli || installation.executable, cliArgs: opts['cli-arg'] || [], timeoutMs: opts['timeout-ms'] ? Number(opts['timeout-ms']) : 120000 });

    const doctor = bridge.doctor();
    const mode = bridge.mode();
    const chosen = chooseSession(bridge, opts, projectRoot);
    findings.push(...chosen.findings || []);
    if (!chosen.ok) throw Object.assign(new Error(chosen.findings[0].msg), { code: 'X002' });
    session = chosen.session;

    snapshot = identity.snapshot({ bridge, session, timeoutMs: 60000 });
    const disk = identity.diskIdentity(projectRoot);
    const verify = identity.verify(snapshot, loaded.data.expectedIdentity, disk);
    findings.push(...verify.findings);
    if (!verify.ok) throw Object.assign(new Error('身份校验失败'), { code: 'X003' });

    evidence.writeEvidence(run.runDir, 'exec/session.json', {
      schema: 'pcb-exec/session/1',
      cli: { distribution: installation.distribution, executable: installation.executable, version: installation.version, buildId: installation.buildId },
      doctor,
      mode,
      sessionId: session,
      sessions: chosen.sessions,
      identity: snapshot,
      diskSha256: disk.sha256,
    });

    caps = capabilities.collect(bridge);
    evidence.writeEvidence(run.runDir, 'exec/capabilities.json', caps);
    findings.push(...capabilities.findingsFrom(caps));
    if (!caps.ok) throw Object.assign(new Error('能力协商失败'), { code: 'X001' });

    if (hasWrite) {
      backupResult = await backup.create({ runDir: run.runDir, projectRoot, bridge, session, identity: snapshot, capabilities: caps, timeoutMs: 60000, backupWait: stableWait });
      findings.push(...backupResult.findings);
      if (!backupResult.ok) throw Object.assign(new Error('备份失败'), { code: 'X004' });
    }

    const ctx = {
      bridge,
      session,
      projectRoot,
      runDir: run.runDir,
      identity: snapshot,
      capabilities: caps,
      backup: backupResult,
      allowWrite,
      plan: loaded,
      timeoutMs: opts['timeout-ms'] ? Number(opts['timeout-ms']) : 120000,
      activated: new Map(),
      invocations: [],
      stableWait,
    };
    const result = await guarded.executePlan(ctx);
    findings.push(...result.findings);
    status = result.status;
  } catch (e) {
    status = e.code === 'X005' ? 'unknown' : 'failed';
    if (!findings.some((f) => f.code === (e.code || 'X006'))) {
      findings.push({ code: e.code || 'X006', level: 'error', msg: e.message, fix: '查看 exec/session.json、exec/capabilities.json 与 operations.jsonl' });
    }
  }

  const manifestResult = evidence.finalizeManifest({
    runDir: run.runDir,
    runId: run.runId,
    projectRoot,
    profile: 'native-v2',
    strategy: loaded.data.strategy || 'manual-assisted',
    status,
    startedAt,
    plan: loaded,
    installation,
    session,
    identity: snapshot,
    capabilities: caps,
    findings,
  });
  evidence.updateCurrent(projectRoot, manifestResult, { profile: 'native-v2', status, managedByProject: run.managedByProject });

  return {
    ok: status === 'passed' || status === 'dry-run',
    status,
    runId: run.runId,
    runDir: run.runDir,
    manifest: manifestResult.manifestPath,
    manifestSha256: manifestResult.manifestSha256,
    findings,
  };
}

function cmdSmoke(opts) {
  const steps = [
    'detect CLI（只读）',
    'doctor 探活（只读）',
    'mode query（只读）',
    'session list（只读）',
  ];
  if (!opts['allow-real-client']) {
    return { ok: true, dryRun: true, steps, note: '未传 --allow-real-client；不会启动客户端，也不会写任何工程' };
  }
  if (opts['allow-write']) {
    steps.push('open headless 自有会话', '创建并删除临时测试 PCB', '读回身份', 'close --destroy 自有会话');
  }
  try {
    const bridge = bridgeFromOpts(opts);
    const doctor = bridge.doctor();
    const mode = bridge.mode();
    const sessions = normalizeSessions(bridge.listSessions());
    const result = { ok: true, installation: bridge.installation, doctor, mode, sessions, steps };
    if (!opts['allow-write']) return result;

    const project = opts.project ? path.resolve(opts.project) : null;
    const tmpRoot = fs.realpathSync(os.tmpdir());
    if (!project || !project.startsWith(tmpRoot)) {
      return { ok: false, findings: [{ code: 'X002', level: 'error', msg: '真实写冒烟只允许系统临时目录内的合成工程', fix: `--project 必须位于 ${tmpRoot}` }] };
    }
    const open = bridgeLib.spawn(bridge.cli, [...bridge.cliArgs, 'open', '--path', project, '--headless'], { timeoutMs: 120000 });
    const opened = bridgeLib.tryParseJson(open.stdout);
    if (!opened || opened.ok !== true || !opened.value || !opened.value.sessionId) {
      return { ok: false, findings: [{ code: 'X001', level: 'error', msg: '无法打开临时合成工程', fix: '检查工程是否有效' }] };
    }
    const session = opened.value.sessionId;
    try {
      const snap = identity.snapshot({ bridge, session, timeoutMs: 60000 });
      const create = bridge.invoke(session, `/* op:smoke.write */\ntry{const uuid=await eda.dmt_Pcb.createPcb();await eda.dmt_Project.waitForReady();const deleted=await eda.dmt_Pcb.deletePcb(uuid);return {ok:true,value:{created:uuid,deleted}};}catch(e){return {ok:false,error:{code:e.code||e.name,message:String(e&&e.message||e)}};}`, { operation: 'smoke.write', timeoutMs: 120000 });
      bridge.closeOwnSession(session, { destroy: true });
      return { ...result, session, snapshot: snap, write: create };
    } catch (e) {
      try { bridge.closeOwnSession(session, { destroy: true }); } catch (_) { /* 自有会话清理失败要如实报告 */ }
      return { ok: false, findings: [{ code: e.code || 'X006', level: 'error', msg: e.message, fix: '查看客户端状态；不要重放未知副作用' }] };
    }
  } catch (e) {
    return { ok: false, findings: [{ code: e.code || 'X001', level: 'error', msg: e.message, fix: '先用 detect/doctor 排查 CLI' }] };
  }
}

function help() {
  return {
    ok: true,
    text: `pcb-exec — 原生 EDA CLI 安全执行层

命令：
  detect    [--cli <exe> --cli-arg <arg>...] [--detector <cmd> --detector-arg <arg>...]
  snapshot  --session <id> [--cli ...]
  run       --plan <operation-plan.json> --project <root> [--out <run-dir>] [--session <id>] [--allow-write] [--cli ...]
  smoke     [--allow-real-client] [--allow-write] [--project <tmp-synthetic-project>] [--cli ...]

铁律：
  - run 是唯一写工程入口，只接受白名单操作计划。
  - 没有 --allow-write 时只做 dry-run，不启动客户端写路径。
  - invoke 超时进入 UNKNOWN，禁止自动重放副作用。
  - 只关闭 CLI 自有会话，永不关闭用户窗口。`,
  };
}

async function main() {
  const opts = parseArgv(process.argv.slice(2));
  const cmd = opts._[0];
  let result;
  if (cmd === 'detect') result = cmdDetect(opts);
  else if (cmd === 'snapshot') result = cmdSnapshot(opts);
  else if (cmd === 'run') result = await cmdRun(opts);
  else if (cmd === 'smoke') result = cmdSmoke(opts);
  else result = help();

  if (cmd === 'help' || !cmd) console.log(result.text || JSON.stringify(result, null, 2));
  else console.log(JSON.stringify(result, null, 2));
  process.exit(result && result.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => {
    console.log(JSON.stringify({ ok: false, findings: [{ code: e.code || 'X006', level: 'error', msg: e.message, fix: '未预期异常' }] }, null, 2));
    process.exit(1);
  });
}

module.exports = { parseArgv, cmdDetect, cmdRun, cmdSmoke, normalizeSessions };
