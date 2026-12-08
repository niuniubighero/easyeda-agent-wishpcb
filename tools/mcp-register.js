'use strict';
/**
 * mcp-register.js — 把立创 MCP（https://agent.szlcsc.com/mcp）注册进各家客户端自己的配置文件。
 *
 * 为什么要单独一个模块：改别人的配置文件是"会破坏别人环境"的操作，
 * 逻辑必须能单测（备份、幂等、冲突、坏文件、回滚），不能散在 bootstrap 里顺手就写。
 *
 * 五条硬规矩：
 *   1. **只改已存在的文件，绝不代建。** 某个客户端没有配置文件，可能是它还没初始化、
 *      也可能是它用别的机制管 MCP —— 猜错就是往别人家目录里塞垃圾。
 *   2. **先备份再写，写完必须校验，校验不过就回滚。** 备份名带时间戳，路径要回报给用户。
 *   3. **幂等。** 已有等价条目 → 一个字节都不动（连备份都不产生）。
 *   4. **不覆盖别人的同名条目。** 已有 lcsc 但内容不同 → 默认报冲突并跳过，只有 --force 才覆盖。
 *   5. **不解析 TOML。** Codex 的 config.toml 只做"文件末尾追加一个表头"的最小改动，
 *      并校验原内容前缀逐字节未变；解析再重写 TOML 风险远大于收益。
 *
 * 凭据来源只有三个显式入口（环境变量 LCSC_API_KEY / LCSC_KEY_FILE / 调用方传入的 key），
 * 不做任何目录扫描。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SERVER_NAME = 'lcsc';
const DEFAULT_ENDPOINT = 'https://agent.szlcsc.com/mcp';

/**
 * 客户端清单。verified = 配置文件路径与结构已核对；false 的默认不改，
 * 要 `--include-unverified` 才动 —— 格式没核对过就替用户写盘，等于赌。
 */
const CLIENTS = [
  { id: 'workbuddy', name: 'WorkBuddy', rel: ['.workbuddy', 'mcp.json'], fmt: 'json', rootKey: 'mcpServers', verified: true },
  { id: 'claude', name: 'Claude Code', rel: ['.claude.json'], fmt: 'json', rootKey: 'mcpServers', verified: true },
  { id: 'cursor', name: 'Cursor', rel: ['.cursor', 'mcp.json'], fmt: 'json', rootKey: 'mcpServers', verified: true, envAuth: '${env:LCSC_API_KEY}' },
  { id: 'codex', name: 'Codex CLI', rel: ['.codex', 'config.toml'], fmt: 'toml', verified: true, envAuth: 'bearer_token_env_var' },
  { id: 'gemini', name: 'Gemini CLI', rel: ['.gemini', 'settings.json'], fmt: 'json', rootKey: 'mcpServers', verified: false },
  { id: 'windsurf', name: 'Windsurf', rel: ['.codeium', 'windsurf', 'mcp_config.json'], fmt: 'json', rootKey: 'mcpServers', verified: false },
];

const ENV_VAR = 'LCSC_API_KEY';

function homeDir(opts) {
  if (opts && opts.home) return opts.home;
  return process.env.HOME || process.env.USERPROFILE || (os.homedir ? os.homedir() : '') || '';
}

/**
 * 写进配置文件的服务器条目。
 *   key 为 null → 占位符 <你的 key>，不落真凭据
 *   envAuth 有值 → 引用环境变量，key 一个字节都不进配置文件
 */
function serverEntry(endpoint, key, envAuth) {
  const auth = envAuth ? 'Bearer ' + envAuth : 'Bearer ' + (key || '<你的 key>');
  return { type: 'http', url: endpoint, headers: { Authorization: auth } };
}

function tomlBlock(endpoint, key, envAuth) {
  if (envAuth) {
    return `[mcp_servers.${SERVER_NAME}]\n`
      + `url = "${endpoint}"\n`
      + `${envAuth} = "${ENV_VAR}"\n`;
  }
  return `[mcp_servers.${SERVER_NAME}]\n`
    + `url = "${endpoint}"\n`
    + `http_headers = { Authorization = "Bearer ${key || '<你的 key>'}" }\n`;
}

/** 报告里永远不出现真 key。 */
function redact(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = JSON.parse(JSON.stringify(entry));
  const h = out.headers || out.http_headers;
  if (h && typeof h === 'object') {
    for (const k of Object.keys(h)) {
      if (/^authorization$/i.test(k)) h[k] = 'Bearer ***';
    }
  }
  return out;
}

function authOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const h = entry.headers || entry.http_headers;
  if (!h || typeof h !== 'object') return null;
  for (const k of Object.keys(h)) {
    if (/^authorization$/i.test(k)) return String(h[k]).trim();
  }
  return null;
}

function sameEntry(have, want) {
  if (!have || typeof have !== 'object') return false;
  if (String(have.url || '') !== String(want.url || '')) return false;
  return authOf(have) === authOf(want);
}

