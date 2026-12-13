'use strict';
/**
 * bridge.js — 嘉立创/EasyEDA Pro CLI 的唯一进程桥。
 *
 * 只做四件事：
 *   1. 定位客户端（优先官方 easyeda-cli 探测器，显式 --cli 只作覆盖）。
 *   2. 以参数数组启动 CLI，绝不拼 shell。
 *   3. 解析 CLI 的 JSON envelope；区分顶层失败、业务失败、超时 UNKNOWN。
 *   4. 大段编辑器代码一律走 stdin：`invoke --code-file -`，并记录脚本 SHA-256。
 *
 * 它不判断 PCB 对不对，也不自动重试带副作用的调用。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const MIN_CLIENT_VERSION = '4.1.70';

class ExecError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ExecError';
    this.code = code;
    this.details = details;
  }
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

function tryParseJson(text) {
  if (!text) return null;
  const s = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  try { return JSON.parse(s); } catch (e) { return null; }
}

function versionParts(v) {
  return String(v || '').split(/[.+]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
}

function versionAtLeast(version, min = MIN_CLIENT_VERSION) {
  const a = versionParts(version);
  const b = versionParts(min);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return true;
}

function parseHelpVersion(text) {
  const m = /(?:EasyEDA|JLCEDA)\s+Pro\s+([0-9][0-9a-zA-Z._-]*)/i.exec(text || '');
  return m ? m[1] : null;
}

function detectorCandidates() {
  const out = [];
  if (process.env.EASYEDA_CLI_DETECTOR) out.push([process.env.EASYEDA_CLI_DETECTOR]);
  const here = path.resolve(__dirname, '..', '..', '..');
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const agentDirs = ['.claude', '.codex', '.cursor', '.agents', '.gemini', '.workbuddy', '.trae', '.qoder-cn'];
  const names = ['detect-easyeda-cli.sh', 'detect-easyeda-cli.ps1'];
  for (const base of [here, ...(home ? agentDirs.map((d) => path.join(home, d, 'skills')) : [])]) {
    for (const n of names) {
      const p = path.join(base, 'easyeda-cli', 'scripts', n);
      try { if (fs.existsSync(p)) out.push(n.endsWith('.ps1') ? ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', p] : ['bash', p]); } catch (e) { /* 继续找下一个 */ }
    }
  }
  return out;
}

function spawn(command, args, opts = {}) {
  const started = Date.now();
  let r;
  try {
    r = cp.spawnSync(command, args, {
      encoding: 'utf8',
      input: opts.stdin,
      timeout: opts.timeoutMs || 120000,
      maxBuffer: 64 * 1024 * 1024,
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
      shell: false,
      windowsHide: true,
    });
  } catch (e) {
    return { ok: false, exit: null, stdout: '', stderr: e.message, signal: null, spawnError: e, durationMs: Date.now() - started };
  }
  return {
    ok: r.status === 0,
    exit: r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    signal: r.signal || null,
    error: r.error || null,
    durationMs: Date.now() - started,
  };
}

function normalizeDetect(raw, source) {
  const info = {
    source,
    ok: raw.ok === true,
    distribution: raw.distribution || null,
    edition: raw.edition || null,
    product: raw.product || null,
    installDir: raw.installDir || null,
    executable: raw.executable || raw.command || null,
    command: raw.command || (raw.executable ? path.basename(raw.executable) : null),
    onPath: raw.onPath === true,
    version: raw.version || null,
    buildId: raw.buildId || null,
    cliCapable: raw.cliCapable !== false,
    probed: raw.probed !== false,
    ambiguous: raw.ambiguous === true,
    selectedReason: raw.selectedReason || null,
    warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
    installations: Array.isArray(raw.installations) ? raw.installations : [],
    doctor: raw.doctor || null,
  };
  return info;
}

