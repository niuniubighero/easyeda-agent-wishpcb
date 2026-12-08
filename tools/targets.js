'use strict';
/**
 * targets.js — 目标 Agent 探测与 skills 目录解析。
 *
 * 为什么要有这一层：SKILL.md 是开放标准，同一份 skill 目录塞进
 * `~/.claude/skills`、`~/.codex/skills`、`~/.cursor/skills` 都能直接用。
 * 本套件不是 WorkBuddy 专属，安装器就不许只认一个目录。
 *
 * 三条原则：
 *   1. **靠实证探测，不靠猜。** 候选表里只写路径；某家 Agent 是否装了，
 *      看它自己的配置根（`~/.claude` 这种）在不在。不在就不往里写。
 *   2. **默认装到所有探测到的 Agent**，一次到位。不想全装用 `--target`。
 *   3. **显式指定独占。** PCB_SKILLS_DIR / --target 一旦给了，就只认它，
 *      不静默回退到默认目标 —— 否则"我以为装这儿了"永远发现不了。
 *
 * 目录依据（2026-12-08 核对）：
 *   verified:true  已核对官方文档
 *   verified:false 社区整理，未逐一核对官方文档；探测到才会写入，风险可控
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = process.env.HOME || process.env.USERPROFILE || (os.homedir ? os.homedir() : '') || '';

/**
 * home    —— HOME 下的 Agent 配置根（相对路径，可带子目录）
 * project —— 工程根下的配置根；null 表示该项目级目录不存在或不建议写
 */
const CANDIDATES = [
  { id: 'workbuddy', name: 'WorkBuddy', home: '.workbuddy', project: '.workbuddy', verified: true },
  { id: 'claude', name: 'Claude Code', home: '.claude', project: '.claude', verified: true },
  { id: 'codex', name: 'Codex CLI', home: '.codex', project: '.codex', verified: true },
  { id: 'cursor', name: 'Cursor', home: '.cursor', project: '.cursor', verified: true },
  { id: 'agents', name: '通用 .agents 根', home: '.agents', project: '.agents', verified: true,
    note: 'Cursor / Codex / Antigravity / OpenClaw 都会读；最省事的公共位置' },
  { id: 'gemini', name: 'Gemini CLI', home: '.gemini', project: '.gemini', verified: true },
  { id: 'opencode', name: 'OpenCode', home: '.config/opencode', project: '.opencode', verified: false },
  { id: 'openclaw', name: 'OpenClaw', home: '.openclaw', project: null, verified: false,
    note: '项目级目录是 <工作区>/skills，会与工程目录混淆，故只支持用户级' },
  { id: 'cline', name: 'Cline', home: '.cline', project: '.cline', verified: false },
  { id: 'roo', name: 'Roo Code', home: '.roo', project: '.roo', verified: false },
  { id: 'windsurf', name: 'Windsurf', home: '.windsurf', project: '.windsurf', verified: false },
  { id: 'trae', name: 'Trae', home: '.trae', project: '.trae', verified: false },
  { id: 'kiro', name: 'Kiro', home: '.kiro', project: '.kiro', verified: false },
  { id: 'continue', name: 'Continue', home: '.continue', project: '.continue', verified: false },
  { id: 'goose', name: 'Goose', home: '.goose', project: '.goose', verified: false },
];

function exists(p) {
  try { return fs.existsSync(p); } catch (e) { return false; }
}

/** 逐个候选算状态。不写盘、不建目录。opts.home 只给测试用，正常运行读环境。 */
function detect(opts) {
  const root = (opts && opts.root) || process.cwd();
  const hm = (opts && opts.home) || HOME;
  return CANDIDATES.map((c) => {
    const homeRoot = hm ? path.join(hm, c.home) : null;
    const projectRoot = c.project ? path.join(root, c.project) : null;
    return {
      id: c.id,
      name: c.name,
      verified: c.verified !== false,
      note: c.note || null,
      homeRoot,
      projectRoot,
      detected: !!(homeRoot && exists(homeRoot)) || !!(projectRoot && exists(projectRoot)),
      detectedBy: homeRoot && exists(homeRoot) ? 'home' : (projectRoot && exists(projectRoot) ? 'project' : null),
      homeSkills: homeRoot ? path.join(homeRoot, 'skills') : null,
      projectSkills: projectRoot ? path.join(projectRoot, 'skills') : null,
    };
  });
}

/**
 * 解析安装目标。
 *   opts.envDir  PCB_SKILLS_DIR 的值（默认读环境变量）；给了就独占
 *   opts.ids     --target 的 id 列表；支持 'all'
 *   opts.scope   'user' | 'project'
 *   opts.root    工程根（project 范围用）
 * 返回 { ok, targets:[{id,name,dir,detected}], scope, error }
 */
