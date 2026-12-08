'use strict';
/**
 * tools/ 自测：目标探测 + 安装器 + 非 WorkBuddy 根下的同级依赖解析。
 *
 *   node tools/tests/run.js
 *
 * 只在仓库里跑（依赖 pcb-flow/tests/lib/harness），不随 skill 安装。
 * 断言全部落在具体行为上：装没装、写没写盘、退出码、finding code。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const H = require('../../pcb-flow/tests/lib/harness');
const T = require('../targets');

const ROOT = path.resolve(__dirname, '..', '..');
const INSTALL = path.join(ROOT, 'tools', 'install.js');
const BOOTSTRAP = path.join(ROOT, 'tools', 'bootstrap.js');
const s = new H.Suite('tools');

/** 造一个假 HOME，里面只有指定 Agent 的配置根。 */
function fakeHome(agents) {
  const d = H.mkTmp('home');
  for (const a of agents) fs.mkdirSync(path.join(d, a), { recursive: true });
  return d;
}

function node(script, argv, env) {
  const r = cp.spawnSync(process.execPath, [script, ...argv], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, env || {}),
    timeout: 120000,
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function has(p) { try { return fs.existsSync(p); } catch (e) { return false; } }

// ---------------------------------------------------------------- 探测
s.test('detect：只把有配置根的 Agent 算作已装', () => {
  const home = fakeHome(['.claude', '.cursor']);
  try {
    const rows = T.detect({ home });
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    H.eq(by.claude.detected, true, '有 ~/.claude 应判为已装');
    H.eq(by.cursor.detected, true, '有 ~/.cursor 应判为已装');
    H.eq(by.codex.detected, false, '没有 ~/.codex 不该判为已装');
    H.eq(by.claude.homeSkills, path.join(home, '.claude', 'skills'), '用户级 skills 路径应基于该 HOME');
  } finally { H.rmrf(home); }
});

s.test('detect：不写盘（无配置根也不创建目录）', () => {
  const home = fakeHome([]);
  try {
    T.detect({ home });
    H.eq(fs.readdirSync(home).length, 0, 'detect 不该创建任何目录');
  } finally { H.rmrf(home); }
});

s.test('resolve 默认：只返回探测到的目标', () => {
  const home = fakeHome(['.claude', '.cursor', '.workbuddy']);
  const root = H.mkTmp('proj');
  try {
    const r = T.resolve({ home, root, envDir: '' });
    H.ok(r.ok, '应解析成功');
    H.eq(r.targets.map((t) => t.id).sort().join(','), 'claude,cursor,workbuddy', '应正好这三个');
    H.eq(r.scope, 'user', '默认用户级');
  } finally { H.rmrf(home); H.rmrf(root); }
});

s.test('resolve：一个都没探测到 → 失败并给出候选，不瞎猜目录', () => {
  const home = fakeHome([]);
  const root = H.mkTmp('proj');
  try {
    const r = T.resolve({ home, root, envDir: '' });
    H.eq(r.ok, false, '没有目标必须失败');
    H.ok(/没有探测到/.test(r.error), `错误信息要说清原因，实际：${r.error}`);
    H.ok(Array.isArray(r.candidates) && r.candidates.length >= 10, '应回传候选表供选择');
  } finally { H.rmrf(home); H.rmrf(root); }
});

s.test('resolve --target all：全部候选都进目标（无论探测到没）', () => {
  const home = fakeHome([]);
  const root = H.mkTmp('proj');
  try {
    const r = T.resolve({ home, root, envDir: '', ids: ['all'] });
    H.ok(r.ok, '应成功');
    H.eq(r.targets.length, T.CANDIDATES.length, '应等于候选表长度');
  } finally { H.rmrf(home); H.rmrf(root); }
});

s.test('resolve --target 未知 id → 失败并列出可用 id', () => {
  const home = fakeHome(['.claude']);
  const root = H.mkTmp('proj');
  try {
    const r = T.resolve({ home, root, envDir: '', ids: ['qoder'] });
    H.eq(r.ok, false, '未知目标必须失败');
    H.ok(/未知目标/.test(r.error) && /claude/.test(r.error), `应提示可用 id，实际：${r.error}`);
  } finally { H.rmrf(home); H.rmrf(root); }
});

s.test('resolve：PCB_SKILLS_DIR 独占，忽略 --target 与探测结果', () => {
  const home = fakeHome(['.claude']);
  const root = H.mkTmp('proj');
  const custom = path.join(root, 'anywhere');
  try {
    const r = T.resolve({ home, root, envDir: custom, ids: ['claude', 'cursor'] });
    H.ok(r.ok, '应成功');
    H.eq(r.targets.length, 1, '自定义目录只应产生一个目标');
    H.eq(r.targets[0].id, 'custom', '应标为 custom');
    H.eq(r.targets[0].dir, path.resolve(custom), '路径应被 resolve');
  } finally { H.rmrf(home); H.rmrf(root); }
});

s.test('resolve --scope project：没有项目级目录的 Agent 直接拒绝', () => {
  const home = fakeHome(['.claude']);
  const root = H.mkTmp('proj');
  try {
    const r = T.resolve({ home, root, envDir: '', ids: ['openclaw'], scope: 'project' });
    H.eq(r.ok, false, 'openclaw 只有用户级，项目级必须报错');
    H.ok(/项目级/.test(r.error), `错误应指明 scope 问题，实际：${r.error}`);
  } finally { H.rmrf(home); H.rmrf(root); }
});

s.test('resolve --scope project：装到工程内的 .claude/skills', () => {
  const home = fakeHome([]);
  const root = H.mkTmp('proj');
  try {
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
    const r = T.resolve({ home, root, envDir: '', scope: 'project' });
    H.ok(r.ok, '工程里已有 .claude 应能解析');
    H.eq(r.targets[0].dir, path.join(root, '.claude', 'skills'), '应指向工程内的 skills');
  } finally { H.rmrf(home); H.rmrf(root); }
});

s.test('parseArgs：--target a,b 与 --target=a 等价，--scope 非法直接报错', () => {
  H.eq(T.parseArgs(['--target', 'claude,cursor']).ids.join(','), 'claude,cursor', '逗号分隔应拆开');
  H.eq(T.parseArgs(['--target=claude']).ids.join(','), 'claude', '= 形式应支持');
  H.eq(T.parseArgs(['--scope', 'project']).scope, 'project', 'scope 应被识别');
  H.ok(!!T.parseArgs(['--scope', 'global']).error, '非法 scope 应报错，不能静默当 user');
  H.ok(!!T.parseArgs(['--target']).error, '--target 后面没值应报错');
});

// ---------------------------------------------------------------- 安装
s.test('install：装进指定目标，四个 skill 齐全', () => {
  const home = fakeHome(['.claude']);
  try {
    const r = node(INSTALL, ['--target', 'claude'], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: '' });
    H.eq(r.code, 0, `应退出 0，实际：${r.out.slice(-400)}`);
    for (const name of ['pcb-requirements', 'pcb-layout-rules', 'pcb-design-review', 'pcb-flow']) {
      H.ok(has(path.join(home, '.claude', 'skills', name, 'SKILL.md')), `${name} 应装到 ~/.claude/skills`);
    }
    H.eq(has(path.join(home, '.workbuddy')), false, '没指定 workbuddy 就不该写它的目录');
  } finally { H.rmrf(home); }
});

