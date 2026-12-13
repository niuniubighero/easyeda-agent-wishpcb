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
s.test('install：装进指定目标，六个 skill 齐全', () => {
  const home = fakeHome(['.claude']);
  try {
    const r = node(INSTALL, ['--target', 'claude'], { HOME: home, USERPROFILE: home, PCB_SKILLS_DIR: '' });
    H.eq(r.code, 0, `应退出 0，实际：${r.out.slice(-400)}`);
    for (const name of ['pcb-requirements', 'pcb-exec', 'pcb-layout-rules', 'pcb-placement', 'pcb-design-review', 'pcb-flow']) {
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

// ---------------------------------------------------------------- 立创商城 skill
const zlib = require('zlib');
const Z = require('../zip');
const L = require('../lcsc');

/**
 * 造个最小 zip。CRC 一律填 0 —— 解压器只按中央目录长度 + deflate 还原，
 * 不校验 CRC（校验不通过也不该拦安装，包的真实性由 https 保证）。
 */
function makeZip(items) {
  const body = [];
  const cen = [];
  let offset = 0;
  for (const it of items) {
    const name = Buffer.from(it.name, 'utf8');
    const raw = Buffer.from(it.data, 'utf8');
    const data = it.deflate ? zlib.deflateRawSync(raw) : raw;
    const method = it.deflate ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    body.push(lh, name, data);
    cen.push(c, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(cen);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, cd, eocd]);
}

s.test('zip：store 与 deflate 两种条目都能还原（不依赖系统 unzip）', () => {
  const zip = makeZip([
    { name: 'a/store.txt', data: '原文中文', deflate: false },
    { name: 'b/deflate.txt', data: '压缩过的中文内容', deflate: true },
  ]);
  const out = Z.unzip(zip);
  H.eq(out.length, 2, '两个条目都要解出来');
  H.eq(out[0].data.toString('utf8'), '原文中文', 'store 应逐字节一致');
  H.eq(out[1].data.toString('utf8'), '压缩过的中文内容', 'deflate 应还原成原文');
});

s.test('zip：拒绝 ../ 与绝对路径，压缩包不能写到目标目录外', () => {
  let e1 = '';
  try { Z.safeJoin('/tmp/x', '../../etc/passwd'); } catch (e) { e1 = e.message; }
  H.ok(/穿越|\.\./.test(e1), `应拒绝 ..，实际：${e1}`);
  let e2 = '';
  try { Z.safeJoin('/tmp/x', 'C:/Windows/evil.dll'); } catch (e) { e2 = e.message; }
  H.ok(/绝对路径/.test(e2), `应拒绝盘符绝对路径，实际：${e2}`);
});

s.test('lcsc：包内没有 SKILL.md 就不当技能包', () => {
  const bad = makeZip([{ name: 'lcsc-agent/readme.txt', data: 'x' }]);
  let msg = '';
  try { L.readPackage(bad); } catch (e) { msg = e.message; }
  H.ok(/SKILL\.md/.test(msg), `应该说清缺 SKILL.md，实际：${msg}`);
});

s.test('lcsc：装包时跳过 .credentials，凭据只能由用户自己的 key 写', () => {
  const root = H.mkTmp('lcscroot');
  try {
    const pkg = L.readPackage(makeZip([
      { name: 'lcsc-agent/SKILL.md', data: '---\nname: lcsc-agent\n---\n', deflate: true },
      { name: 'lcsc-agent/_meta.json', data: '{"version":"9.9.9"}' },
      { name: 'lcsc-agent/.credentials/lcsc_apikey', data: 'packed-secret' },
    ]));
    H.eq(pkg.version, '9.9.9', '版本应取自 _meta.json');
    const r = L.install(root, pkg.entries);
    H.ok(has(path.join(r.dir, 'SKILL.md')), 'SKILL.md 应落地');
    H.ok(!has(path.join(r.dir, '.credentials', 'lcsc_apikey')), '包里的凭据文件不许装进来');
  } finally { H.rmrf(root); }
});

s.test('lcsc：凭据写入后能读回同一份值（值为假数据，仅验通路）', () => {
  const root = H.mkTmp('lcscroot');
  try {
    const dir = path.join(root, 'lcsc-agent');
    fs.mkdirSync(dir, { recursive: true });
    H.ok(!L.readKey(dir), '没写过时应返回 null，不能凭猜');
    const f = L.writeKey(dir, 'Bearer dummy-for-test');
    H.eq(path.basename(f), 'lcsc_apikey', '文件名按官方规范');
    H.eq(L.readKey(dir), 'dummy-for-test', '用户多写的 Bearer 前缀应被去掉');
  } finally { H.rmrf(root); }
});

// ---------------------------------------------------------------- MCP 注册
const M = require('../mcp-register');
const LCSC_CLI = path.join(ROOT, 'tools', 'lcsc.js');

/** 造个只含指定客户端配置文件的假 HOME。 */
function fakeMcpHome(files) {
  const d = H.mkTmp('mcphome');
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(d, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  return d;
}

const hasLcsc = (f) => /"lcsc"\s*:/.test(fs.readFileSync(f, 'utf8'));

s.test('mcp-register：配置文件不存在就不代建', () => {
  const home = fakeMcpHome({});
  try {
    const acts = M.plan({ home, key: 'dummy' });
    const cur = acts.find((a) => a.id === 'cursor');
    H.eq(cur.status, 'absent-file', '没有 mcp.json 必须报 absent-file');
    M.applyOne(cur, {});
    H.eq(fs.existsSync(path.join(home, '.cursor', 'mcp.json')), false, '绝不能替用户创建配置文件');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：写入条目 + 留备份 + 不动别人的键', () => {
  const home = fakeMcpHome({
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { other: { url: 'https://x' } }, theme: 'dark' }, null, 2),
  });
  try {
    const file = path.join(home, '.cursor', 'mcp.json');
    const a = M.plan({ home, key: 'dummy-key' }).find((x) => x.id === 'cursor');
    H.eq(a.status, 'add', '没有 lcsc 时应打算新增');
    const r = M.applyOne(a, {});
    H.eq(r.applied, true, '应写入');
    H.ok(r.backup && fs.existsSync(r.backup), '必须留下备份文件');
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    H.eq(d.mcpServers.lcsc.url, M.DEFAULT_ENDPOINT, 'url 应写对');
    H.eq(d.mcpServers.lcsc.headers.Authorization, 'Bearer dummy-key', '应带上鉴权头');
    H.eq(d.mcpServers.other.url, 'https://x', '别人的 MCP 条目不许丢');
    H.eq(d.theme, 'dark', '别人的其它顶层键不许丢');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：幂等 —— 已有一致条目时不写盘、不产生备份', () => {
  const body = JSON.stringify({ mcpServers: { lcsc: M.serverEntry(M.DEFAULT_ENDPOINT, 'dummy-key') } }, null, 2);
  const home = fakeMcpHome({ '.cursor/mcp.json': body });
  try {
    const a = M.plan({ home, key: 'dummy-key' }).find((x) => x.id === 'cursor');
    H.eq(a.status, 'unchanged', '等价条目应判为 unchanged');
    const r = M.applyOne(a, {});
    H.eq(r.applied, false, 'unchanged 不许写盘');
    H.eq(r.backup, undefined, '没改就不该产生备份');
    H.eq(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'), body, '文件应逐字节不变');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：已有不同的 lcsc 条目默认不覆盖，--force 才覆盖', () => {
  const home = fakeMcpHome({
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { lcsc: { url: 'https://mine.example/mcp' } } }, null, 2),
  });
  try {
    const file = path.join(home, '.cursor', 'mcp.json');
    let a = M.plan({ home, key: 'dummy-key' }).find((x) => x.id === 'cursor');
    H.eq(a.status, 'conflict', '内容不同必须报冲突');
    H.eq(M.applyOne(a, {}).applied, false, '默认不许覆盖用户自己的条目');
    H.ok(/https:\/\/mine\.example/.test(fs.readFileSync(file, 'utf8')), '原条目应原样保留');

    a = M.plan({ home, key: 'dummy-key', force: true }).find((x) => x.id === 'cursor');
    H.eq(a.status, 'update', '--force 才允许覆盖');
    H.eq(M.applyOne(a, {}).applied, true, '--force 应写入');
    H.eq(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.lcsc.url, M.DEFAULT_ENDPOINT, '应换成新地址');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：坏 JSON 不动原文件、不留备份', () => {
  const bad = '{ "mcpServers": { , }';   // 故意坏掉
  const home = fakeMcpHome({ '.cursor/mcp.json': bad });
  try {
    const a = M.plan({ home, key: 'dummy-key' }).find((x) => x.id === 'cursor');
    H.eq(a.status, 'invalid', '解析失败必须报 invalid');
    H.eq(M.applyOne(a, {}).applied, false, 'invalid 不许写盘');
    H.eq(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'), bad, '原文件应逐字节不变');
    H.eq(fs.readdirSync(path.join(home, '.cursor')).filter((f) => f.includes('.bak-')).length, 0, '不该留备份');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：写后校验不过 → 自动回滚到原内容', () => {
  const orig = JSON.stringify({ mcpServers: {} }, null, 2);
  const home = fakeMcpHome({ '.cursor/mcp.json': orig });
  try {
    const file = path.join(home, '.cursor', 'mcp.json');
    const a = M.plan({ home, key: 'dummy-key' }).find((x) => x.id === 'cursor');
    const r = M.applyOne(a, { validate: () => false });   // 模拟"写进去但校验不过"
    H.eq(r.applied, false, '校验不过不能算成功');
    H.eq(r.status, 'failed', '应报 failed');
    H.eq(r.rolledBack, true, '应自动回滚');
    H.eq(fs.readFileSync(file, 'utf8'), orig, '文件必须回到原内容');
    H.ok(fs.existsSync(r.backup), '备份仍应保留，便于人工核对');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：TOML 只在末尾追加表头，原内容前缀逐字节不变', () => {
  const orig = 'model = "gpt"\n\n[mcp_servers.other]\nurl = "https://x"\n';
  const home = fakeMcpHome({ '.codex/config.toml': orig });
  try {
    const file = path.join(home, '.codex', 'config.toml');
    const a = M.plan({ home, key: 'dummy-key' }).find((x) => x.id === 'codex');
    H.eq(a.status, 'add', '没有 lcsc 段应打算追加');
    const r = M.applyOne(a, {});
    H.eq(r.applied, true, '应写入');
    const now = fs.readFileSync(file, 'utf8');
    H.ok(now.startsWith(orig), '原有内容必须完整保留在前面');
    H.ok(/^\[mcp_servers\.lcsc\]$/m.test(now), '应出现 lcsc 表头');
    H.ok(/http_headers = \{ Authorization = "Bearer dummy-key" \}/.test(now), '应带鉴权头');

    const again = M.plan({ home, key: 'dummy-key' }).find((x) => x.id === 'codex');
    H.eq(again.status, 'unchanged', '已有表头就不再追加（不解析 TOML，也不比对）');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：格式未核对的客户端默认不碰', () => {
  const home = fakeMcpHome({ '.gemini/settings.json': JSON.stringify({ mcpServers: {} }, null, 2) });
  try {
    let a = M.plan({ home, key: 'dummy-key' }).find((x) => x.id === 'gemini');
    H.eq(a.status, 'skipped-unverified', '未核对的默认跳过');
    H.eq(M.applyOne(a, {}).applied, false, '不许写盘');

    a = M.plan({ home, key: 'dummy-key', includeUnverified: true }).find((x) => x.id === 'gemini');
    H.eq(a.status, 'add', '显式放开后才处理');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：--placeholder 时真 key 不落配置文件', () => {
  const home = fakeMcpHome({ '.cursor/mcp.json': JSON.stringify({ mcpServers: {} }, null, 2) });
  try {
    const file = path.join(home, '.cursor', 'mcp.json');
    const a = M.plan({ home, key: 'REAL-KEY-SHOULD-NOT-APPEAR', placeholder: true }).find((x) => x.id === 'cursor');
    M.applyOne(a, {});
    const txt = fs.readFileSync(file, 'utf8');
    H.ok(!/REAL-KEY-SHOULD-NOT-APPEAR/.test(txt), '占位符模式下真 key 不许出现');
    H.ok(/<你的 key>/.test(txt), '应写占位符，交给用户自己填');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：--key-mode env 时 key 不进配置文件（Cursor 引用环境变量）', () => {
  const home = fakeMcpHome({ '.cursor/mcp.json': JSON.stringify({ mcpServers: {} }, null, 2) });
  try {
    const file = path.join(home, '.cursor', 'mcp.json');
    const a = M.plan({ home, key: 'REAL-KEY-SHOULD-NOT-APPEAR', keyMode: 'env' }).find((x) => x.id === 'cursor');
    H.eq(a.status, 'add', '支持 env 写法的客户端应正常新增');
    M.applyOne(a, {});
    const txt = fs.readFileSync(file, 'utf8');
    H.ok(!/REAL-KEY-SHOULD-NOT-APPEAR/.test(txt), 'env 模式下真 key 不许落盘');
    H.ok(/\$\{env:LCSC_API_KEY\}/.test(txt), '应写成环境变量引用');
  } finally { H.rmrf(home); }
});

s.test('mcp-register：--key-mode env 遇到未核对写法的客户端 → 跳过，不悄悄退化成字面量', () => {
  const home = fakeMcpHome({
    '.workbuddy/mcp.json': JSON.stringify({ mcpServers: {} }, null, 2),
    '.codex/config.toml': 'model = "gpt"\n',
  });
  try {
    const wb = M.plan({ home, key: 'REAL-KEY-SHOULD-NOT-APPEAR', keyMode: 'env' }).find((x) => x.id === 'workbuddy');
    H.eq(wb.status, 'skipped-noenv', '写法未核对的必须跳过');
    H.eq(M.applyOne(wb, {}).applied, false, '不许写盘');
    H.ok(!/REAL-KEY-SHOULD-NOT-APPEAR/.test(fs.readFileSync(path.join(home, '.workbuddy', 'mcp.json'), 'utf8')),
      '绝不能因为用户要 env 就退化成把 key 写进去');

    const cx = M.plan({ home, key: 'REAL-KEY-SHOULD-NOT-APPEAR', keyMode: 'env' }).find((x) => x.id === 'codex');
    M.applyOne(cx, {});
    const toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
    H.ok(/bearer_token_env_var = "LCSC_API_KEY"/.test(toml), 'Codex 应写成 bearer_token_env_var');
    H.ok(!/REAL-KEY-SHOULD-NOT-APPEAR/.test(toml), 'TOML 里也不许出现真 key');
  } finally { H.rmrf(home); }
});

s.test('mcp-register CLI：--json 输出不含 key，也不回显原文件内容', () => {
  const home = fakeMcpHome({
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { other: { url: 'https://x', headers: { 'X-Token': 'OTHER-SECRET-xyz' } } } }, null, 2),
  });
  try {
    const r = node(LCSC_CLI, ['mcp-register', '--dry-run', '--json'], {
      HOME: home, USERPROFILE: home, LCSC_API_KEY: 'FAKE-KEY-abc123', LCSC_KEY_FILE: '',
    });
    H.eq(r.code, 0, `演练应退出 0，实际：${r.out.slice(-300)}`);
    H.ok(!/FAKE-KEY-abc123/.test(r.out), '输出里不许出现 key');
    H.ok(!/OTHER-SECRET-xyz/.test(r.out), '输出里不许回显别人 MCP 的凭据');
    H.eq(hasLcsc(path.join(home, '.cursor', 'mcp.json')), false, '演练不许写入 lcsc 条目');
  } finally { H.rmrf(home); }
});

s.test('mcp-register CLI：真写入后有备份；mcp-list 只读且不打印 key', () => {
  const home = fakeMcpHome({ '.cursor/mcp.json': JSON.stringify({ mcpServers: {} }, null, 2) });
  try {
    const dir = path.join(home, '.cursor');
    const r = node(LCSC_CLI, ['mcp-register', '--client', 'cursor', '--json'], {
      HOME: home, USERPROFILE: home, LCSC_API_KEY: 'FAKE-KEY-abc123', LCSC_KEY_FILE: '',
    });
    H.eq(r.code, 0, `应退出 0，实际：${r.out.slice(-300)}`);
    H.ok(hasLcsc(path.join(dir, 'mcp.json')), '应写入 lcsc 条目');
    H.eq(fs.readdirSync(dir).filter((f) => /\.bak-\d{14}$/.test(f)).length, 1, '应正好留一个带时间戳的备份');

    const l = node(LCSC_CLI, ['mcp-list', '--json'], { HOME: home, USERPROFILE: home, LCSC_KEY_FILE: '' });
    H.eq(l.code, 0, 'mcp-list 应退出 0');
    H.ok(!/FAKE-KEY-abc123/.test(l.out), '盘点输出不许带 key');
    H.ok(/"registered":true/.test(l.out), '应报 cursor 已注册');
  } finally { H.rmrf(home); }
});

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