function detectInstallation(opts = {}) {
  const warnings = [];
  let info = null;

  const detectorCommand = opts.detector
    ? [opts.detector, ...(opts.detectorArgs || [])]
    : (detectorCandidates()[0] || null);

  if (detectorCommand) {
    const r = spawn(detectorCommand[0], detectorCommand.slice(1), { timeoutMs: opts.detectTimeoutMs || 30000 });
    const env = tryParseJson(r.stdout);
    if (env && typeof env === 'object') {
      info = normalizeDetect(env, opts.detector ? 'explicit-detector' : 'official-detector');
    } else if (opts.detector) {
      throw new ExecError('X001', '显式探测器未返回 JSON', { stderr: r.stderr.slice(0, 400) });
    } else {
      warnings.push('官方探测器不可用，回退到显式 CLI --help');
    }
  }

  if (opts.cli) {
    const cliArgs = opts.cliArgs || [];
    const help = spawn(opts.cli, [...cliArgs, '--help'], { timeoutMs: opts.detectTimeoutMs || 30000 });
    const version = parseHelpVersion(help.stdout);
    if (!version) {
      throw new ExecError('X001', '显式 CLI 未返回可识别版本', { stdout: help.stdout.slice(0, 300), stderr: help.stderr.slice(0, 300) });
    }
    info = {
      ...(info || {}),
      source: info ? `${info.source}+explicit-cli` : 'explicit-cli',
      ok: true,
      executable: opts.cli,
      command: opts.cli,
      version,
      cliCapable: true,
      ambiguous: false,
      warnings: [...(info && info.warnings ? info.warnings : []), ...warnings],
    };
  } else if (info) {
    info.warnings = [...info.warnings, ...warnings];
  }

  if (!info || !info.ok) {
    throw new ExecError('X001', '未找到可用 EDA Pro CLI；不代下载、不代安装', { info });
  }
  if (info.ambiguous) {
    throw new ExecError('X001', '同时探测到多个 EDA 发行版；必须让用户选择，不能混用会话', { info });
  }
  if (!info.cliCapable) {
    throw new ExecError('X001', '探测到的客户端不支持 CLI', { info });
  }
  if (!versionAtLeast(info.version)) {
    throw new ExecError('X001', `客户端版本 ${info.version} 低于门槛 ${MIN_CLIENT_VERSION}`, { info });
  }
  return info;
}