s.test('install --dry-run：不写盘', () => {
  const home = fakeHome(['.claude']);
  try {
    const r = node(INSTALL, ['--target', 'claude', '--dry-run'], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: '' });
    H.eq(r.code, 0, '应退出 0');
    H.eq(has(path.join(home, '.claude', 'skills', 'pcb-flow')), false, '--dry-run 不许创建目录');
  } finally { H.rmrf(home); }
});

s.test('install：已存在默认跳过，不覆盖用户改动；--force 才覆盖', () => {
  const home = fakeHome(['.claude']);
  const marker = path.join(home, '.claude', 'skills', 'pcb-flow', 'LOCAL-EDIT.txt');
  try {
    node(INSTALL, ['--target', 'claude'], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: '' });
    H.write(marker, 'local');

    let r = node(INSTALL, ['--target', 'claude'], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: '' });
    H.eq(r.code, 0, '重复安装应退出 0');
    H.ok(has(marker), '不带 --force 不许抹掉已有内容');

    r = node(INSTALL, ['--target', 'claude', '--force'], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: '' });
    H.eq(r.code, 0, '--force 应退出 0');
    H.eq(has(marker), false, '--force 应是整目录覆盖');
  } finally { H.rmrf(home); }
});

s.test('install --list-targets：只列表，退出 0，不写盘', () => {
  const home = fakeHome(['.cursor']);
  try {
    const r = node(INSTALL, ['--list-targets'], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: '' });
    H.eq(r.code, 0, '应退出 0');
    H.ok(/cursor/.test(r.out) && /已装/.test(r.out), '列表里应出现 cursor 且标为已装');
    H.eq(has(path.join(home, '.cursor', 'skills')), false, '列表模式不许创建目录');
  } finally { H.rmrf(home); }
});

