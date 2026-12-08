#!/usr/bin/env node
'use strict';
/**
 * 一句话装配：环境检测 → 官方 skill → 本套件 → 回归测试。
 *
 *   node tools/bootstrap.js              全流程装配
 *   node tools/bootstrap.js --check      只检测报告，不写任何东西
 *   node tools/bootstrap.js --dry-run    说出会做什么，不落地
 *   node tools/bootstrap.js --no-official 不碰官方 skill（已自行装好时用）
 *   node tools/bootstrap.js --no-tests   跳过回归测试
 *   node tools/bootstrap.js --force      覆盖已装的本套件（官方 skill 仍默认不动）
 *
 * 设计原则：
 * - EDA Pro 探测一律调 easyeda-cli 官方探测器，不自己实现第二套路径猜测。
 * - 官方 skill 与本套件都默认不覆盖已有安装，避免替用户做决定。
 * - 缺依赖时按未通过处理并如实报告，不以"大致可用"蒙过去。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const CHECK_ONLY = args.includes('--check');
const DRY = args.includes('--dry-run');
const FORCE = args.includes('--force');
const NO_OFFICIAL = args.includes('--no-official');
const NO_TESTS = args.includes('--no-tests');

const repoRoot = path.resolve(__dirname, '..');
const home = process.env.HOME || process.env.USERPROFILE || '';
const skillsDir = path.join(home, '.workbuddy', 'skills');

// EDA Pro 客户端版本门槛。取自 easyeda-cli 官方 SKILL.md 的 Decision rules 第 4 条。
const MIN_EDA_VERSION = '4.1.70';

// 官方 skill 的 git 基址。默认 GitHub；内网镜像或无网环境可覆盖成 file:// 或本地目录。
//   PCB_OFFICIAL_GIT_BASE=file:///D:/mirror
//   PCB_OFFICIAL_GIT_BASE=https://git.example.com/easyeda
const GIT_BASE = (process.env.PCB_OFFICIAL_GIT_BASE || 'https://github.com/easyeda').replace(/\/+$/, '');
const LOCAL_BASE = /^(file:|[A-Za-z]:[\\/]|\/|\\\\)/.test(GIT_BASE);
function repoUrl(repo) {
  return LOCAL_BASE ? `${GIT_BASE}/${repo}` : `${GIT_BASE}/${repo}.git`;
}

// 官方 skill。dir 仅在 SKILL.md 读不到 name 时兜底；正常以 front-matter name 为准。
const OFFICIAL = [
  {
    repo: 'easyeda-cli-skill', dir: 'easyeda-cli', role: 'required',
    why: '探测并驱动 EDA Pro；本套件的装配流程靠它定位客户端',
  },
  {
    repo: 'easyeda-eprj3-skill', dir: 'easyeda-eprj3', role: 'required',
    why: 'S3 原理图与布局；mech.js / req.js 直接 require 它的 scripts/lib',
  },
  {
    repo: 'easyeda-api-skill', dir: 'easyeda-api-skill', role: 'recommended',
    why: 'WebSocket 桥接，easyeda-schematic-review 的 live 模式需要',
  },
  {
    repo: 'easyeda-format-skill', dir: 'easyeda-format-skill', role: 'optional',
    why: '直接读写 .eprj3 文件格式，与 eprj3-skill 互补',
  },
  {
    repo: 'easyeda-schematic-review-skill', dir: 'easyeda-schematic-review', role: 'optional',
    why: '原理图评审。本套件 S5 只查交付一致性，不判图画得对不对',
  },
];

const OUR_SKILLS = ['pcb-requirements', 'pcb-layout-rules', 'pcb-design-review', 'pcb-flow'];

function log(s) { console.log(s); }
function warn(s) { console.log('  ! ' + s); }
function bad(s) { console.log('  ✗ ' + s); }

function exists(p) { try { return fs.existsSync(p); } catch (e) { return false; } }

/** 读 SKILL.md front-matter 的 name，用于确定安装目录名。 */
function skillName(dir) {
  const f = path.join(dir, 'SKILL.md');
  if (!exists(f)) return null;
  const head = fs.readFileSync(f, 'utf8').slice(0, 4000);
  const m = head.match(/^---\s*[\r\n]+([\s\S]*?)[\r\n]+---/);
  if (!m) return null;
  const n = m[1].match(/^name:\s*(.+)$/m);
  return n ? n[1].trim().replace(/^["']|["']$/g, '') : null;
}

function run(cmd, argv, opts) {
  const r = spawnSync(cmd, argv, Object.assign({ encoding: 'utf8', timeout: 120000 }, opts || {}));
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), err: r.error };
}