function resolve(opts) {
  const o = opts || {};
  const root = path.resolve(o.root || process.cwd());
  const scope = o.scope === 'project' ? 'project' : 'user';
  const envDir = o.envDir === undefined ? process.env.PCB_SKILLS_DIR : o.envDir;

  if (envDir) {
    return {
      ok: true, scope: 'custom',
      targets: [{ id: 'custom', name: 'PCB_SKILLS_DIR', dir: path.resolve(envDir), detected: true }],
      note: 'PCB_SKILLS_DIR 已指定，只装这一处（不额外写默认目录）',
    };
  }

  const all = detect({ root, home: o.home });
  let picked;
  let why;

  if (o.ids && o.ids.length) {
    if (o.ids.includes('all')) {
      picked = all;
      why = '--target all：所有候选目录';
    } else {
      const unknown = o.ids.filter((id) => !all.some((c) => c.id === id));
      if (unknown.length) {
        return { ok: false, error: `未知目标：${unknown.join(', ')}。可用：${all.map((c) => c.id).join(' ')}（或 all）` };
      }
      if (scope === 'project') {
        const noProj = o.ids.filter((id) => !all.find((c) => c.id === id).projectRoot);
        if (noProj.length) {
          return { ok: false, error: `这些目标没有项目级目录：${noProj.join(', ')}。改用 --scope user` };
        }
      }
      picked = all.filter((c) => o.ids.includes(c.id));
      why = '--target 指定';
    }
  } else {
    picked = all.filter((c) => c.detected);
    why = '自动探测（找到配置根的 Agent）';
    if (scope === 'project') {
      picked = all.filter((c) => c.projectRoot && exists(c.projectRoot));
      why = '自动探测（工程里已有配置根）';
    }
  }

  const targets = picked
    .map((c) => ({
      id: c.id,
      name: c.name,
      detected: c.detected,
      dir: scope === 'project' ? c.projectSkills : c.homeSkills,
    }))
    .filter((t) => t.dir);

  if (!targets.length) {
    return {
      ok: false,
      error: scope === 'project'
        ? `工程里没有可识别的 Agent 配置根（${root}）。先在该工程里用过某个 Agent，或显式 --target <id>`
        : '没有探测到任何 Agent 的配置根。手动指定：--target all，'
          + `或 --target ${CANDIDATES.slice(0, 3).map((c) => c.id).join('/')}，或设 PCB_SKILLS_DIR=<绝对路径>`,
      candidates: all.map((c) => ({ id: c.id, name: c.name, homeRoot: c.homeRoot, verified: c.verified })),
    };
  }

  return { ok: true, scope, targets, why, note: null };
}

/** 打印候选表（给 --list-targets 和报错时用）。 */
function formatTable(rows, log) {
  const say = log || console.log;
  const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - String(s).length));
  say('  ' + pad('id', 12) + pad('Agent', 18) + pad('状态', 8) + '用户级目录');
  for (const r of rows) {
    const state = r.detected ? '已装' : '未探测';
    say('  ' + pad(r.id, 12) + pad(r.name, 18) + pad(state, 8) + (r.homeSkills || '-')
      + (r.verified === false ? '  [路径未核对官方文档]' : ''));
  }
}

/** 从命令行数组里摘安装相关参数，各工具共用。 */
function parseArgs(args) {
  const out = { ids: [], scope: 'user', json: false, root: null };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--target') {
      const v = args[i + 1];
      if (!v || v.startsWith('--')) { out.error = '--target 后面缺 id'; break; }
      out.ids.push(...v.split(',').map((x) => x.trim()).filter(Boolean));
      i += 1;
    } else if (a.startsWith('--target=')) {
      out.ids.push(...a.slice(9).split(',').map((x) => x.trim()).filter(Boolean));
    } else if (a === '--scope') {
      const v = args[i + 1];
      if (v !== 'user' && v !== 'project') { out.error = '--scope 只能是 user 或 project'; break; }
      out.scope = v;
      i += 1;
    } else if (a.startsWith('--scope=')) {
      const v = a.slice(8);
      if (v !== 'user' && v !== 'project') { out.error = '--scope 只能是 user 或 project'; break; }
      out.scope = v;
    } else if (a === '--root') {
      out.root = args[i + 1];
      i += 1;
    } else if (a === '--json') {
      out.json = true;
    }
  }
  return out;
}

module.exports = { HOME, CANDIDATES, detect, resolve, formatTable, parseArgs, exists };