/** 沿用原文件的缩进宽度与结尾换行，别把别人的格式搅乱。 */
function style(raw) {
  const m = /^\{\r?\n([ \t]+)"/.exec(raw);
  const indent = m ? m[1] : '  ';
  const eol = raw.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const tail = /\n$/.test(raw) ? '\n' : '';
  return { indent, eol, tail };
}

function planJson(c, file, ctx) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    return { status: 'unreadable', error: '读不了：' + e.message };
  }
  let data;
  try { data = JSON.parse(raw); } catch (e) {
    return { status: 'invalid', error: 'JSON 解析失败，原文件未动：' + e.message };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { status: 'invalid', error: '顶层不是对象，原文件未动' };
  }
  const servers = data[c.rootKey];
  if (servers !== undefined && (typeof servers !== 'object' || servers === null || Array.isArray(servers))) {
    return { status: 'invalid', error: `${c.rootKey} 已存在但不是对象，原文件未动` };
  }
  const want = serverEntry(ctx.endpoint, ctx.key, ctx.keyMode === 'env' ? c.envAuth : null);
  const have = servers ? servers[SERVER_NAME] : undefined;

  if (!have) {
    const st = style(raw);
    const next = Object.assign({}, data);
    next[c.rootKey] = Object.assign({}, servers || {}, { [SERVER_NAME]: want });
    const text = JSON.stringify(next, null, st.indent).replace(/\n/g, st.eol) + st.tail;
    return { status: 'add', raw, nextText: text };
  }
  if (sameEntry(have, want)) return { status: 'unchanged', raw };
  if (!ctx.force) return { status: 'conflict', have: redact(have), raw };
  const st = style(raw);
  const next = Object.assign({}, data);
  next[c.rootKey] = Object.assign({}, servers, { [SERVER_NAME]: want });
  const text = JSON.stringify(next, null, st.indent).replace(/\n/g, st.eol) + st.tail;
  return { status: 'update', have: redact(have), raw, nextText: text };
}

function planToml(c, file, ctx) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    return { status: 'unreadable', error: '读不了：' + e.message };
  }
  const header = new RegExp('^\\s*\\[mcp_servers\\.' + SERVER_NAME + '\\]\\s*$', 'm');
  if (header.test(raw)) {
    return { status: 'unchanged', raw, note: '已有同名表头；本工具不解析 TOML，故不做比对也不改写' };
  }
  const eol = raw.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const lead = raw.length === 0 || /\n$/.test(raw) ? '' : eol;
  const block = tomlBlock(ctx.endpoint, ctx.key, ctx.keyMode === 'env' ? c.envAuth : null).replace(/\n/g, eol);
  const nextText = raw + lead + eol + block;
  return { status: 'add', raw, prefix: raw, nextText };
}

/**
 * 逐个客户端算打算做什么。不写盘。
 * ctx: { home, endpoint, key, force, includeUnverified, only }
 */
function plan(ctx) {
  const o = Object.assign({
    home: homeDir(ctx),
    endpoint: DEFAULT_ENDPOINT,
    key: null,
    placeholder: false,
    keyMode: 'literal',
    force: false,
    includeUnverified: false,
    only: null,
  }, ctx || {});
  // --placeholder 与真 key 互斥：占位符模式下绝不把凭据写进别人的配置
  if (o.placeholder) o.key = null;

  const out = [];
  for (const c of CLIENTS) {
    if (o.only && o.only.length && !o.only.includes(c.id)) continue;
    const file = path.join(o.home, ...c.rel);
    const base = { id: c.id, name: c.name, file, fmt: c.fmt, rootKey: c.rootKey || null, verified: c.verified };

    if (!c.verified && !o.includeUnverified) {
      out.push(Object.assign(base, { status: 'skipped-unverified', detail: '格式未核对，加 --include-unverified 才处理' }));
      continue;
    }
    if (!fs.existsSync(file)) {
      out.push(Object.assign(base, { status: 'absent-file', detail: '配置文件不存在，不代建' }));
      continue;
    }
    if (o.keyMode === 'env') {
      // 引用环境变量时压根不需要 key，也绝不允许悄悄退化成写字面量
      if (!c.envAuth) {
        out.push(Object.assign(base, {
          status: 'skipped-noenv',
          detail: '这家客户端引用环境变量的写法未核对，不冒险；去掉 --key-mode env 才会写字面量 key',
        }));
        continue;
      }
      o.key = null;
    } else if (!o.key && !o.placeholder) {
      out.push(Object.assign(base, { status: 'no-key', detail: '没有 key；加 --placeholder 只写占位符' }));
      continue;
    }
    const p = c.fmt === 'toml' ? planToml(c, file, o) : planJson(c, file, o);
    out.push(Object.assign(base, p));
  }
  return out;
}

function stamp(now) {
  const d = now instanceof Date ? now : new Date();
  return d.toISOString().replace(/[-:]/g, '').replace('T', '').slice(0, 14);
}