function createBridge(opts = {}) {
  const installation = opts.installation || detectInstallation(opts);
  const cli = opts.cli || installation.executable || installation.command;
  const cliArgs = opts.cliArgs || [];
  if (!cli) throw new ExecError('X001', '无法确定 EDA CLI 可执行文件', { installation });
  const defaultTimeout = opts.timeoutMs || 120000;

  function call(args, callOpts = {}) {
    return spawn(cli, [...cliArgs, ...args], {
      stdin: callOpts.stdin,
      timeoutMs: callOpts.timeoutMs || defaultTimeout,
      cwd: callOpts.cwd,
      env: callOpts.env,
    });
  }

  function envelope(args, callOpts = {}) {
    const r = call(args, callOpts);
    const json = tryParseJson(r.stdout);
    if (!json) {
      const timedOut = r.signal === 'SIGTERM' || (r.error && r.error.code === 'ETIMEDOUT');
      throw new ExecError(timedOut ? 'X005' : 'X006', timedOut ? 'CLI 调用超时，执行状态未知' : 'CLI 未返回 JSON', {
        args: args.filter((a) => a !== '-'),
        exit: r.exit,
        signal: r.signal,
        stderr: r.stderr.slice(0, 400),
        stdout: r.stdout.slice(0, 400),
      });
    }
    return { raw: r, json };
  }

  function simple(args, callOpts = {}) {
    const { json } = envelope(args, callOpts);
    if (json.ok !== true) {
      const err = json.error || {};
      throw new ExecError(err.code === 'REQUEST_TIMEOUT' ? 'X005' : 'X006', err.message || 'CLI 返回失败', { envelope: json });
    }
    return json.value;
  }

  return {
    installation,
    cli,
    cliArgs,

    detect: () => installation,

    doctor: () => simple(['doctor']),

    mode: () => simple(['mode', 'query']),

    listSessions: () => simple(['session', 'list']),

    docApi(query = {}) {
      const args = ['doc', 'api'];
      if (query.search) args.push('--search', query.search);
      if (query.className) args.push('--class-name', query.className);
      if (query.methodName) args.push('--method-name', query.methodName);
      const { json } = envelope(args, { timeoutMs: query.timeoutMs || 30000 });
      if (json.ok !== true) {
        const err = json.error || {};
        throw new ExecError('X001', err.message || 'doc api 查询失败', { query, envelope: json });
      }
      return json.value;
    },

    /**
     * invoke 的 `ok:true` 只说明代码跑起来了，业务是否成功看 value。
     * 超时不能重试副作用，只能标 UNKNOWN 并交由上层强制读回。
     */
    invoke(session, code, invokeOpts = {}) {
      if (!session) throw new ExecError('X002', '缺少 sessionId，不能调用编辑器', {});
      const scriptSha256 = sha256(code);
      const args = ['invoke', '--session', session, '--code-file', '-'];
      const r = call(args, { stdin: code, timeoutMs: invokeOpts.timeoutMs || defaultTimeout });
      const json = tryParseJson(r.stdout);
      const base = { operation: invokeOpts.operation || null, session, scriptSha256, exit: r.exit, signal: r.signal, durationMs: r.durationMs };

      const spawnTimeout = r.signal === 'SIGTERM' || (r.error && r.error.code === 'ETIMEDOUT');
      const envelopeTimeout = json && json.ok !== true && json.error && json.error.code === 'REQUEST_TIMEOUT';
      if (spawnTimeout || envelopeTimeout) {
        return {
          ok: false,
          timeout: true,
          status: 'UNKNOWN',
          code: 'X005',
          message: 'CLI 超时；客户端代码可能仍在执行，禁止自动重放副作用',
          envelope: json,
          executionState: (json && json.error && json.error.cause && json.error.cause.executionState) || 'unknown',
          ...base,
        };
      }
      if (!json) {
        return { ok: false, code: 'X006', message: 'invoke 未返回 JSON', stdout: r.stdout.slice(0, 400), stderr: r.stderr.slice(0, 400), ...base };
      }
      if (json.ok !== true) {
        const err = json.error || {};
        return { ok: false, code: 'X006', message: err.message || 'invoke 顶层失败', envelope: json, ...base };
      }
      const value = json.value;
      if (value && typeof value === 'object' && value.ok === false) {
        const err = value.error || {};
        return { ok: false, code: 'X006', message: `${err.code || 'BUSINESS_ERROR'}: ${err.message || '业务失败'}`, business: false, envelope: json, ...base };
      }
      return { ok: true, value, envelope: json, ...base };
    },

    assertOwnSession(session) {
      const sessions = simple(['session', 'list']) || [];
      const list = Array.isArray(sessions) ? sessions : (sessions.sessions || []);
      const found = list.find((s) => s && (s.sessionId === session || s.id === session));
      if (!found) return null;
      const origin = found.origin || found.source;
      if (origin !== 'cli') throw new ExecError('X002', '只能处理 CLI 自有会话，不许触碰用户打开的窗口', { session: found });
      return found;
    },

    closeOwnSession(session, { destroy = true } = {}) {
      const found = this.assertOwnSession(session);
      if (!found) throw new ExecError('X002', `找不到 session ${session}`, {});
      const args = ['session', 'close', '--session', session];
      if (destroy) args.push('--destroy', 'true');
      return simple(args);
    },

    abortOwnSession(session) {
      const found = this.assertOwnSession(session);
      if (!found) return null;
      return simple(['session', 'abort', '--session', session]);
    },
  };
}

module.exports = {
  ExecError,
  MIN_CLIENT_VERSION,
  createBridge,
  detectInstallation,
  parseHelpVersion,
  sha256,
  sha256File,
  spawn,
  tryParseJson,
  versionAtLeast,
};