s.test('install：PCB_SKILLS_DIR 指哪装哪（非 Agent 目录也能用）', () => {
  const home = fakeHome([]);
  const root = H.mkTmp('custom');
  const dir = path.join(root, 'deep', 'skills');
  try {
    const r = node(INSTALL, [], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: dir });
    H.eq(r.code, 0, `应退出 0，实际：${r.out.slice(-300)}`);
    H.ok(has(path.join(dir, 'pcb-flow', 'SKILL.md')), '应装到环境变量指的目录（含嵌套路径自动创建）');
  } finally { H.rmrf(home); H.rmrf(root); }
});

s.test('bootstrap --check：假 HOME 下不写盘，且如实报未就绪', () => {
  const home = fakeHome(['.claude']);
  try {
    const r = node(BOOTSTRAP, ['--check'], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: '' });
    H.eq(r.code, 1, '缺客户端与官方 skill，--check 必须非零退出');
    H.eq(has(path.join(home, '.claude', 'skills')), false, '--check 不许装任何东西');
  } finally { H.rmrf(home); }
});

// ---------------------------------------------------------------- 非 WorkBuddy 根
s.test('flow.js：装在任意 skills 根下都能找到同级上游脚本（不依赖 ~/.workbuddy）', () => {
  const F = require('../../pcb-flow/tests/lib/fixtures');
  const home = fakeHome([]);                       // 假 HOME 里没有 .workbuddy
  const root = H.mkTmp('altroot');
  const skillsRoot = path.join(root, 'skills');
  try {
    fs.cpSync(path.join(ROOT, 'pcb-flow'), path.join(skillsRoot, 'pcb-flow'), { recursive: true });
    // 上游 stub：只证明"被找到并调用了"，不判内容
    const stub = (skill, file, body) => H.write(path.join(skillsRoot, skill, 'scripts', file), body);
    stub('pcb-requirements', 'req.js', 'process.stdout.write(JSON.stringify({ok:true}));process.exit(0);');
    stub('pcb-requirements', 'select.js', 'process.stdout.write(JSON.stringify({frozen:true,blocking:[]}));process.exit(0);');
    stub('pcb-layout-rules', 'mech.js', 'process.stdout.write(JSON.stringify({ok:true,findings:[]}));process.exit(0);');
    stub('pcb-design-review', 'review.js', 'process.stdout.write(JSON.stringify({ok:true,findings:[]}));process.exit(0);');

    // 有交接物才会真的去调上游：req.json + 已冻结的锁
    const proj = path.join(root, 'proj');
    H.write(path.join(proj, 'req.json'), F.goodReq());
    H.write(path.join(proj, 'selection.lock.json'), F.goodLock());

    const r = cp.spawnSync(process.execPath,
      [path.join(skillsRoot, 'pcb-flow', 'scripts', 'flow.js'), 'status', '--project', proj, '--json'],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, PCB_REQUIREMENTS_SCRIPTS: '', PCB_LAYOUT_RULES_SCRIPTS: '', PCB_DESIGN_REVIEW_SCRIPTS: '' } });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch (e) { /* 下面断言 */ }
    H.ok(!!json, `应输出 JSON，实际：${(r.stdout || r.stderr || '').slice(0, 200)}`);
    H.eq(json.gates.req.available, true, '同级 req.js 应被找到');
    H.eq(json.gates.select.available, true, '同级 select.js 应被找到');
    H.noCode(json.findings, 'F013', '同级目录齐全时不该报脚本不可用');
  } finally { H.rmrf(home); H.rmrf(root); }
});

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
