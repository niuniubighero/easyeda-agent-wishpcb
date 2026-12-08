'use strict';
/**
 * 立创商城 Agent Skill（lcsc-agent）的安装与连通自检。
 *
 * 官方分发方式（https://www.szlcsc.com/lc_agent.html 页面给出的就是这一条）：
 *   技能包  https://agent.szlcsc.com/skills/lcsc-agent.zip
 *   MCP     https://agent.szlcsc.com/mcp        Authorization: Bearer <API Key>
 *   凭据    <技能目录>/.credentials/lcsc_apikey   （权限 600，不进版本管理）
 *
 * 三件事分得很清：
 * - 技能包是纯指令文档，装到 skills 根就能被任何读 SKILL.md 的 Agent 加载
 * - 凭据落本地文件，不放环境变量也不放 URL（官方 1.4 规范）
 * - MCP 注册要改的是**各家客户端自己的配置文件**，格式与作用域各不相同。
 *   默认不代改，只输出可粘贴的片段；显式跑 `lcsc.js mcp-register` 才动手，
 *   且只改"文件已存在 + 格式已核对"的客户端，先备份、写后校验、失败回滚。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { unzip, safeJoin } = require('./zip');
const M = require('./mcp-register');

const MCP_ENDPOINT = process.env.LCSC_MCP_ENDPOINT || 'https://agent.szlcsc.com/mcp';
const PACKAGE_URL = process.env.LCSC_PACKAGE_URL || 'https://agent.szlcsc.com/skills/lcsc-agent.zip';
const KEY_PORTAL = 'https://www.szlcsc.com/lc_agent.html';
const SKILL_DIR = 'lcsc-agent';
const KEY_REL = path.join('.credentials', 'lcsc_apikey');

// 官方 SKILL.md 2.4 的工具台账。少一个就说明端点或版本不对，不该装作连通。
const EXPECTED_TOOLS = [
  'search_components', 'get_component_detail', 'get_datasheet_info', 'find_alternatives',
  'create_bom', 'get_bom_progress', 'get_bom_page_url', 'convert_product_code',
  'match_components', 'get_more_channels', 'get_spot_pre_order_url', 'search_channel_products',
  'get_component_details_list',
];

// ─────────────────────────────────────────────── 网络
function fetchBuffer(url, opt) {
  const o = Object.assign({ redirects: 5, timeout: 60000 }, opt || {});
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('地址无效：' + url)); }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, {
      headers: { 'User-Agent': 'easyeda-agent-wishpcb-bootstrap', Accept: 'application/zip, */*' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (o.redirects <= 0) return reject(new Error('重定向次数过多'));
        return resolve(fetchBuffer(new URL(res.headers.location, u).toString(),
          Object.assign({}, o, { redirects: o.redirects - 1 })));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim()));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(o.timeout, () => req.destroy(new Error('下载超时（' + o.timeout + 'ms）')));
  });
}

function postJson(url, headers, body, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(body));
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Content-Length': payload.length,
      }, headers),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeout || 30000, () => req.destroy(new Error('请求超时')));
    req.end(payload);
  });
}

function parseBody(text) {
  const raw = text.trim();
  if (!raw) return null;
  if (raw.startsWith('{')) { try { return JSON.parse(raw); } catch (e) { /* 落到 SSE */ } }
  // text/event-stream：取所有 data: 行里的最后一个完整 JSON
  const datas = raw.split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  for (let i = datas.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(datas[i]); } catch (e) { /* 继续往前找 */ }
  }
  return null;
}

// ─────────────────────────────────────────────── 包
/** @returns {{entries:{name:string,data:Buffer}[], version:string|null, bytes:number}} */
function readPackage(buf) {
  const entries = unzip(buf);
  if (!entries.length) throw new Error('包是空的');
  let version = null;
  const meta = entries.find((e) => /(^|\/)_meta\.json$/.test(e.name));
  if (meta) { try { version = JSON.parse(meta.data.toString('utf8')).version || null; } catch (e) { /* 无版本也能装 */ } }
  if (!entries.some((e) => /(^|\/)SKILL\.md$/.test(e.name))) throw new Error('包里没有 SKILL.md，不像技能包');
  return { entries, version, bytes: buf.length };
}

/** 装到 <skillsRoot>/lcsc-agent。覆盖技能文件，但绝不碰 .credentials/。 */
function install(root, entries) {
  const skillDir = path.join(root, SKILL_DIR);
  const written = [];
  for (const e of entries) {
    if (e.name.endsWith('/')) continue;
    const rel = e.name.startsWith(SKILL_DIR + '/') ? e.name.slice(SKILL_DIR.length + 1) : e.name;
    const parts = rel.split('/').filter(Boolean);
    if (!parts.length) continue;
    // 包里若意外带了凭据，不装 —— 凭据只能由用户自己的 key 写入
    if (parts[0] === '.credentials') continue;
    const dst = safeJoin(skillDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, e.data);
    written.push(rel);
  }
  if (!written.length) throw new Error('包内没有可写的文件');
  return { dir: skillDir, files: written };
}

