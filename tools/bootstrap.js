#!/usr/bin/env node
'use strict';
/**
 * 一句话装配：环境检测 → 官方 skill → 本套件 → 回归测试。
 *
 *   node tools/bootstrap.js               全流程装配（装到所有探测到的 Agent）
 *   node tools/bootstrap.js --check       只检测报告，不写任何东西
 *   node tools/bootstrap.js --list-targets 看候选目录
 *   node tools/bootstrap.js --target claude,cursor   只装指定的
 *   node tools/bootstrap.js --scope project --root <工程>
 *   node tools/bootstrap.js --dry-run     说出会做什么，不落地
 *   node tools/bootstrap.js --no-official 不碰官方 skill（已自行装好时用）
 *   node tools/bootstrap.js --no-tests    跳过回归测试
 *   node tools/bootstrap.js --force       覆盖已装的本套件（官方 skill 仍默认不动）
 *   node tools/bootstrap.js --lcsc-key <key>  顺带装立创商城 skill 并写入凭据
 *   node tools/bootstrap.js --no-lcsc     不装立创商城 skill
 *   node tools/bootstrap.js --register-mcp 顺带把立创 MCP 注册进各家客户端配置（会改别人文件，先备份）
 *
 * 设计原则：
 * - EDA Pro 探测一律调 easyeda-cli 官方探测器，不自己实现第二套路径猜测。
 * - 官方 skill 与本套件都默认不覆盖已有安装，避免替用户做决定。
 * - 缺依赖时按未通过处理并如实报告，不以"大致可用"蒙过去。
 * - 目标 Agent 靠实证探测（tools/targets.js），不写死 WorkBuddy。
 * - 官方 skill 必须与六个 pcb-* skill 落在**同一个 skills 根**：这些 skill 是按
 *   同级目录找 easyeda-eprj3 的。所以每个目标都要有一份，先 clone 一次再复制。
 * - 立创商城 skill 走官方 zip 分发（tools/lcsc.js），与 GitHub 那条路无关；
 *   凭据按官方规范落 <skill>/.credentials/lcsc_apikey，不进环境变量、不进对话。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const T = require('./targets');

const args = process.argv.slice(2);
const CHECK_ONLY = args.includes('--check');
const DRY = args.includes('--dry-run');
const FORCE = args.includes('--force');
const NO_OFFICIAL = args.includes('--no-official');
const NO_TESTS = args.includes('--no-tests');
const NO_LCSC = args.includes('--no-lcsc');
const REGISTER_MCP = args.includes('--register-mcp');
const LIST_ONLY = args.includes('--list-targets');
const L = require('./lcsc');

/** 取 `--name value` 或 `--name=value` 的值。 */
function argValue(name) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name) return args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : '';
    if (args[i].startsWith(name + '=')) return args[i].slice(name.length + 1);
  }
  return '';
}

const opts = T.parseArgs(args);
const repoRoot = path.resolve(__dirname, '..');
const home = T.HOME;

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

const OUR_SKILLS = ['pcb-requirements', 'pcb-exec', 'pcb-layout-rules', 'pcb-placement', 'pcb-design-review', 'pcb-flow'];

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