function sleep(ms) {
  // spawnSync 阻塞式等待，不能用 setTimeout（顶层没有事件循环出口）
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) { /* 忽略 */ }
}

/**
 * clone 一个仓库，带两类补救：
 * - 代理把 schannel 的 close_notify 搅坏（Windows 常见）→ 换 openssl 后端重试
 * - 网关瞬时 502 / 空回复 → 退避后重试
 * 仍然失败就如实返回，交给调用方打印手动命令。
 */
function cloneRepo(url, dst, label) {
  const TRANSIENT = /CONNECT tunnel failed|502|503|504|Empty reply|timed out|Could not resolve|Connection reset/i;
  const TLS = /schannel|close_notify|unexpected eof/i;
  let last = null;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let r = run('git', ['clone', '--depth', '1', url, dst]);
    if (r.code === 0) return { ok: true, out: r.out };

    if (TLS.test(r.out)) {
      log(`  · ${label}：TLS 后端异常，换 openssl 重试`);
      r = run('git', ['-c', 'http.sslBackend=openssl', 'clone', '--depth', '1', url, dst]);
      if (r.code === 0) return { ok: true, out: r.out };
    }

    last = r;
    if (attempt < 3 && TRANSIENT.test(r.out)) {
      const wait = attempt * 3000;
      log(`  · ${label}：网络瞬断（第 ${attempt} 次），${wait / 1000}s 后重试`);
      try { fs.rmSync(dst, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
      sleep(wait);
      continue;
    }
    break;
  }
  return { ok: false, out: last ? last.out : '' };
}

/** 版本比较：只取数字段，够用且不会被 build id 后缀干扰。 */
function versionGte(a, b) {
  const pa = String(a).match(/\d+/g) || [];
  const pb = String(b).match(/\d+/g) || [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = parseInt(pa[i] || '0', 10);
    const y = parseInt(pb[i] || '0', 10);
    if (x !== y) return x > y;
  }
  return true;
}

// ───────────────────────── 1. 运行环境
log('1. 运行环境');

const nodeVer = process.versions.node;
const nodeMajor = parseInt(nodeVer.split('.')[0], 10);
if (nodeMajor >= 18) log(`  ✓ Node.js ${nodeVer}`);
else bad(`Node.js ${nodeVer} 过低（需要 >= 18，fs.cpSync 等 API 依赖它）`);

if (!home) {
  console.error('\n读不到 HOME / USERPROFILE，无法定位 ~/.workbuddy/skills。');
  process.exit(2);
}
log(`  ✓ 目标目录 ${skillsDir}`);
log(`  ✓ 平台 ${process.platform} ${process.arch}`);

const git = run('git', ['--version']);
const gitOk = git.code === 0;
if (gitOk) log(`  ✓ ${git.out.trim()}`);
else warn('未装 git —— 无法自动 clone 官方 skill，只能手动下载');

// ───────────────────────── 2. 官方 skill 现状
log('\n2. 嘉立创 EDA 官方 skill');

const officialState = OFFICIAL.map((d) => {
  const dir = path.join(skillsDir, d.dir);
  const ok = exists(path.join(dir, 'SKILL.md'));
  let commit = null;
  let remote = null;
  if (ok) {
    const c = run('git', ['-C', dir, 'rev-parse', '--short', 'HEAD']);
    if (c.code === 0) commit = c.out.trim();
    const r = run('git', ['-C', dir, 'config', '--get', 'remote.origin.url']);
    if (r.code === 0) remote = r.out.trim();
  }
  return Object.assign({}, d, { dirPath: dir, ok, commit, remote });
});

for (const s of officialState) {
  const tag = s.role === 'required' ? '必需' : s.role === 'recommended' ? '建议' : '可选';
  if (s.ok) {
    log(`  ✓ ${s.dir}  [${tag}]  ${s.commit || '非 git 安装'}`);
  } else {
    (s.role === 'required' ? bad : warn)(`${s.dir}  [${tag}]  未安装 —— ${s.why}`);
  }
}

// ───────────────────────── 3. EDA Pro 客户端
// 探测器由 easyeda-cli 提供。它可能要到第 5 步才装上，所以探测必须能重复调用：
// 装完官方 skill 之后要重探一次，否则会把"当时没探测器"误报成"客户端不可用"。
function detectEda(verbose) {
  const say = verbose ? log : () => {};
  const cliDir = path.join(skillsDir, 'easyeda-cli');
  const detWin = path.join(cliDir, 'scripts', 'detect-easyeda-cli.ps1');
  const detSh = path.join(cliDir, 'scripts', 'detect-easyeda-cli.sh');

  let eda = null;
  if (process.platform === 'win32' && exists(detWin)) {
    const r = run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', detWin]);
    const i = r.out.indexOf('{');
    if (i >= 0) { try { eda = JSON.parse(r.out.slice(i)); } catch (e) { /* 下面统一报错 */ } }
    if (!eda) { bad('官方探测器没返回可解析的 JSON'); return { eda: null, ok: false, reason: 'detector-broken' }; }
  } else if (exists(detSh)) {
    const r = run('bash', [detSh]);
    const i = r.out.indexOf('{');
    if (i >= 0) { try { eda = JSON.parse(r.out.slice(i)); } catch (e) { /* 同上 */ } }
    if (!eda) { bad('官方探测器没返回可解析的 JSON'); return { eda: null, ok: false, reason: 'detector-broken' }; }
  } else {
    if (verbose) warn('easyeda-cli 未安装，无法探测客户端（探测脚本由它提供）');
    return { eda: null, ok: false, reason: 'no-detector' };
  }

  if (!eda.ok) {
    bad('未找到 EDA Pro 客户端');
    log('    → 装桌面客户端 v' + MIN_EDA_VERSION + '+：国际版 https://easyeda.com ，国内版 https://lceda.cn');
    log('    → 本脚本不会替你下载或安装客户端');
    return { eda, ok: false, reason: 'not-found' };
  }

  say(`  ✓ ${eda.product} ${eda.version}  (${eda.edition})`);
  say(`    可执行 ${eda.executable}${eda.onPath ? '  [在 PATH 上]' : '  [不在 PATH 上，调用需绝对路径]'}`);
  if (eda.ambiguous) warn('同时装了国际版与国内版 —— 两个会话不能混用，先确认驱动哪一个');
  if (Array.isArray(eda.warnings)) for (const w of eda.warnings) warn(String(w).trim());

  if (eda.cliCapable === false) {
    bad('该客户端不可用 CLI —— 需要 v' + MIN_EDA_VERSION + '+');
    return { eda, ok: false, reason: 'no-cli' };
  }
  if (eda.version && !versionGte(eda.version, MIN_EDA_VERSION)) {
    bad(`版本 ${eda.version} 低于门槛 ${MIN_EDA_VERSION}，Source API 与等待屏障都不可用`);
    return { eda, ok: false, reason: 'too-old' };
  }
  if (eda.doctor === null || eda.doctor === undefined) {
    say('    （未探桥接。编辑器是否在跑要另行确认：探测器加 -Doctor）');
  }
  return { eda, ok: true, reason: 'ok' };
}

log('\n3. 嘉立创 EDA Pro 客户端');
let probe = detectEda(true);
let eda = probe.eda;
let edaOk = probe.ok;

// ───────────────────────── 4. 本套件
log('\n4. 本套件');

const ourState = OUR_SKILLS.map((s) => ({
  name: s,
  src: path.join(repoRoot, s),
  dst: path.join(skillsDir, s),
  srcOk: exists(path.join(repoRoot, s, 'SKILL.md')),
  installed: exists(path.join(skillsDir, s, 'SKILL.md')),
}));

for (const s of ourState) {
  if (s.installed) log(`  ✓ ${s.name}  已安装`);
  else warn(`${s.name}  未安装`);
}

// lcsc-mcp 只能在 Agent 会话层查，脚本侧拿不到凭证，也不该去读。
log('  · lcsc-mcp（立创商城连接器）只能在 Agent 会话层确认 —— 它只服务 S2 选型，缺了流程照样能跑');

// ───────────────────────── 汇总
const missingRequired = officialState.filter((s) => s.role === 'required' && !s.ok);
const missingOur = ourState.filter((s) => !s.installed);

log('\n' + '─'.repeat(60));
if (CHECK_ONLY) {
  const blockers = [];
  if (!edaOk) blockers.push('EDA Pro 客户端不可用');
  if (missingRequired.length) blockers.push('缺必需官方 skill：' + missingRequired.map((s) => s.dir).join('、'));
  if (blockers.length) {
    log('未就绪：' + blockers.join('；'));
    log('跑 `node tools/bootstrap.js` 可自动补齐能补的部分。');
    process.exit(1);
  }
  log('检测通过。跑 `node tools/bootstrap.js` 完成装配。');
  process.exit(0);
}

// ───────────────────────── 5. 安装官方 skill
if (NO_OFFICIAL) {
  log('5. 官方 skill —— 已指定 --no-official，跳过');
} else {
  log('5. 安装缺失的官方 skill');
  const todo = officialState.filter((s) => !s.ok);

  if (!todo.length) {
    log('  · 全部就位，无需安装');
  } else if (!gitOk) {
    bad('没有 git，无法自动 clone。手动执行：');
    for (const s of todo) {
      log(`    git clone --depth 1 ${repoUrl(s.repo)} "${path.join(skillsDir, s.dir)}"`);
    }
  } else {
    const tmpRoot = path.join(skillsDir, '.bootstrap-tmp');
    for (const s of todo) {
      const tmp = path.join(tmpRoot, s.repo);
      if (DRY) {
        log(`  ~ ${s.dir}：将 clone ${repoUrl(s.repo)}`);
        continue;
      }
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.mkdirSync(tmpRoot, { recursive: true });

        const res = cloneRepo(repoUrl(s.repo), tmp, s.dir);
        if (!res.ok) {
          const lines = res.out.trim().split('\n').map((x) => x.trim()).filter(Boolean);
          const why = (lines.find((x) => /^(fatal|error):/i.test(x)) || lines[lines.length - 1] || '未知原因');
          bad(`${s.dir}：clone 失败 —— ${why}`);
          log(`    手动：git clone --depth 1 ${repoUrl(s.repo)} "${path.join(skillsDir, s.dir)}"`);
          continue;
        }

        // 目录名以 SKILL.md 的 name 为准，保证和本套件的默认路径一致
        const nm = skillName(tmp) || s.dir;
        const dst = path.join(skillsDir, nm);
        if (exists(dst)) {
          bad(`${nm}：目标已存在但不可用，未覆盖。确认后手动处理：${dst}`);
          continue;
        }
        fs.renameSync(tmp, dst);
        log(`  ✓ ${nm}：已安装`);
      } catch (e) {
        bad(`${s.dir}：安装失败 —— ${e.message}`);
      } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
      }
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
}

// 探测器是 easyeda-cli 提供的。如果第 3 步时它还不存在，装上后必须重探，
// 否则会把"当时没探测器"误报成"客户端不可用"，让人白去重装 EDA。
if (!edaOk && probe.reason === 'no-detector') {
  log('\n  · easyeda-cli 已就位，重新探测客户端');
  probe = detectEda(true);
  eda = probe.eda;
  edaOk = probe.ok;
}

// ───────────────────────── 6. 安装本套件
log('\n6. 安装本套件');
const installArgs = [path.join(__dirname, 'install.js')];
if (DRY) installArgs.push('--dry-run');
if (FORCE) installArgs.push('--force');
const ins = run(process.execPath, installArgs);
log(ins.out.trimEnd());
if (ins.code !== 0) {
  bad('本套件安装失败，后续步骤不再执行');
  process.exit(ins.code || 1);
}

if (DRY) {
  log('\n--dry-run 结束，未做任何改动。');
  process.exit(0);
}

// ───────────────────────── 7. 回归测试
let testsOk = null;
if (NO_TESTS) {
  log('\n7. 回归测试 —— 已指定 --no-tests，跳过');
} else {
  log('\n7. 回归测试');
  const testFile = path.join(skillsDir, 'pcb-flow', 'tests', 'all.js');
  if (!exists(testFile)) {
    bad('找不到测试入口：' + testFile);
    testsOk = false;
  } else {
    const r = run(process.execPath, [testFile], { timeout: 300000 });
    const tail = r.out.trimEnd().split('\n').slice(-4).join('\n');
    log(tail);
    testsOk = r.code === 0;
    if (!testsOk) bad('回归测试未全绿 —— 如实报告，不要当作已装好');
  }
}

// ───────────────────────── 8. 装配报告
const report = {
  schema: 'pcb-agent-assembly/1',
  at: new Date().toISOString(),
  platform: `${process.platform} ${process.arch}`,
  node: nodeVer,
  minEdaVersion: MIN_EDA_VERSION,
  eda: eda ? {
    ok: !!eda.ok,
    product: eda.product || null,
    edition: eda.edition || null,
    version: eda.version || null,
    buildId: eda.buildId || null,
    executable: eda.executable || null,
    onPath: !!eda.onPath,
    cliCapable: eda.cliCapable === undefined ? null : !!eda.cliCapable,
    ambiguous: !!eda.ambiguous,
    meetsMinVersion: edaOk,
  } : null,
  officialSkills: officialState.map((s) => ({
    dir: s.dir, repo: s.repo, role: s.role, installed: s.ok, commit: s.commit, remote: s.remote,
  })),
  ourSkills: ourState.map((s) => ({ name: s.name, installed: true })),
  tests: testsOk,
};

const reportPath = path.join(repoRoot, 'assembly.json');
try {
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  log('\n装配报告：' + reportPath);
} catch (e) {
  warn('装配报告写入失败：' + e.message);
}

// ───────────────────────── 结论
log('\n' + '─'.repeat(60));
const problems = [];
if (!edaOk) problems.push('EDA Pro 不可用（装客户端 v' + MIN_EDA_VERSION + '+ 后重跑）');
const stillMissing = OFFICIAL.filter((d) => d.role === 'required' && !exists(path.join(skillsDir, d.dir, 'SKILL.md')));
if (stillMissing.length) problems.push('仍缺必需官方 skill：' + stillMissing.map((s) => s.dir).join('、'));
if (testsOk === false) problems.push('回归测试未全绿');

if (problems.length) {
  log('装配完成，但有以下问题：');
  for (const p of problems) log('  ✗ ' + p);
  process.exit(1);
}

log('装配完成。可以开始用了：');
log('  node ~/.workbuddy/skills/pcb-flow/scripts/flow.js status --project <工程>');
