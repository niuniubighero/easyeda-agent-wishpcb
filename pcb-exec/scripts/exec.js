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
const clientSmoke = require('./client/smoke');
const clientDocument = require('./client/document');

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

function findEprj3Index(projectPath) {
  const st = fs.statSync(projectPath);
  if (st.isFile()) {
    if (!/\.eprj3$/i.test(projectPath)) throw new Error('--project 指向的文件不是 .eprj3 索引');
    return projectPath;
  }
  if (!st.isDirectory()) throw new Error('--project 必须是 .eprj3 文件或工程目录');
  const hits = fs.readdirSync(projectPath).filter((f) => /\.eprj3$/i.test(f));
  if (hits.length !== 1) throw new Error(`临时工程目录内应恰好有 1 个 .eprj3 索引，实际 ${hits.length} 个`);
  return path.join(projectPath, hits[0]);
}

function treeDiff(before, after) {
  const b = new Map(before.files.map((f) => [f.path, f.sha256]));
  const a = new Map(after.files.map((f) => [f.path, f.sha256]));
  const added = [...a.keys()].filter((p) => !b.has(p));
  const removed = [...b.keys()].filter((p) => !a.has(p));
  const changed = [...a.keys()].filter((p) => b.has(p) && b.get(p) !== a.get(p));
  return { added, removed, changed };
}

