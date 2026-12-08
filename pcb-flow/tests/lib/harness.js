'use strict';
/**
 * harness.js — 四个 pcb-* skill 回归测试共用的小工具。
 *
 * 设计取向（来自 2026-12-04 返工 8 轮的教训）：
 *   - 测的是"该拦的必须拦住"，不是"能跑通"。每个用例都要断言具体的
 *     exit code 或 finding code，断言"没有报错"等于没测。
 *   - 全部用合成 fixture，写进系统临时目录，跑完清理。绝不读写真实工程。
 *   - 失败必须非零退出，否则 CI/习惯性手跑都会漏掉。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

/** ~/.workbuddy/skills */
const SKILLS = path.resolve(__dirname, '..', '..', '..');

function skillScript(skill, file) {
  return path.join(SKILLS, skill, 'scripts', file);
}

/** 建临时目录。调用方负责 rmrf；漏了也有退出兜底。 */
const _tmps = [];
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  _tmps.push(d);
  return d;
}

function rmrf(d) {
  if (!d) return;
  const i = _tmps.indexOf(d);
  if (i > -1) _tmps.splice(i, 1);
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* 已不存在 */ }
}

// 兜底：某个用例漏了 finally 也不许把垃圾留在系统临时目录里
process.on('exit', () => { for (const d of [..._tmps]) rmrf(d); });

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

/** 跑一个 node 脚本，只取 exit code / stdout / stderr / 解析后的 JSON。 */
function run(script, args, opts = {}) {
  const r = cp.spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env || {}) },
  });
  let json = null;
  try { json = JSON.parse(r.stdout || ''); } catch (e) { json = null; }
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json };
}

/** 改文件 mtime（秒级，Windows 也认）。 */
function touch(file, iso) {
  const t = new Date(iso);
  fs.utimesSync(file, t, t);
}

// ---------------------------------------------------------------- 断言
class AssertionError extends Error {}

function fail(msg) { throw new AssertionError(msg); }

function ok(cond, msg) { if (!cond) fail(msg); }

function eq(actual, expected, msg) {
  if (actual !== expected) fail(`${msg}\n      期望: ${JSON.stringify(expected)}\n      实际: ${JSON.stringify(actual)}`);
}

function code(r, expected, msg) {
  if (r.code !== expected) {
    fail(`${msg}\n      期望 exit ${expected}，实际 ${r.code}\n      stdout: ${(r.stdout || '').slice(0, 400)}\n      stderr: ${(r.stderr || '').slice(0, 400)}`);
  }
}

/** findings 里必须出现指定 code（可带级别）。 */
function hasCode(list, codeWanted, msg, level) {
  const arr = Array.isArray(list) ? list : [];
  const hit = arr.find((f) => f && f.code === codeWanted && (level === undefined || f.level === level));
  if (!hit) {
    const got = arr.map((f) => `${f && f.code}:${f && f.level}`).join(' ') || '(空)';
    fail(`${msg}\n      期望出现 ${codeWanted}${level ? `:${level}` : ''}\n      实际: ${got}`);
  }
  return hit;
}

/** findings 里不许出现指定 code。 */
function noCode(list, codeWanted, msg) {
  const arr = Array.isArray(list) ? list : [];
  const hit = arr.find((f) => f && f.code === codeWanted);
  if (hit) fail(`${msg}\n      不该出现 ${codeWanted}，却出现: ${JSON.stringify(hit).slice(0, 300)}`);
}

// ---------------------------------------------------------------- 套件
class Suite {
  constructor(name) {
    this.name = name;
    this.cases = [];
    this.passed = 0;
    this.failed = [];
  }

  test(title, fn) { this.cases.push({ title, fn }); }

  runAll() {
    console.log(`\n━━ ${this.name} ━━`);
    for (const c of this.cases) {
      try {
        c.fn();
        this.passed += 1;
        console.log(`  ✓ ${c.title}`);
      } catch (e) {
        this.failed.push({ title: c.title, err: e });
        const isAssert = e instanceof AssertionError;
        console.log(`  ✗ ${c.title}`);
        console.log(`      ${(e.message || String(e)).split('\n').join('\n      ')}`);
        if (!isAssert && e.stack) console.log(`      ${e.stack.split('\n').slice(1, 4).join('\n      ')}`);
      }
    }
    console.log(`  → ${this.passed} 通过 / ${this.failed.length} 失败`);
    return this.failed.length;
  }
}

module.exports = {
  SKILLS, skillScript, mkTmp, rmrf, write, run, touch,
  ok, eq, code, hasCode, noCode, fail, AssertionError, Suite,
};