function skillVersion(skillDir) {
  const f = path.join(skillDir, '_meta.json');
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')).version || null; } catch (e) { return null; }
}

// ─────────────────────────────────────────────── 凭据
function writeKey(skillDir, key) {
  const k = String(key || '').trim().replace(/^Bearer\s+/i, '');
  if (!k) throw new Error('key 为空');
  const f = path.join(skillDir, KEY_REL);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, k + '\n', { mode: 0o600 });
  try { fs.chmodSync(f, 0o600); } catch (e) { /* Windows 上 chmod 基本无效，忽略 */ }
  return f;
}

function readKey(skillDir) {
  const f = path.join(skillDir, KEY_REL);
  try {
    const v = fs.readFileSync(f, 'utf8').trim().replace(/^Bearer\s+/i, '');
    return v || null;
  } catch (e) { return null; }
}

// ─────────────────────────────────────────────── 连通自检
/**
 * initialize → notifications/initialized → tools/list。
 * 只证明"这个 key 能连上、工具齐"，不做业务调用（不产生配单、不改任何数据）。
 */
async function verify(key, opt) {
  const o = Object.assign({ endpoint: MCP_ENDPOINT, timeout: 30000, skillVersion: null }, opt || {});
  const k = String(key || '').trim().replace(/^Bearer\s+/i, '');
  if (!k) return { ok: false, reason: 'no-key', error: '没有 API Key' };
  const base = { Authorization: 'Bearer ' + k };

  let r = await postJson(o.endpoint, base, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'pcb-agent-bootstrap', version: o.skillVersion || '0' },
      skill_version: o.skillVersion || undefined,
    },
  }, o.timeout);
  if (r.status === 401 || r.status === 403) {
    return { ok: false, reason: 'auth', status: r.status, error: `鉴权失败 HTTP ${r.status} —— key 无效或已过期，去 ${KEY_PORTAL} 重新生成` };
  }
  if (r.status >= 400) return { ok: false, reason: 'http', status: r.status, error: `initialize 失败 HTTP ${r.status}：${r.text.slice(0, 200)}` };
  const init = parseBody(r.text);
  if (!init) return { ok: false, reason: 'parse', error: 'initialize 响应既不是 JSON 也不是可解析的 SSE' };

  const sid = r.headers['mcp-session-id'] || r.headers['Mcp-Session-Id'];
  const sessHeaders = sid ? Object.assign({}, base, { 'Mcp-Session-Id': sid }) : base;

  const note = await postJson(o.endpoint, sessHeaders,
    { jsonrpc: '2.0', method: 'notifications/initialized' }, o.timeout);
  if (note.status >= 400 && note.status !== 404) {
    return { ok: false, reason: 'handshake', status: note.status, error: `notifications/initialized 失败 HTTP ${note.status}` };
  }

  r = await postJson(o.endpoint, sessHeaders,
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, o.timeout);
  if (r.status >= 400) return { ok: false, reason: 'http', status: r.status, error: `tools/list 失败 HTTP ${r.status}` };
  const list = parseBody(r.text);
  if (!list || !list.result || !Array.isArray(list.result.tools)) {
    return { ok: false, reason: 'parse', error: 'tools/list 返回结构不对：' + r.text.slice(0, 200) };
  }

  const tools = list.result.tools.map((t) => t.name);
  const missing = EXPECTED_TOOLS.filter((n) => !tools.includes(n));
  return {
    ok: missing.length === 0,
    reason: missing.length ? 'tools-missing' : 'ok',
    tools,
    missing,
    sessionId: sid || null,
    serverInfo: (init.result && init.result.serverInfo) || null,
    error: missing.length ? '缺工具：' + missing.join('、') : null,
  };
}

// ─────────────────────────────────────────────── 配置片段
/** 各家客户端要粘贴的 MCP 注册片段。不含真实 key，避免落到终端记录里。 */
function snippets() {
  return [
    {
      client: '通用 JSON（Cursor ~/.cursor/mcp.json、Claude Code 项目 .mcp.json 等）',
      text: JSON.stringify({
        mcpServers: {
          lcsc: {
            type: 'http',
            url: MCP_ENDPOINT,
            headers: { Authorization: 'Bearer <你的 key>' },
          },
        },
      }, null, 2),
    },
    {
      client: 'Codex ~/.codex/config.toml',
      text: `[mcp_servers.lcsc]\nurl = "${MCP_ENDPOINT}"\nhttp_headers = { Authorization = "Bearer <你的 key>" }`,
    },
    {
      client: 'Claude Code（用 CLI 注册，语法以 claude mcp add --help 为准）',
      text: `claude mcp add --transport http lcsc ${MCP_ENDPOINT} --header "Authorization: Bearer <你的 key>"`,
    },
  ];
}