async function cmdSmoke(opts) {
  const plannedSteps = [
    'detect CLI（只读）',
    'doctor 探活（只读）',
    'mode query（只读）',
    'session list（只读）',
  ];
  if (!opts['allow-real-client']) {
    return { ok: true, dryRun: true, steps: plannedSteps, note: '未传 --allow-real-client；不会启动客户端，也不会写任何工程' };
  }
  if (opts['allow-write']) {
    plannedSteps.push('校验临时合成 .eprj3', 'open headless 自有会话', 'snapshot/project-tree poll', 'activate baseline PCB', 'create test PCB', 'activate/save test PCB', 'disk readback save', 'delete test PCB', 'disk readback delete', 'close own session', 'cleanup temp project');
  }

  const stepLog = [];
  const step = (name, status, details = {}) => {
    stepLog.push({ name, status, ...details });
    return status === 'passed';
  };
  const fail = (code, msg, fix) => ({ code, level: 'error', msg, fix });

  try {
    const bridge = bridgeFromOpts(opts);
    const doctor = bridge.doctor();
    const mode = bridge.mode();
    const sessionsBefore = normalizeSessions(bridge.listSessions());
    const base = { installation: bridge.installation, doctor, mode, sessionsBefore, plannedSteps, steps: stepLog };
    if (!doctor || doctor.connected !== true) {
      return { ...base, ok: false, findings: [fail('X001', 'doctor.connected 不为 true，客户端/bridge 未连接', '请让用户打开 JLCEDA Pro / 嘉立创 EDA Pro 后重试；不得自行启动或写入')] };
    }
    if (!opts['allow-write']) return { ...base, ok: true, findings: [] };

    const tmpRoot = fs.realpathSync(os.tmpdir());
    const requested = opts.project ? path.resolve(opts.project) : null;
    if (!requested) return { ...base, ok: false, findings: [fail('X002', '真实写冒烟缺少 --project', '传入系统临时目录内的合成 .eprj3 工程')] };
    let projectDir = requested;
    let indexFile = null;
    try {
      projectDir = fs.realpathSync(requested);
      indexFile = findEprj3Index(projectDir);
    } catch (e) {
      return { ...base, ok: false, findings: [fail('X002', `临时工程校验失败：${e.message}`, '只允许系统临时目录下新建的最小合成 .eprj3 工程')] };
    }
    if (!projectDir.startsWith(tmpRoot + path.sep)) {
      return { ...base, ok: false, findings: [fail('X002', '真实写冒烟只允许系统临时目录内的合成工程', `--project 必须位于 ${tmpRoot}`)] };
    }
    step('validate-temp-project', 'passed', { projectDir, indexFile });

    let session = null;
    let testPcbUuid = null;
    let failure = null;
    let unknown = false;
    const beforeTree = evidence.hashTree(projectDir);
    let afterSaveTree = null;
    let afterDeleteTree = null;
    let saveDiff = null;
    let deleteDiff = null;

    try {
      const open = bridgeLib.spawn(bridge.cli, [...bridge.cliArgs, 'open', '--path', indexFile, '--headless', 'true'], { timeoutMs: 120000 });
      const opened = bridgeLib.tryParseJson(open.stdout);
      const sessionId = opened && opened.ok && opened.value ? (opened.value.sessionId || opened.value.id || opened.value) : null;
      if (!opened || opened.ok !== true || !sessionId) {
        failure = fail('X001', `无法 headless 打开临时合成工程：${(opened && opened.error && opened.error.message) || open.stderr || '未知错误'}`, '检查 .eprj3 是否有效');
        step('open-headless', 'failed', { stdout: opened, stderr: open.stderr });
      } else {
        session = sessionId;
        step('open-headless', 'passed', { session, value: opened.value });
        await new Promise((resolve) => setTimeout(resolve, 1200));

        const snapRes = bridge.invoke(session, clientSmoke.snapshotSource({ projectPath: indexFile, timeoutMs: 60000, attempts: 40, intervalMs: 750 }), { operation: 'smoke.snapshot', timeoutMs: 120000 });
        if (!snapRes.ok) {
          unknown = snapRes.timeout === true;
          failure = fail(snapRes.code || 'X006', `smoke snapshot 失败：${snapRes.message}`, unknown ? '超时状态未知；snapshot 为只读操作，修复后可重新执行，不得重放写副作用' : '检查 headless 工程是否就绪');
          step('snapshot', unknown ? 'unknown' : 'failed', { result: snapRes });
        } else {
          step('snapshot', 'passed', snapRes.value);
          const pcbs = snapRes.value && Array.isArray(snapRes.value.pcbs) ? snapRes.value.pcbs : [];
          const baselinePcbUuid = pcbs.length ? pcbs[0].uuid : null;
          if (baselinePcbUuid) {
            const act = bridge.invoke(session, clientDocument.source({ uuid: baselinePcbUuid }), { operation: 'smoke.activateBaseline', timeoutMs: 90000 });
            if (!act.ok) {
              unknown = act.timeout === true;
              failure = fail(act.code || 'X006', `激活基准 PCB 失败：${act.message}`, 'headless 工程可能尚未建立焦点；不要继续写操作');
              step('activate-baseline', unknown ? 'unknown' : 'failed', { baselinePcbUuid, result: act });
            } else {
              step('activate-baseline', 'passed', { baselinePcbUuid, value: act.value });
            }
          } else {
            failure = fail('X006', '合成工程加载后未发现基准 PCB', '检查 init.js 是否生成了 PCB 文档');
            step('activate-baseline', 'failed', { reason: 'no PCB in snapshot' });
          }
        }

        if (!failure) {
        const create = bridge.invoke(session, clientSmoke.createSource({ projectPath: indexFile, timeoutMs: 60000 }), { operation: 'smoke.createPcb', timeoutMs: 120000 });
        if (!create.ok) {
          unknown = create.timeout === true;
          failure = fail(create.code || 'X006', `创建测试 PCB 失败：${create.message}`, unknown ? '超时状态未知，不得自动重试副作用' : '检查客户端 API 返回');
          step('create-test-pcb', unknown ? 'unknown' : 'failed', { result: create });
        } else {
          testPcbUuid = create.value && create.value.uuid;
          step('create-test-pcb', 'passed', create.value);

          const save = bridge.invoke(session, clientSmoke.saveSource({ uuid: testPcbUuid }), { operation: 'smoke.savePcb', timeoutMs: 120000 });
          if (!save.ok) {
            unknown = save.timeout === true;
            failure = fail(save.code || 'X006', `保存测试 PCB 失败：${save.message}`, unknown ? '超时状态未知，不得自动重试副作用' : '检查激活/保存 API 返回');
            step('save-test-pcb', unknown ? 'unknown' : 'failed', { result: save });
          } else {
            step('save-test-pcb', 'passed', save.value);
            const stableSave = await backup.waitForStableDiskAsync(projectDir, { intervalMs: 100, timeoutMs: 5000 });
            afterSaveTree = stableSave.hash;
            saveDiff = treeDiff(beforeTree, afterSaveTree);
            if (!stableSave.ok) {
              failure = fail('X004', '保存后工程目录未在限定时间内稳定', '保留当前状态并人工确认客户端落盘');
              step('disk-readback-save', 'failed', { stable: false, saveDiff });
            } else if (!saveDiff.added.length && !saveDiff.changed.length) {
              failure = fail('X006', '客户端 save 返回成功但磁盘哈希未变化', 'save=true 不等于落盘；检查 .eprj3 同步与文件权限');
              step('disk-readback-save', 'failed', { saveDiff });
            } else {
              step('disk-readback-save', 'passed', { stable: true, saveDiff, beforeSha256: beforeTree.sha256, afterSha256: afterSaveTree.sha256 });
            }
          }
        }

        if (testPcbUuid && !failure) {
          const del = bridge.invoke(session, clientSmoke.deleteSource({ uuid: testPcbUuid, projectPath: indexFile, timeoutMs: 60000 }), { operation: 'smoke.deletePcb', timeoutMs: 120000 });
          if (!del.ok) {
            unknown = del.timeout === true;
            failure = fail(del.code || 'X006', `删除测试 PCB 失败：${del.message}`, unknown ? '超时状态未知，不得自动重试副作用' : '检查 deletePcb/getPcbInfo 返回');
            step('delete-test-pcb', unknown ? 'unknown' : 'failed', { result: del });
          } else {
            step('delete-test-pcb', 'passed', del.value);
            const stableDelete = await backup.waitForStableDiskAsync(projectDir, { intervalMs: 100, timeoutMs: 5000 });
            afterDeleteTree = stableDelete.hash;
            deleteDiff = treeDiff(beforeTree, afterDeleteTree);
            const residualNewFiles = (saveDiff ? saveDiff.added : []).filter((p) => fs.existsSync(path.join(projectDir, p)));
            if (!stableDelete.ok) {
              failure = fail('X004', '删除后工程目录未在限定时间内稳定', '保留当前状态并人工确认');
              step('disk-readback-delete', 'failed', { stable: false, deleteDiff });
            } else if (residualNewFiles.length) {
              failure = fail('X006', `删除测试 PCB 后仍残留新增文件：${residualNewFiles.join(', ')}`, '检查工程索引与磁盘同步');
              step('disk-readback-delete', 'failed', { residualNewFiles, deleteDiff });
            } else {
              step('disk-readback-delete', 'passed', { stable: true, deleteDiff, residualNewFiles });
            }
          }
        }
        }
      }
    } catch (e) {
      failure = fail(e.code || 'X006', `写冒烟异常：${e.message}`, '查看步骤日志；不得自动重放未知副作用');
      if (e.code === 'X005') unknown = true;
    } finally {
      if (session) {
        try {
          bridge.closeOwnSession(session, { destroy: true });
          let sessionsAfter = normalizeSessions(bridge.listSessions());
          let entry = sessionsAfter.find((s) => s.sessionId === session);
          if (entry && entry.raw && entry.raw.status === 'closed' && entry.origin === 'cli') {
            bridge.abortOwnSession(session);
            sessionsAfter = normalizeSessions(bridge.listSessions());
            entry = sessionsAfter.find((s) => s.sessionId === session);
          }
          if (entry && !(entry.raw && entry.raw.status === 'closed')) {
            const closeFailure = fail('X002', `自有 session ${session} 关闭后仍处于 ${entry.raw && entry.raw.status || 'listed'} 状态`, '人工确认客户端会话状态');
            failure = failure || closeFailure;
            step('close-own-session', 'failed', { session, sessionsAfter });
          } else {
            step('close-own-session', 'passed', { session, sessionsAfter, residualClosedEntry: !!entry });
          }
        } catch (e) {
          const closeFailure = fail(e.code || 'X002', `关闭自有 session 失败：${e.message}`, '人工确认并关闭 CLI 自有会话；不要关闭用户会话');
          failure = failure || closeFailure;
          step('close-own-session', 'failed', { session, error: e.message });
        }
      } else {
        step('close-own-session', 'skipped', { reason: '未建立自有 session' });
      }

      try {
        fs.rmSync(projectDir, { recursive: true, force: true });
        if (fs.existsSync(projectDir)) {
          const cleanupFailure = fail('X004', `临时工程目录仍存在：${projectDir}`, '手动清理临时目录');
          failure = failure || cleanupFailure;
          step('cleanup-temp-project', 'failed', { projectDir });
        } else {
          step('cleanup-temp-project', 'passed', { projectDir });
        }
      } catch (e) {
        const cleanupFailure = fail('X004', `清理临时工程失败：${e.message}`, `手动删除 ${projectDir}`);
        failure = failure || cleanupFailure;
        step('cleanup-temp-project', 'failed', { projectDir, error: e.message });
      }
    }

    return {
      ...base,
      ok: !failure,
      status: failure ? (unknown ? 'unknown' : 'failed') : 'passed',
      projectDir,
      indexFile,
      session,
      testPcbUuid,
      hashes: {
        before: beforeTree.sha256,
        afterSave: afterSaveTree ? afterSaveTree.sha256 : null,
        afterDelete: afterDeleteTree ? afterDeleteTree.sha256 : null,
      },
      diffs: { save: saveDiff, delete: deleteDiff },
      findings: failure ? [failure] : [],
    };
  } catch (e) {
    return { ok: false, steps: stepLog, findings: [fail(e.code || 'X001', e.message, '先用 detect/doctor 排查 CLI')] };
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
  else if (cmd === 'smoke') result = await cmdSmoke(opts);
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