function run(cmd, argv, o) {
  const r = spawnSync(cmd, argv, Object.assign({ encoding: 'utf8', timeout: 120000 }, o || {}));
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

// ───────────────────────── 0. 目标 Agent
if (LIST_ONLY) {
  log('候选目标（探测依据：Agent 自己的配置根是否存在）');
  T.formatTable(T.detect({ root: opts.root || process.cwd() }), log);
  log('\n用 --target <id,...> 或 --target all 指定；用 PCB_SKILLS_DIR=<绝对路径> 直指任意目录。');
  process.exit(0);
}

log('0. 目标 Agent');
if (opts.error) { console.error(opts.error); process.exit(2); }

const res = T.resolve({ ids: opts.ids, scope: opts.scope, root: opts.root });
if (!res.ok) {
  console.error('目标解析失败：' + res.error);
  process.exit(2);
}
for (const t of res.targets) log(`  ✓ ${t.name.padEnd(16)} ${t.dir}${t.detected ? '' : '  [未探测到，按 --target 强制写入]'}`);
if (res.note) log(`  · ${res.note}`);
log(`  范围：${res.scope === 'custom' ? '自定义目录' : res.scope === 'project' ? '工程级' : '用户级'}（${res.why}）`);

const targets = res.targets;

// ───────────────────────── 1. 运行环境
log('\n1. 运行环境');

const nodeVer = process.versions.node;
const nodeMajor = parseInt(nodeVer.split('.')[0], 10);
if (nodeMajor >= 18) log(`  ✓ Node.js ${nodeVer}`);
else bad(`Node.js ${nodeVer} 过低（需要 >= 18，fs.cpSync 等 API 依赖它）`);

if (!home) {
  console.error('\n读不到 HOME / USERPROFILE，无法展开 ~ 路径。若已用 PCB_SKILLS_DIR 指定绝对路径，可忽略。');
}
log(`  ✓ 平台 ${process.platform} ${process.arch}`);

const git = run('git', ['--version']);
const gitOk = git.code === 0;
if (gitOk) log(`  ✓ ${git.out.trim()}`);
else warn('未装 git —— 无法自动 clone 官方 skill，只能手动下载');

// ───────────────────────── 2. 官方 skill 现状（逐目标）
/** 某个 skills 根下官方 skill 的安装状态。 */
function officialIn(root) {
  return OFFICIAL.map((d) => {
    const dir = path.join(root, d.dir);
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
}

const stateByTarget = targets.map((t) => ({ target: t, official: officialIn(t.dir) }));

/** 主目标：已装官方 skill 最多的那个（说明是用户在用的目录），平票取第一个。 */
let primary = stateByTarget[0];
for (const s of stateByTarget) {
  const n = s.official.filter((o) => o.ok).length;
  const m = primary.official.filter((o) => o.ok).length;
  if (n > m) primary = s;
}

log('\n2. 嘉立创 EDA 官方 skill');
for (const s of stateByTarget) {
  const n = s.official.filter((o) => o.ok).length;
  if (s === primary) {
    log(`  ${s.target.name}（${s.target.dir}）★主目标 —— 官方 skill ${n}/${OFFICIAL.length}`);
    for (const o of s.official) {
      const tag = o.role === 'required' ? '必需' : o.role === 'recommended' ? '建议' : '可选';
      if (o.ok) log(`    ✓ ${o.dir}  [${tag}]  ${o.commit || '非 git 安装'}`);
      else (o.role === 'required' ? bad : warn)(`  ${o.dir}  [${tag}]  未安装 —— ${o.why}`);
    }
  } else {
    const miss = s.official.filter((o) => !o.ok && o.role === 'required');
    if (!miss.length) log(`  ✓ ${s.target.name}：必需项齐全（${n}/${OFFICIAL.length}）`);
    else log(`  · ${s.target.name}：${n}/${OFFICIAL.length}（缺 ${miss.length} 个必需项，装配时从主目标补齐）`);
  }
}

// ───────────────────────── 3. EDA Pro 客户端
// 探测器由 easyeda-cli 提供。它可能要到第 5 步才装上，所以探测必须能重复调用：
// 装完官方 skill 之后要重探一次，否则会把"当时没探测器"误报成"客户端不可用"。
function detectEda(verbose) {
  const say = verbose ? log : () => {};
  // 探测器可能在主目标，也可能在次目标、或用户级目录里（项目级安装时就是这种情况）
  const roots = targets.map((t) => t.dir);
  for (const c of T.CANDIDATES) {
    if (home) roots.push(path.join(home, c.home, 'skills'));
  }
  let cliDir = null;
  for (const r of roots) {
    const c = path.join(r, 'easyeda-cli');
    if (exists(path.join(c, 'scripts', 'detect-easyeda-cli.ps1')) || exists(path.join(c, 'scripts', 'detect-easyeda-cli.sh'))) {
      cliDir = c;
      break;
    }
  }
  if (!cliDir) {
    if (verbose) warn('easyeda-cli 未安装，无法探测客户端（探测脚本由它提供）');
    return { eda: null, ok: false, reason: 'no-detector' };
  }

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
    if (verbose) warn('easyeda-cli 里没有当前平台的探测脚本');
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
const ourState = [];
for (const t of targets) {
  for (const s of OUR_SKILLS) {
    ourState.push({
      target: t.id,
      name: s,
      src: path.join(repoRoot, s),
      dst: path.join(t.dir, s),
      srcOk: exists(path.join(repoRoot, s, 'SKILL.md')),
      installed: exists(path.join(t.dir, s, 'SKILL.md')),
    });
  }
}
for (const t of targets) {
  const mine = ourState.filter((s) => s.target === t.id);
  const n = mine.filter((s) => s.installed).length;
  if (n === mine.length) log(`  ✓ ${t.name}：${OUR_SKILLS.length} 个都已安装`);
  else warn(`${t.name}：已装 ${n}/${OUR_SKILLS.length}`);
}

// 立创商城 skill 的现状。它不属于本套件，但 S2 选型离不开它，所以一起装。
// 凭证来源在这里就定下来：环境变量 / --lcsc-key / LCSC_KEY_FILE 三者之一。
// 脚本自己不去翻凭据文件 —— 只认这三种显式来源。
const lcscKey = String(process.env.LCSC_API_KEY || argValue('--lcsc-key') || '').trim();
const lcscKeyFile = process.env.LCSC_KEY_FILE || '';
const hasKeySource = !!lcscKey || (!!lcscKeyFile && exists(lcscKeyFile));

const lcscState = targets.map((t) => {
  const dir = path.join(t.dir, L.SKILL_DIR);
  const ok = exists(path.join(dir, 'SKILL.md'));
  return {
    target: t, dir, ok,
    version: ok ? L.skillVersion(dir) : null,
    hasKey: ok ? !!L.readKey(dir) : false,
  };
});
log('  · 立创商城 skill（lcsc-agent）：');
for (const s of lcscState) {
  if (!s.ok) log(`    · ${s.target.name}：未安装`);
  else log(`    ✓ ${s.target.name}：${s.version ? 'v' + s.version : '版本未知'}${s.hasKey ? '，凭据已就位' : '，无凭据'}`);
}

// ───────────────────────── 汇总（--check）
// 就绪判据只看主目标：其他目标的官方 skill 会在装配时从主目标复制过来，
// 不该因为它们还没复制到就把整台机器判成"未就绪"（否则首次装配永远 --check 不过）。
if (CHECK_ONLY) {
  const blockers = [];
  if (!edaOk) blockers.push('EDA Pro 客户端不可用');
  const primaryMissing = res.scope === 'project'
    ? []                                   // 项目级不装官方 skill，见第 5 步
    : primary.official.filter((o) => o.role === 'required' && !o.ok);
  if (res.scope === 'project') log('\n项目级：官方 skill 不写进工程，按用户级回落');

  if (primaryMissing.length) {
    blockers.push(`主目标 ${primary.target.name} 缺必需官方 skill：` + primaryMissing.map((o) => o.dir).join('、'));
  }
  const pending = stateByTarget.filter((s) => s !== primary
    && s.official.some((o) => !o.ok && o.role === 'required'));
  log('\n' + '─'.repeat(60));
  if (pending.length) {
    log(`待补齐：${pending.map((s) => s.target.name).join('、')} 会在装配时同步官方 skill`);
  }
  const lcscMissing = lcscState.filter((s) => !s.ok);
  if (lcscMissing.length) {
    log(`待补齐：${lcscMissing.map((s) => s.target.name).join('、')} 未装 lcsc-agent，装配时自动下载`);
  }
  if (!lcscState.some((s) => s.hasKey) && !hasKeySource) {
    log(`待补凭据：还没立创 API Key —— 去 ${L.KEY_PORTAL} 生成，`
      + '用 --lcsc-key <key> 重跑一次即可写入（也可以先装完再用环境变量 LCSC_API_KEY）');
  }
  if (blockers.length) {
    log('未就绪：' + blockers.join('；'));
    log('跑 `node tools/bootstrap.js` 可自动补齐能补的部分。');
    process.exit(1);
  }
  log('检测通过。跑 `node tools/bootstrap.js` 完成装配。');
  process.exit(0);
}

// ───────────────────────── 5. 安装官方 skill
const primaryRoot = primary.target.dir;

if (NO_OFFICIAL) {
  log('\n5. 官方 skill —— 已指定 --no-official，跳过');
} else {
  log('\n5. 安装官方 skill');

  // 项目级安装不往用户仓库里塞官方 skill（几 MB，且会让工程 git 变脏）。
  // 六个 pcb-* skill 在项目级找不到同级 easyeda-eprj3 时，会回落到用户级目录探测。
  const projScope = res.scope === 'project';

  // 主目标：把缺的 clone 进去
  const todo = projScope ? [] : primary.official.filter((s) => !s.ok);

  if (projScope) {
    log('  · 项目级安装：官方 skill 不写进工程，用你用户级那一份（必要时会回落探测）');
  } else if (!todo.length) {
    log(`  · ${primary.target.name} 全部就位`);
  } else if (!gitOk) {
    bad('没有 git，无法自动 clone。手动执行：');
    for (const s of todo) {
      log(`    git clone --depth 1 ${repoUrl(s.repo)} "${path.join(primaryRoot, s.dir)}"`);
    }
  } else {
    const tmpRoot = path.join(primaryRoot, '.bootstrap-tmp');
    for (const s of todo) {
      const tmp = path.join(tmpRoot, s.repo);
      if (DRY) {
        log(`  ~ ${s.dir}：将 clone ${repoUrl(s.repo)} → ${primaryRoot}`);
        continue;
      }
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.mkdirSync(tmpRoot, { recursive: true });

        const cres = cloneRepo(repoUrl(s.repo), tmp, s.dir);
        if (!cres.ok) {
          const lines = cres.out.trim().split('\n').map((x) => x.trim()).filter(Boolean);
          const why = (lines.find((x) => /^(fatal|error):/i.test(x)) || lines[lines.length - 1] || '未知原因');
          bad(`${s.dir}：clone 失败 —— ${why}`);
          log(`    手动：git clone --depth 1 ${repoUrl(s.repo)} "${path.join(primaryRoot, s.dir)}"`);
          continue;
        }

        // 目录名以 SKILL.md 的 name 为准，保证和六个 pcb-* skill 的同级引用一致
        const nm = skillName(tmp) || s.dir;
        const dst = path.join(primaryRoot, nm);
        if (exists(dst)) {
          bad(`${nm}：目标已存在但不可用，未覆盖。确认后手动处理：${dst}`);
          continue;
        }
        fs.renameSync(tmp, dst);
        log(`  ✓ ${primary.target.name}：${nm} 已安装`);
      } catch (e) {
        bad(`${s.dir}：安装失败 —— ${e.message}`);
      } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
      }
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  // 其余目标：从主目标复制。六个 pcb-* skill 只在同根里找 easyeda-eprj3，
  // 官方 skill 缺一份，那边跑 mech.js 就直接报几何解析不可用。
  if (projScope) {
    // 见上：项目范围不复制
  } else if (DRY) {
    for (const s of stateByTarget) {
      if (s === primary) continue;
      log(`  ~ ${s.target.name}：将从主目标复制缺失的官方 skill`);
    }
  } else {
    for (const s of stateByTarget) {
      if (s === primary) continue;
      const copied = [];
      for (const o of s.official) {
        if (o.ok) continue;
        const srcDir = path.join(primaryRoot, o.dir);
        if (!exists(path.join(srcDir, 'SKILL.md'))) continue; // 主目标也没有，跳过
        const dstDir = path.join(s.target.dir, o.dir);
        try {
          fs.mkdirSync(s.target.dir, { recursive: true });
          fs.cpSync(srcDir, dstDir, { recursive: true });
          copied.push(o.dir);
        } catch (e) {
          bad(`${s.target.name}：复制 ${o.dir} 失败 —— ${e.message}`);
        }
      }
      if (copied.length) log(`  ✓ ${s.target.name}：从主目标补齐 ${copied.join('、')}`);
      else log(`  · ${s.target.name}：无可补齐项`);
    }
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
if (opts.ids.length) installArgs.push('--target', opts.ids.join(','));
installArgs.push('--scope', opts.scope);
if (opts.root) installArgs.push('--root', opts.root);
const ins = run(process.execPath, installArgs);
log(ins.out.trimEnd());
if (ins.code !== 0) {
  bad('本套件安装失败，后续步骤不再执行');
  process.exit(ins.code || 1);
}

// ───────────────────────── 7. 立创商城 skill
log('\n7. 立创商城 skill（lcsc-agent）');
const lcscReport = { ok: null, version: null, key: null, verify: null, mcp: null, error: null };

if (NO_LCSC) {
  log('  · 已指定 --no-lcsc，跳过');
} else {
  const projScope = res.scope === 'project';
  // 项目级不写凭据：那个目录会被 git 提交 / 被打包分享，key 进去就是泄漏。
  const writeKey = hasKeySource && !projScope;

  if (DRY) {
    log(`  ~ 下载 ${L.PACKAGE_URL}（约 110 KB）`);
    for (const s of lcscState) {
      log(`  ~ ${s.target.name}：${s.ok
        ? `已装 ${s.version ? 'v' + s.version : '（版本未知）'}，与包内版本不同才覆盖`
        : '将安装到 ' + s.dir}`);
    }
    if (writeKey) log('  ~ API Key 写入各目标的 <skill>/.credentials/lcsc_apikey（600），不动技能文件');
    else if (hasKeySource && projScope) log('  ~ 项目级：只装 skill，不写凭据（工程会被提交 / 分享）');
    else log('  ~ 没给 API Key：只装 skill，凭据留空');
    log('  ~ 给了 Key 就跑一次 tools/list 自检');
    if (REGISTER_MCP) log('  ~ 已指定 --register-mcp：把 lcsc MCP 条目写进已存在的客户端配置（先备份、写后校验）');
    else log('  ~ MCP 注册默认不做；要一起做加 --register-mcp，或事后跑 node tools/lcsc.js mcp-register');
  } else {
    // 下载与自检都放子进程：bootstrap 是同步脚本，且这样 key 只经环境变量传递。
    const cli = [path.join(__dirname, 'lcsc.js'), 'install'];
    for (const s of lcscState) cli.push('--roots', s.target.dir);
    if (!writeKey) cli.push('--no-key');
    cli.push('--json');

    const r = run(process.execPath, cli, {
      timeout: 180000,
      env: writeKey && lcscKey ? Object.assign({}, process.env, { LCSC_API_KEY: lcscKey }) : process.env,
    });
    let pkgOut = null;
    const brace = r.out.indexOf('{');
    if (brace >= 0) { try { pkgOut = JSON.parse(r.out.slice(brace)); } catch (e) { /* 下面按失败处理 */ } }

    if (!pkgOut) {
      lcscReport.ok = false;
      lcscReport.error = '下载或解压失败';
      bad('下载失败：' + (r.out.trim().split('\n').pop() || '未知原因'));
      log(`    手动：浏览器打开 ${L.PACKAGE_URL} 下载，解压后把 lcsc-agent 整个目录放进 skills 根`);
    } else {
      lcscReport.ok = pkgOut.ok;
      lcscReport.version = pkgOut.version;
      lcscReport.key = writeKey ? 'written' : 'none';
      log(`  ✓ 包 v${pkgOut.version || '?'} / ${Math.round((pkgOut.bytes || 0) / 1024)} KB / ${pkgOut.roots[0] ? pkgOut.roots[0].files : '?'} 个文件`);
      for (const o of pkgOut.roots) {
        const name = (lcscState.find((s) => s.target.dir === o.root) || {}).target;
        if (o.ok) log(`  ✓ ${name ? name.name : o.root}：${o.key === 'written' ? '已装，凭据已写入' : o.key === 'kept' ? '已装，沿用已有凭据' : '已装'}`);
        else bad(`${name ? name.name : o.root}：${o.error}`);
      }
      if (writeKey) log('  · Key 只落在本地凭据文件，不进环境变量、不进对话');
    }

    // 连通自检。只有 Skill 已装且拿得到凭据才跑；没有 key 就如实说，不装作能用。
    const lcscMain = path.join(primary.target.dir, L.SKILL_DIR);
    const haveKey = writeKey || !!L.readKey(lcscMain);
    if (!exists(path.join(lcscMain, 'SKILL.md'))) {
      bad('主目标没有 lcsc-agent，无法自检');
      lcscReport.verify = { ok: false, reason: 'not-installed' };
    } else if (!haveKey) {
      log('  · 没有凭据，跳过连通自检');
      log(`    去 ${L.KEY_PORTAL} 生成 key，再跑：node tools/bootstrap.js --lcsc-key <key> --no-official --no-tests`);
      lcscReport.verify = { ok: false, reason: 'no-key' };
    } else {
      const v = run(process.execPath, [path.join(__dirname, 'lcsc.js'), 'verify', '--roots', lcscMain, '--json'], { timeout: 60000 });
      let vj = null;
      const vb = v.out.indexOf('{');
      if (vb >= 0) { try { vj = JSON.parse(v.out.slice(vb)); } catch (e) { /* 按失败处理 */ } }
      lcscReport.verify = vj || { ok: false, reason: 'no-output' };
      if (vj && vj.ok) {
        log(`  ✓ 连通自检通过：${vj.tools.length} 个工具齐全${vj.sessionId ? '（会话已建立）' : ''}`);
      } else {
        bad('连通自检未通过：' + ((vj && vj.error) || '无返回'));
      }
    }

    if (REGISTER_MCP) {
      const r = run(process.execPath, [
        path.join(__dirname, 'lcsc.js'), 'mcp-register', '--roots', primary.target.dir, '--json',
      ], { timeout: 60000 });
      let out = null;
      const b = r.out.indexOf('{');
      if (b >= 0) { try { out = JSON.parse(r.out.slice(b)); } catch (e) { /* 按失败处理 */ } }
      lcscReport.mcp = out || { ok: false, error: '无返回' };
      if (!out) {
        bad('MCP 注册未返回结果：' + (r.out.trim().split('\n').pop() || '未知原因'));
      } else {
        for (const row of out.rows) {
          const badRow = row.status === 'failed' || row.status === 'invalid' || row.status === 'unreadable';
          log(`  ${row.applied ? '✓' : badRow ? '✗' : '·'} MCP → ${row.name}：${row.error || row.detail || row.status}`);
          if (row.backup) log(`      备份：${row.backup}${row.rolledBack ? '（已自动回滚）' : ''}`);
        }
        if (!out.ok) bad('有客户端的 MCP 条目未写入，见上');
      }
    } else {
      log('  · MCP 注册要改各家客户端自己的配置文件，默认不代改：');
      log('    先看现状：node tools/lcsc.js mcp-list');
      log('    确认后写入：node tools/lcsc.js mcp-register --roots <skills根>   （先备份、失败回滚）');
      log('    或装配时顺带做：node tools/bootstrap.js --register-mcp');
    }
  }
}

if (DRY) {
  log('\n--dry-run 结束，未做任何改动。');
  process.exit(0);
}

// ───────────────────────── 8. 回归测试
let testsOk = null;
if (NO_TESTS) {
  log('\n8. 回归测试 —— 已指定 --no-tests，跳过');
} else {
  log('\n8. 回归测试');

  // 8a 六个 skill 的领域用例
  const testFile = path.join(primaryRoot, 'pcb-flow', 'tests', 'all.js');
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

  // 8b 装配器自己的用例（多目标解析、不写盘、不覆盖）。只在仓库里跑得到。
  const toolsTests = path.join(repoRoot, 'tools', 'tests', 'run.js');
  if (exists(toolsTests)) {
    const r = run(process.execPath, [toolsTests], { timeout: 300000 });
    const line = r.out.trimEnd().split('\n').filter((x) => /→\s*\d+ 通过/.test(x)).pop();
    log('  装配器自测：' + (line ? line.trim() : '输出异常'));
    if (r.code !== 0) {
      testsOk = false;
      bad('装配器自测未全绿');
    }
  }
}

// ───────────────────────── 9. 装配报告
const report = {
  schema: 'pcb-agent-assembly/1',
  at: new Date().toISOString(),
  platform: `${process.platform} ${process.arch}`,
  node: nodeVer,
  minEdaVersion: MIN_EDA_VERSION,
  scope: res.scope,
  targets: stateByTarget.map((s) => ({
    id: s.target.id,
    name: s.target.name,
    dir: s.target.dir,
    detected: !!s.target.detected,
    primary: s === primary,
    officialSkills: s.official.map((o) => ({
      dir: o.dir, repo: o.repo, role: o.role, installed: o.ok, commit: o.commit, remote: o.remote,
    })),
  })),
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
  ourSkills: ourState.map((s) => ({ target: s.target, name: s.name, installed: true })),
  lcsc: {
    skipped: NO_LCSC,
    ok: lcscReport.ok,
    version: lcscReport.version,
    key: lcscReport.key,
    endpoint: L.MCP_ENDPOINT,
    verify: lcscReport.verify,
    targets: lcscState.map((s) => ({
      id: s.target.id, dir: s.dir, installed: s.ok, version: s.version, hasKey: s.hasKey,
    })),
  },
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
const primaryStill = res.scope === 'project'
  ? []
  : primary.official.filter((o) => o.role === 'required' && !exists(path.join(primary.target.dir, o.dir, 'SKILL.md')));
if (primaryStill.length) problems.push('主目标仍缺必需官方 skill：' + primaryStill.map((o) => o.dir).join('、'));
if (testsOk === false) problems.push('回归测试未全绿');
// 立创 skill 装不上要报出来：S2 没有它就只能靠猜型号参数，不该悄悄降级。
if (!NO_LCSC && lcscReport.ok === false) problems.push('立创商城 skill 未装上（S2 选型拿不到价格 / 参数）');
if (lcscReport.verify && lcscReport.verify.reason === 'auth') {
  problems.push('立创 API Key 无效或过期（去 ' + L.KEY_PORTAL + ' 重新生成）');
}

// 次目标缺官方 skill 只提示不判失败：它能装、能跑本套件，只是 mech.js 那边会降级。
const degraded = res.scope === 'project' ? [] : targets.filter((t) => OFFICIAL.some((o) => o.role === 'required'
  && !exists(path.join(t.dir, o.dir, 'SKILL.md'))));

if (problems.length) {
  log('装配完成，但有以下问题：');
  for (const p of problems) log('  ✗ ' + p);
  process.exit(1);
}

if (degraded.length) {
  log('提示：以下目标缺官方 skill，那儿的 mech.js 会报"几何解析不可用"：');
  for (const t of degraded) log(`  · ${t.name}（${t.dir}）`);
  log('  手动补：把主目标的 easyeda-* 目录整个拷过去即可');
}

log(`装配完成（${targets.length} 个目标：${targets.map((t) => t.name).join('、')}）。可以开始用了：`);
if (targets.length > 3) {
  log('  （装得多是因为探测到多个 Agent。只想要某一家：--target claude,workbuddy）');
}
log(`  node "${path.join(primaryRoot, 'pcb-flow', 'scripts', 'flow.js')}" status --project <工程>`);
if (!NO_LCSC && lcscReport.verify && lcscReport.verify.ok) {
  log('  立创取价（凭据已就位，改锁前先 --show 看现状）：');
  log(`    node "${path.join(primaryRoot, 'pcb-requirements', 'scripts', 'fetch-price.js')}" --lock <工程>/selection.lock.json --lcsc C2906290 --live`);
}