module.exports = {
  MCP_ENDPOINT, PACKAGE_URL, KEY_PORTAL, SKILL_DIR, KEY_REL, EXPECTED_TOOLS,
  fetchBuffer, readPackage, install, skillVersion,
  writeKey, readKey, verify, snippets, parseBody,
};

// ─────────────────────────────────────────────── CLI
// bootstrap.js 是同步脚本，装配流程里不能 await，所以下载与自检都放到这里，
// 由它当独立进程跑、用退出码 + JSON 回报。key 只走环境变量，不进命令行参数
// （命令行会出现在进程列表里）。
function takeFlag(argv, name) {
  const vals = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && argv[i + 1]) vals.push(argv[i + 1]);
    else if (argv[i].startsWith(name + '=')) vals.push(argv[i].slice(name.length + 1));
  }
  return vals;
}

async function main(argv) {
  const cmd = argv[0];
  const json = argv.includes('--json');

  if (cmd === 'install') {
    const roots = takeFlag(argv, '--roots');
    const noKey = argv.includes('--no-key');
    if (!roots.length) throw new Error('缺少 --roots');
    // 与 fetch-price.js 同一套凭证来源：环境变量 → LCSC_KEY_FILE。
    let envKey = String(process.env.LCSC_API_KEY || '').trim();
    if (!envKey && process.env.LCSC_KEY_FILE) {
      try { envKey = fs.readFileSync(process.env.LCSC_KEY_FILE, 'utf8').trim().replace(/^Bearer\s+/i, ''); } catch (e) { envKey = ''; }
    }

    const buf = await fetchBuffer(PACKAGE_URL);
    const pkg = readPackage(buf);
    const out = { ok: true, version: pkg.version, bytes: pkg.bytes, roots: [] };

    for (const root of roots) {
      try {
        fs.mkdirSync(root, { recursive: true });
        const r = install(root, pkg.entries);
        let key = 'none';
        if (envKey && !noKey) { writeKey(r.dir, envKey); key = 'written'; }
        else if (readKey(r.dir)) key = 'kept';
        out.roots.push({ root, dir: r.dir, files: r.files.length, version: pkg.version, key, ok: true });
      } catch (e) {
        out.ok = false;
        out.roots.push({ root, ok: false, error: e.message });
      }
    }
    if (json) process.stdout.write(JSON.stringify(out));
    else out.roots.forEach((r) => console.log(`${r.ok ? '✓' : '✗'} ${r.root}  ${r.ok ? r.files + ' 个文件 / 凭据 ' + r.key : r.error}`));
    return out.ok ? 0 : 1;
  }

  if (cmd === 'verify') {
    const roots = takeFlag(argv, '--roots');
    // 与 fetch-price.js 保持同一套凭证来源：环境变量 → LCSC_KEY_FILE → 目标里的凭据文件。
    let key = String(process.env.LCSC_API_KEY || '').trim();
    if (!key && process.env.LCSC_KEY_FILE) {
      try { key = fs.readFileSync(process.env.LCSC_KEY_FILE, 'utf8').trim().replace(/^Bearer\s+/i, ''); } catch (e) { key = ''; }
    }
    if (!key && roots[0]) key = readKey(roots[0]) || '';
    if (!key) {
      if (json) process.stdout.write(JSON.stringify({ ok: false, reason: 'no-key' }));
      else console.log('没有可用 API Key');
      return 2;
    }
    const ver = roots[0] ? skillVersion(roots[0]) : null;
    const r = await verify(key, { skillVersion: ver });
    if (json) process.stdout.write(JSON.stringify(r));
    else if (r.ok) console.log(`✓ 连通：${r.tools.length} 个工具齐全`);
    else console.log(`✗ ${r.error}`);
    return r.ok ? 0 : 1;
  }

  if (cmd === 'snippets') {
    for (const s of snippets()) { console.log('\n# ' + s.client); console.log(s.text); }
    return 0;
  }

  if (cmd === 'mcp-list') {
    const rows = M.inspect({ endpoint: MCP_ENDPOINT });
    if (json) {
      process.stdout.write(JSON.stringify({ ok: true, rows }));
      return 0;
    }
    console.log('立创 MCP（' + MCP_ENDPOINT + '）在各客户端的注册情况：\n');
    for (const r of rows) {
      const mark = r.registered ? '✓' : '·';
      const ver = r.verified ? '' : '  [格式未核对]';
      console.log(`  ${mark} ${r.name}${ver}\n      ${r.file}\n      ${r.detail}`);
    }
    return 0;
  }

  if (cmd === 'mcp-register') {
    const roots = takeFlag(argv, '--roots');
    const dryRun = argv.includes('--dry-run');
    const force = argv.includes('--force');
    const placeholder = argv.includes('--placeholder');
    const includeUnverified = argv.includes('--include-unverified');
    const only = takeFlag(argv, '--client').flatMap((v) => v.split(',').map((x) => x.trim()).filter(Boolean));
    const modeArg = takeFlag(argv, '--key-mode')[0] || 'literal';
    if (modeArg !== 'literal' && modeArg !== 'env') {
      console.error('--key-mode 只能是 literal（默认，key 写进配置）或 env（引用 LCSC_API_KEY，key 不落盘）');
      return 2;
    }
    const keyMode = modeArg;

    // 凭据只有三个显式来源：环境变量 → LCSC_KEY_FILE → 已装 skill 的凭据文件。不扫描目录。
    let key = String(process.env.LCSC_API_KEY || '').trim();
    if (!key && process.env.LCSC_KEY_FILE) {
      try { key = fs.readFileSync(process.env.LCSC_KEY_FILE, 'utf8').trim(); } catch (e) { key = ''; }
    }
    if (!key && roots[0]) key = readKey(path.join(roots[0], SKILL_DIR)) || '';
    key = key.replace(/^Bearer\s+/i, '');

    const unknown = only.filter((id) => !M.CLIENTS.some((c) => c.id === id));
    if (unknown.length) {
      console.error('未知客户端：' + unknown.join(', ') + '。可用：' + M.CLIENTS.map((c) => c.id).join(' '));
      return 2;
    }
    if (!key && !placeholder && keyMode !== 'env') {
      console.error('没有 key。给 key：环境变量 LCSC_API_KEY / LCSC_KEY_FILE / --roots <已装 lcsc-agent 的 skills 根>');
      console.error('不想落真凭据：加 --placeholder（写占位符）或 --key-mode env（引用 LCSC_API_KEY，key 不进配置文件）');
      return 2;
    }

    const actions = M.plan({
      endpoint: MCP_ENDPOINT, key: key || null, placeholder, keyMode, force, includeUnverified, only,
    });
    const results = actions.map((a) => M.applyOne(a, { dryRun }));
    const out = {
      ok: results.every((r) => r.status !== 'failed'),
      dryRun,
      rows: results.map((r) => M.publicView(r)),
    };

    if (json) {
      process.stdout.write(JSON.stringify(out));
      return out.ok ? 0 : 1;
    }
    console.log((dryRun ? '【演练】不写盘。' : '注册立创 MCP：') + MCP_ENDPOINT + '\n');
    for (const r of out.rows) {
      const mark = r.applied ? '✓' : (r.status === 'failed' || r.status === 'invalid' || r.status === 'unreadable') ? '✗' : '·';
      const text = r.error || r.detail || M.STATUS_TEXT[r.status] || r.status;
      console.log(`  ${mark} ${r.name}${r.verified ? '' : '  [格式未核对]'}\n      ${r.file}\n      ${text}`);
      if (r.backup) console.log('      备份：' + r.backup + (r.rolledBack ? '（已自动回滚）' : ''));
    }
    const changed = out.rows.filter((r) => r.applied).length;
    console.log(`\n${dryRun ? '演练结束' : '已写入 ' + changed + ' 处'}。`);
    if (!dryRun && changed) {
      if (keyMode === 'env') console.log('  · 配置文件里只有环境变量引用，key 没有落盘；客户端启动时环境里要有 LCSC_API_KEY');
      else console.log('  · key 现在落在上面这些配置文件里（各家客户端的 MCP 配置通常不会进 git，但会被同步盘带上）');
      console.log('  · 备份在同目录 *.bak-<时间戳>，要撤销就复制回去');
      console.log('  · 客户端里新加的 MCP 通常要手动信任 / 重启才生效');
    }
    return out.ok ? 0 : 1;
  }

  console.error('用法：lcsc.js install --roots <skills根>... [--no-key] [--json]');
  console.error('      lcsc.js verify --roots <skills根> [--json]');
  console.error('      lcsc.js snippets');
  console.error('      lcsc.js mcp-list [--json]');
  console.error('      lcsc.js mcp-register [--roots <skills根>] [--dry-run] [--force] [--placeholder]');
  console.error('                              [--key-mode literal|env] [--include-unverified] [--client a,b] [--json]');
  return 2;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((c) => process.exit(c))
    .catch((e) => { console.error('错误：' + e.message); process.exit(1); });
}
