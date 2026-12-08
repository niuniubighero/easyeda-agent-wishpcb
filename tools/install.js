#!/usr/bin/env node
'use strict';
/**
 * 把本仓库的四个 skill 安装到 WorkBuddy 的 skills 目录。
 *
 *   node tools/install.js              安装（已存在则跳过，加 --force 覆盖）
 *   node tools/install.js --dry-run    只看会做什么
 *   node tools/install.js --check      只检查依赖，不安装
 *
 * 不做静默覆盖：目标已存在时默认跳过并提示，除非显式 --force。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SKILLS = ['pcb-requirements', 'pcb-layout-rules', 'pcb-design-review', 'pcb-flow'];
const DEP_SKILL = 'easyeda-eprj3';

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const FORCE = args.includes('--force');
const CHECK_ONLY = args.includes('--check');

const repoRoot = path.resolve(__dirname, '..');
const home = process.env.HOME || process.env.USERPROFILE || '';
const skillsDir = path.join(home, '.workbuddy', 'skills');

function log(s) { console.log(s); }
function warn(s) { console.log('  ! ' + s); }

if (!home) {
  console.error('读不到 HOME / USERPROFILE，无法定位 skills 目录。');
  process.exit(2);
}

// ---- 依赖检查
log('依赖检查');
const depDir = path.join(skillsDir, DEP_SKILL);
const depOk = fs.existsSync(path.join(depDir, 'scripts', 'lib', 'eprj3.js'));
if (depOk) {
  log(`  ✓ ${DEP_SKILL} 已就位：${depDir}`);
} else {
  warn(`${DEP_SKILL} 未安装 —— pcb-layout-rules 的 mech.js 与 pcb-requirements 的 req.js 依赖它的 scripts/lib`);
  warn('  不装也能装本仓库，但机械门禁与电气档复用会失效（mech.js 会报几何解析不可用）。');
  warn(`  装好后重跑本脚本，或用环境变量指路：EPRJ3_LIB / EPRJ3_INTAKE`);
}

if (CHECK_ONLY) {
  log('\n--check 模式，不执行安装。');
  process.exit(depOk ? 0 : 1);
}

// ---- 源校验
log('\n源目录校验');
for (const s of SKILLS) {
  const sk = path.join(repoRoot, s, 'SKILL.md');
  if (!fs.existsSync(sk)) {
    console.error(`  ✗ 仓库里缺 ${s}/SKILL.md`);
    process.exit(2);
  }
  log(`  ✓ ${s}`);
}

// ---- 安装
log(`\n目标：${skillsDir}`);
if (DRY) log('（--dry-run，不实际写入）');

let installed = 0;
let skipped = 0;

for (const s of SKILLS) {
  const src = path.join(repoRoot, s);
  const dst = path.join(skillsDir, s);
  const exists = fs.existsSync(dst);

  if (exists && !FORCE) {
    log(`  - ${s}：已存在，跳过（要覆盖加 --force）`);
    skipped += 1;
    continue;
  }

  if (DRY) {
    log(`  ~ ${s}：${exists ? '将覆盖' : '将安装'}`);
    continue;
  }

  try {
    if (exists) fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true });
    log(`  ✓ ${s}：${exists ? '已覆盖' : '已安装'}`);
    installed += 1;
  } catch (e) {
    console.error(`  ✗ ${s}：安装失败 —— ${e.message}`);
    process.exit(1);
  }
}

if (DRY) { log('\n未做任何改动。'); process.exit(0); }

log(`\n完成：安装 ${installed} 个，跳过 ${skipped} 个。`);
log('跑一遍回归确认没装坏：');
log('  node ~/.workbuddy/skills/pcb-flow/tests/all.js');
if (!depOk) warn(`${DEP_SKILL} 仍未就位，机械门禁相关用例可能失败。`);