function defaultValidate(text, action) {
  if (action.fmt === 'toml') {
    return typeof action.prefix === 'string' && text.startsWith(action.prefix)
      && new RegExp('^\\s*\\[mcp_servers\\.' + SERVER_NAME + '\\]\\s*$', 'm').test(text);
  }
  try {
    const d = JSON.parse(text);
    const servers = d && d[action.rootKey];
    const e = servers && servers[SERVER_NAME];
    return !!(e && typeof e.url === 'string' && e.url);
  } catch (e) { return false; }
}

/**
 * 执行一条计划。只有 add / update 会写盘。
 * opt: { dryRun, now, validate }（validate 仅测试用，用来制造"写完校验不过"的场景）
 */
function applyOne(action, opt) {
  const o = Object.assign({ dryRun: false, now: new Date(), validate: null }, opt || {});
  if (action.status !== 'add' && action.status !== 'update') {
    return Object.assign({}, action, { applied: false });
  }
  if (o.dryRun) return Object.assign({}, action, { applied: false, dryRun: true });

  const backup = action.file + '.bak-' + stamp(o.now);
  try { fs.copyFileSync(action.file, backup); } catch (e) {
    return Object.assign({}, action, { applied: false, status: 'failed', error: '备份失败，未写入：' + e.message });
  }
  try {
    fs.writeFileSync(action.file, action.nextText);
    const check = o.validate ? o.validate(action.nextText, action) : defaultValidate(action.nextText, action);
    if (!check) throw new Error('写入后校验未通过');
    return Object.assign({}, action, { applied: true, backup });
  } catch (e) {
    let rolledBack = false;
    try { fs.copyFileSync(backup, action.file); rolledBack = true; } catch (e2) { /* 备份还在，回报路径让用户手工恢复 */ }
    return Object.assign({}, action, {
      applied: false, status: 'failed', error: e.message, backup, rolledBack,
    });
  }
}

/** 只读盘点：谁已经注册了 lcsc。不打印 key。 */
function inspect(ctx) {
  const o = Object.assign({ home: homeDir(ctx), endpoint: DEFAULT_ENDPOINT }, ctx || {});
  return CLIENTS.map((c) => {
    const file = path.join(o.home, ...c.rel);
    const base = { id: c.id, name: c.name, file, fmt: c.fmt, verified: c.verified, exists: fs.existsSync(file) };
    if (!base.exists) return Object.assign(base, { registered: false, detail: '配置文件不存在' });
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
      return Object.assign(base, { registered: false, detail: '读不了：' + e.message });
    }
    if (c.fmt === 'toml') {
      const has = new RegExp('^\\s*\\[mcp_servers\\.' + SERVER_NAME + '\\]\\s*$', 'm').test(raw);
      return Object.assign(base, { registered: has, detail: has ? '已有 [mcp_servers.lcsc] 表头' : '没有 lcsc 段' });
    }
    try {
      const d = JSON.parse(raw);
      const e = d && d[c.rootKey] && d[c.rootKey][SERVER_NAME];
      if (!e) return Object.assign(base, { registered: false, detail: '没有 lcsc 条目' });
      const sameUrl = String(e.url || '') === o.endpoint;
      return Object.assign(base, {
        registered: true,
        url: e.url || null,
        hasAuth: !!authOf(e),
        detail: sameUrl ? '已注册，地址一致' : '已注册，但地址与本工具不同：' + (e.url || '(空)'),
      });
    } catch (err) {
      return Object.assign(base, { registered: false, detail: 'JSON 解析失败' });
    }
  });
}

/** 对外可见的字段白名单：raw / nextText 里可能有别人家 MCP 的凭据，绝不能进输出。 */
function publicView(a) {
  const out = {
    id: a.id,
    name: a.name,
    file: a.file,
    fmt: a.fmt,
    verified: a.verified,
    status: a.status,
    detail: a.detail || null,
    note: a.note || null,
    error: a.error || null,
    applied: !!a.applied,
    backup: a.backup || null,
    rolledBack: a.rolledBack === true,
    dryRun: !!a.dryRun,
  };
  if (a.have && a.have.url) out.haveUrl = a.have.url;
  return out;
}

const STATUS_TEXT = {
  add: '将新增 lcsc 条目',
  update: '将覆盖已有 lcsc 条目（--force）',
  unchanged: '已有一致条目，不动',
  conflict: '已有不同的 lcsc 条目，跳过（要覆盖加 --force）',
  'absent-file': '配置文件不存在，不代建',
  'skipped-unverified': '格式未核对，默认不处理',
  'skipped-noenv': '未核对环境变量写法，跳过',
  'no-key': '没有 key，未处理',
  invalid: '文件内容不合法，未动',
  unreadable: '文件读不了',
  failed: '失败',
};

module.exports = {
  SERVER_NAME, DEFAULT_ENDPOINT, CLIENTS, STATUS_TEXT,
  serverEntry, tomlBlock, redact, sameEntry, plan, applyOne, inspect, defaultValidate, stamp,
  publicView,
};
