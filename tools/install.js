#!/usr/bin/env node
'use strict';
/**
 * 把本仓库的六个 skill 安装到各 Agent 的 skills 目录。
 *
 *   node tools/install.js                 装到所有探测到的 Agent（用户级）
 *   node tools/install.js --list-targets  只列候选与状态，不写盘
 *   node tools/install.js --target claude,cursor   只装指定的
 *   node tools/install.js --target all    所有候选（没探测到也建）
 *   node tools/install.js --scope project --root <工程>   装到工程的 .claude/skills 等
 *   node tools/install.js --dry-run       只看会做什么
 *   node tools/install.js --check         只检查依赖，不安装
 *   node tools/install.js --force         覆盖已装的本套件
 *
 * 不做静默覆盖：目标已存在时默认跳过并提示，除非显式 --force。
 * 只认实证：未探测到配置根的 Agent 不会被写入（除非 --target 点名或 all）。
 */

const fs = require('fs');
const path = require('path');
const T = require('./targets');

const SKILLS = ['pcb-requirements', 'pcb-exec', 'pcb-layout-rules', 'pcb-placement', 'pcb-design-review', 'pcb-flow'];
const DEP_SKILL = 'easyeda-eprj3';

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const FORCE = args.includes('--force');
const CHECK_ONLY = args.includes('--check');
const LIST_ONLY = args.includes('--list-targets');

const opts = T.parseArgs(args);
const repoRoot = path.resolve(__dirname, '..');

function log(s) { console.log(s); }
function warn(s) { console.log('  ! ' + s); }

if (opts.error) {
  console.error(opts.error);
  process.exit(2);
}

// ---- 候选表
if (LIST_ONLY) {
  log('候选目标（探测依据：Agent 自己的配置根是否存在）');
  T.formatTable(T.detect({ root: opts.root || process.cwd() }), log);
  log('\n用 --target <id,...> 或 --target all 指定；用 PCB_SKILLS_DIR=<绝对路径> 直指任意目录。');
  process.exit(0);
}

// ---- 解析目标
const res = T.resolve({ ids: opts.ids, scope: opts.scope, root: opts.root });
if (!res.ok) {
  console.error('目标解析失败：' + res.error);
  if (res.candidates) {
    log('\n候选：');
    T.formatTable(res.candidates.map((c) => Object.assign({}, c, { homeSkills: c.homeRoot && path.join(c.homeRoot, 'skills') })), log);
  }
  process.exit(2);
}

log(`目标范围：${res.scope === 'custom' ? '自定义' : res.scope === 'project' ? '工程级' : '用户级'}（${res.why || '环境变量'}）`);
log(`共 ${res.targets.length} 个目标`);
for (const t of res.targets) log(`  · ${t.name.padEnd(16)} ${t.dir}`);

// ---- 依赖检查（逐目标）
// 同级目录是首选，但不是唯一：mech.js / req.js 找不到同级 easyeda-eprj3 时，
// 会回落到各家 Agent 的用户级目录。所以这里区分"这层根下没有"和"整台机器都没有"，
// 后者才是真的装不全。
function hasDep(root) {
  return fs.existsSync(path.join(root, DEP_SKILL, 'scripts', 'lib', 'eprj3.js'));
}

const probeRoots = res.targets.map((t) => t.dir);
for (const c of T.CANDIDATES) {
  if (T.HOME) probeRoots.push(path.join(T.HOME, c.home, 'skills'));
}
const foundElsewhere = probeRoots.find((r) => hasDep(r)) || null;

log('\n依赖检查');
let anyDepOk = false;
for (const t of res.targets) {
  if (hasDep(t.dir)) { log(`  ✓ ${t.name}：${DEP_SKILL} 已就位`); anyDepOk = true; }
  else if (foundElsewhere) {
    log(`  · ${t.name}：该根下没有 ${DEP_SKILL}，运行时会回落到 ${foundElsewhere}`);
    anyDepOk = true;
  } else {
    warn(`${t.name}：缺 ${DEP_SKILL} —— 机械门禁与电气档复用会失效（mech.js 报"几何解析不可用"）`);
  }
}
if (!anyDepOk) {
  warn('本套件的 skill 按"同级目录"找 easyeda-eprj3。跑 node tools/bootstrap.js 会自动装到每个目标。');
  warn(`也可用环境变量指路：EPRJ3_LIB / EPRJ3_INTAKE（指向它的 scripts/lib）`);
}

if (CHECK_ONLY) {
  log('\n--check 模式，不执行安装。');
  process.exit(anyDepOk ? 0 : 1);
}

// ---- 源校验
log('\n源目录校验');
for (const s of SKILLS) {
  const sk = path.join(repoRoot, s, 'SKILL.md');
  if (!fs.existsSync(sk)) {
    console.error(`  ✗ 仓库里缺 ${s}/SKILL.md`);
    process.exit(2);
  }
}
log(`  ✓ ${SKILLS.length} 个 skill 源齐全`);

// ---- 安装
if (DRY) log('\n（--dry-run，不实际写入）');

const perTarget = [];
for (const t of res.targets) {
  const rec = { id: t.id, name: t.name, dir: t.dir, installed: [], skipped: [], failed: [] };
  for (const s of SKILLS) {
    const src = path.join(repoRoot, s);
    const dst = path.join(t.dir, s);
    const exists = fs.existsSync(dst);

    if (exists && !FORCE) {
      rec.skipped.push(s);
      continue;
    }
    if (DRY) { rec.installed.push(s + (exists ? '(覆盖)' : '')); continue; }

    try {
      fs.mkdirSync(t.dir, { recursive: true });
      if (exists) fs.rmSync(dst, { recursive: true, force: true });
      fs.cpSync(src, dst, { recursive: true });
      rec.installed.push(s);
    } catch (e) {
      rec.failed.push(`${s}: ${e.message}`);
    }
  }
  perTarget.push(rec);

  log(`\n  ${t.name}  →  ${t.dir}`);
  for (const s of rec.installed) log(`    ✓ ${s}`);
  for (const s of rec.skipped) log(`    - ${s}：已存在，跳过（要覆盖加 --force）`);
  for (const s of rec.failed) console.error(`    ✗ ${s}`);
}

const totalFail = perTarget.reduce((n, r) => n + r.failed.length, 0);

if (opts.json) {
  log('\n' + JSON.stringify({ schema: 'pcb-agent-install/1', scope: res.scope, targets: perTarget }, null, 2));
}

if (DRY) { log('\n未做任何改动。'); process.exit(totalFail ? 1 : 0); }

const totalIn = perTarget.reduce((n, r) => n + r.installed.length, 0);
const totalSkip = perTarget.reduce((n, r) => n + r.skipped.length, 0);
log(`\n完成：安装 ${totalIn} 项，跳过 ${totalSkip} 项，失败 ${totalFail} 项。`);

if (totalFail) process.exit(1);

const first = perTarget[0];
log('跑一遍回归确认没装坏：');
log(`  node "${path.join(first.dir, 'pcb-flow', 'tests', 'all.js')}"`);
if (!anyDepOk) warn(`${DEP_SKILL} 仍未就位，机械门禁相关用例可能失败。`);
