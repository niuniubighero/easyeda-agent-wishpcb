#!/usr/bin/env node
/**
 * fetch-price.js — 从立创商城官方 MCP 取价格/库存/参数，写进 selection.lock.json。
 *
 * 为什么单独一个脚本，不塞进 select.js：
 *   select.js 的 check / freeze 必须离线可复现。门禁一旦联网又依赖凭证，
 *   "冻结"这个动作就变成"冻结那一刻网络通不通"，CI 和复盘都跑不了。
 *   所以分工：fetch-price.js 联网取数 + 归一化 + 打时间戳；select.js 只做确定性校验。
 *
 * 【重要】官方 MCP 已裁剪查询类字段（lcsc-agent SKILL.md 3.11，2026-12-08 实测）：
 *   - 库存数量不返回（stockNumber / validStockNumber / smtStockNumber 全部没有），
 *     只有 stockStatus 三档：有货 / 无货 / 充足
 *   - 价格只返回最大区间一档（productPriceList 通常只有 1 条），不是完整阶梯
 *   - 服务端禁止为凑阶梯补调其他接口
 *   所以本脚本写进锁的是「单一价格档 + 库存状态」，不假装有完整阶梯。
 *   完整阶梯要人工访问 productUrl。
 *
 * 3D 几何（body_mm / height_mm / overhang_mm）MCP 依然不给，本脚本绝不填这些字段。
 *
 * 用法：
 *   # 离线：把 Agent 调 MCP 拿到的原始返回喂进来（零凭证，推荐）
 *   node fetch-price.js --lock selection.lock.json --from-json -
 *   node fetch-price.js --lock selection.lock.json --from-json raw.json --ref J1
 *
 *   # 联网：自己走 MCP streamable-http（需要 LCSC_API_KEY 环境变量）
 *   node fetch-price.js --lock selection.lock.json --lcsc C2906290 --live
 *   node fetch-price.js --lock selection.lock.json --all --live
 *
 *   node fetch-price.js --lock selection.lock.json --show      # 只看现状，不联网不写
 */

'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

// ---------------------------------------------------------------- 常量
const MCP_URL = process.env.LCSC_MCP_URL || 'https://agent.szlcsc.com/mcp';
const TOOL = 'get_component_detail';

// 只允许回填「纯标识字段」。尺寸/安装方式/插拔包络一律不碰 —— 那些必须来自图纸或 STEP。
const FILLABLE = ['mpn', 'brand', 'package'];

// ---------------------------------------------------------------- 工具
function readJson(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  return JSON.parse(s);
}
function writeJson(p, o) {
  fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n', 'utf8');
}
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : null;
}
function has(name) { return process.argv.includes(`--${name}`); }
function empty(v) {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
}
function nowCN() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' +08:00';
}
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------- 归一化
/**
 * 把 MCP get_component_detail 的原始返回压成锁里的 price 结构。
 * 输入可以是完整响应 {code,msg,result}，也可以直接是 result。
 * 拿不到就留 null，绝不猜。
 */
function normalize(raw) {
  const r = (raw && raw.result) ? raw.result : raw;
  if (!r || typeof r !== 'object') throw new Error('输入不是 MCP 返回结构（既没有 result 也不是对象）');
  const rec = r.productRecord || {};
  if (!rec.productCode) throw new Error('返回里没有 productRecord.productCode —— 这不是 get_component_detail 的结果');

  // ---- 阶梯：实测通常只有 1 条（最大区间档）
  const tiers = (rec.productPriceList || []).map((t) => ({
    from: num(t.startPurchasedNumber),
    to: num(t.endPurchasedNumber) === -1 ? null : num(t.endPurchasedNumber),
    price: num(t.productPrice),
    reelPrice: num(t.minEncapsulationUnitPrice),
  })).filter((t) => t.price !== null);

  // ---- 折扣档：带活动名和起止时间，价格会过期，必须一起记
  const discounts = [];
  for (const d of rec.productPriceDiscountList || []) {
    for (const p of d.priceList || []) {
      discounts.push({
        activity: d.discountActivityName || null,
        from: num(p.spNumber),
        to: num(p.epNumber) === -1 ? null : num(p.epNumber),
        price: num(p.price),
        discount: num(p.discount),
        startTime: d.startTime || null,
        endTime: d.endTime || null,
      });
    }
  }

  // ---- 参数表：name → value
  const params = {};
  for (const p of r.paramList || []) {
    if (p.parameterName) params[p.parameterName] = p.parameterValue;
  }

  const ds = r.pdfFileDetailVO || {};
  // fileUrl 已是完整相对路径（/upload/public/pdf/source/...），urlSign 是签名查询串。
  // 绝不能自己拼前缀 —— 拼错就是死链。
  const dsUrl = ds.fileUrl ? `https://item.szlcsc.com${ds.fileUrl}${ds.urlSign || ''}` : null;

  return {
    productCode: rec.productCode,
    productId: rec.productId || null,
    mpn: rec.productModel || null,
    brand: (r.brandVO && r.brandVO.brandName) || rec.productGradePlateName || null,
    package: rec.encapsulationModel || null,
    productUrl: r.productUrl || null,

    price: {
      currency: 'CNY',
      lowest: num(rec.lowestPrice),
      moq: num(rec.minOrderQuantity),
      minWholeNumber: num(rec.minWholeNumber),
      packaging: rec.productMinEncapsulationUnit || null,
      packagingQty: num(rec.productMinEncapsulationNumber),
      reelPrice: num(rec.encaptionPrice),
      tiers,
      discounts,
      // 诚实标注：这不是完整阶梯
      tiersComplete: false,
      tiersNote: '官方 MCP 查询类接口只返回最大区间一档（3.11 裁剪）。完整阶梯需人工访问 productUrl',
      // 库存只有三档状态，没有数量
      stockStatus: r.stockStatus || null,
      stockQty: null,
      stockNote: '官方 MCP 不返回库存数量，只有 有货/无货/充足 三档',
      smtLabel: rec.smtLabel || null,
      snapshot: nowCN(),
      source: 'lcsc-mcp',
    },

    datasheet: dsUrl ? { fileName: ds.fileName || null, url: dsUrl } : null,
    params,
  };
}

// ---------------------------------------------------------------- 联网（可选）

/**
 * 鉴权头。官方契约是 `Authorization: Bearer <key>`（lcsc-agent SKILL.md 凭据来源一节）。
 * 早期这里默认写成 `apikey: <key>`，跟端点契约不符 —— 带着正确 key 也照样 401。
 * 保留 LCSC_AUTH_HEADER 是为了别的部署形态（换头名时不加 Bearer 前缀）。
 *
 * 凭证只认两个**显式**来源：环境变量，或 LCSC_KEY_FILE 指到的那一个文件。
 * 不做目录扫描 —— 工具自己到处翻凭据文件，行为上和窃取没有区别，
 * 也不该由脚本替用户决定读哪个文件。
 */
function authHeaders(env) {
  let key = env.LCSC_API_KEY ? String(env.LCSC_API_KEY).trim() : '';
  if (!key && env.LCSC_KEY_FILE) {
    try { key = fs.readFileSync(env.LCSC_KEY_FILE, 'utf8').trim().replace(/^Bearer\s+/i, ''); } catch (e) { key = ''; }
  }
  if (!key) {
    throw new Error('没有可用的 API 凭证。设 LCSC_API_KEY，或 LCSC_KEY_FILE 指到凭据文件；'
      + '不想管凭证就用 --from-json 把 Agent 调 MCP 的原始返回喂进来。');
  }
  const name = env.LCSC_AUTH_HEADER || 'Authorization';
  const value = name.toLowerCase() === 'authorization'
    ? (/^Bearer\s/i.test(key) ? key : `Bearer ${key}`)
    : key;
  return { [name]: value };
}

function httpsPost(urlStr, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    // 允许 http:// —— 只为本机 mock 服务做端到端自测，生产端点永远是 https。
    const mod = u.protocol === 'http:' ? require('http') : https;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('请求超时 30s')));
    req.write(body);
    req.end();
  });
}

/** streamable-http MCP 客户端：initialize → notifications/initialized → tools/call */
async function mcpCall(toolName, args) {
  const baseHeaders = authHeaders(process.env);
  let sessionId = null;

  const rpc = async (method, params, extraHeaders = {}) => {
    const payload = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params });
    const r = await httpsPost(MCP_URL, { ...baseHeaders, ...extraHeaders }, payload);
    if (r.headers['mcp-session-id']) sessionId = r.headers['mcp-session-id'];
    return r;
  };

  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'pcb-requirements-fetch-price', version: '0.1.0' },
  });
  if (init.status >= 400) {
    const hint = init.status === 401 || init.status === 403
      ? '\n提示：key 无效或过期。到 https://www.szlcsc.com/lc_agent.html 用立创账号重新生成，'
        + '再 LCSC_API_KEY=<新key> 重跑。（不要带 "Bearer " 前缀，脚本会自己加）'
      : '';
    throw new Error(`MCP initialize 失败 HTTP ${init.status}：${init.body.slice(0, 300)}${hint}`);
  }

  const sid = sessionId ? { 'Mcp-Session-Id': sessionId } : {};
  await rpc('notifications/initialized', {}, sid);

  const call = await rpc('tools/call', { name: toolName, arguments: args }, sid);
  if (call.status >= 400) {
    throw new Error(`MCP tools/call 失败 HTTP ${call.status}：${call.body.slice(0, 300)}`);
  }

  // 响应可能是 JSON，也可能是 SSE（data: 行）
  let text = call.body.trim();
  if (text.startsWith('event:') || text.startsWith('data:')) {
    const lines = text.split(/\r?\n/).filter((l) => l.startsWith('data:'));
    text = lines.length ? lines[lines.length - 1].slice(5).trim() : '';
  }
  let env;
  try { env = JSON.parse(text); } catch (e) {
    throw new Error(`MCP 响应不是 JSON：${text.slice(0, 300)}`);
  }
  if (env.error) throw new Error(`MCP 错误 ${env.error.code}：${env.error.message}`);

  // tools/call 返回 { content: [{type:'text', text:'<json>'}] }
  const content = env.result && env.result.content;
  if (Array.isArray(content) && content.length && typeof content[0].text === 'string') {
    try { return JSON.parse(content[0].text); } catch (e) { return { raw: content[0].text }; }
  }
  return env.result;
}

// ---------------------------------------------------------------- 写锁
function applyToLock(lock, ref, norm, opts) {
  const idx = lock.items.findIndex((i) => i.ref === ref);
  if (idx < 0) throw new Error(`锁里没有位号 ${ref}。先跑 select.js add`);
  const it = lock.items[idx];

  if (it.lcsc && String(it.lcsc).toUpperCase() !== String(norm.productCode).toUpperCase()) {
    throw new Error(`${ref} 锁里是 ${it.lcsc}，取到的是 ${norm.productCode} —— 料号对不上，拒绝写入`);
  }

  const changes = [];

  if (!empty(it.price) && !opts.force) {
    changes.push(`price 已存在（snapshot ${it.price.snapshot || '无'}），跳过。要覆盖加 --force`);
  } else {
    it.price = norm.price;
    changes.push(`price ← ¥${norm.price.lowest} / MOQ ${norm.price.moq} / ${norm.price.stockStatus || '库存未知'} / ${norm.price.tiers.length} 档`);
  }

  // 只回填纯标识字段，且只在原值为空时
  for (const k of FILLABLE) {
    const v = norm[k];
    if (empty(v)) continue;
    if (!empty(it[k])) continue;
    it[k] = v;
    changes.push(`${k} ← ${v}`);
  }

  if (opts.fillMount) {
    const m = norm.params['安装方式'];
    if (m && empty(it.mount)) { it.mount = m; changes.push(`mount ← ${m}（来自 paramList 安装方式）`); }
  }

  // 尺寸字段一律不碰
  it.snapshot = nowCN();
  if (!it.source) { it.source = 'lcsc-mcp'; changes.push('source ← lcsc-mcp'); }

  // 改了锁就必须重新冻结
  lock.frozen = false;
  lock.frozenAt = null;
  return changes;
}

// ---------------------------------------------------------------- main
async function main() {
  const cmd = process.argv[2];
  const lockPath = arg('lock');

  if (!lockPath) {
    console.error('用法:\n  node fetch-price.js --lock selection.lock.json --show\n  node fetch-price.js --lock selection.lock.json --from-json <file|-> [--ref J1] [--force]\n  node fetch-price.js --lock selection.lock.json --lcsc C2906290 --live\n  node fetch-price.js --lock selection.lock.json --all --live');
    return 2;
  }
  const lock = readJson(lockPath);

  // ---- show：只看现状
  if (cmd === 'show' || has('show')) {
    console.log('锁里价格现状');
    console.log('='.repeat(70));
    const rows = lock.items.map((it) => {
      const p = it.price;
      // 老锁里的 price 可能是手写的旧格式，字段不一定齐 —— 展示时一律容错
      const tiers = p && Array.isArray(p.tiers) ? p.tiers.length : 0;
      return {
        ref: it.ref,
        lcsc: it.lcsc,
        critical: it.critical ? '关键件' : '被动件',
        price: p ? `¥${p.lowest ?? '?'} MOQ${p.moq ?? '?'} ${p.stockStatus || '-'}` : '—',
        tiers,
        snapshot: p ? (p.snapshot || '缺') : '—',
      };
    });
    for (const r of rows) {
      console.log(`${r.ref.padEnd(6)}${String(r.lcsc).padEnd(11)}${r.critical.padEnd(8)}${r.price.padEnd(28)}档数 ${r.tiers}  ${r.snapshot}`);
    }
    const missing = rows.filter((r) => r.price === '—');
    console.log('');
    console.log(missing.length ? `缺价格 ${missing.length} 个：${missing.map((r) => r.ref).join(', ')}` : '全部有价格快照。');
    console.log('提醒：官方 MCP 已裁剪库存数量与完整阶梯（3.11）。锁里的价格是单档 + 三档库存状态。');
    return 0;
  }

  const force = has('force');
  const fillMount = has('fill-mount');

  // ---- 离线：吃 MCP 原始返回
  if (arg('from-json')) {
    const src = arg('from-json');
    const text = src === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(src, 'utf8');
    const raw = JSON.parse(text);
    const norm = normalize(raw);

    // 一份返回只对应一个 C 号。按 --ref 或按 lcsc 匹配
    let ref = arg('ref');
    if (!ref) {
      const hit = lock.items.filter((i) => String(i.lcsc).toUpperCase() === String(norm.productCode).toUpperCase());
      if (hit.length === 0) { console.error(`锁里没有 ${norm.productCode}。先跑 select.js add --lcsc ${norm.productCode} --ref <位号>`); return 1; }
      if (hit.length > 1) { console.error(`${norm.productCode} 在锁里对应多个位号：${hit.map((h) => h.ref).join(',')}。用 --ref 指定`); return 1; }
      ref = hit[0].ref;
    }

    const changes = applyToLock(lock, ref, norm, { force, fillMount });
    writeJson(lockPath, lock);
    console.log(`${ref} ← ${norm.productCode}`);
    changes.forEach((c) => console.log(`  ${c}`));
    console.log(`  数据表 ${Object.keys(norm.params).length} 项${norm.datasheet ? '，Datasheet 已记录' : ''}`);
    console.log('  锁已改，frozen 重置。跑 node select.js check 确认，再 freeze。');
    return 0;
  }

  // ---- 联网
  if (has('live')) {
    const targets = [];
    if (arg('lcsc')) {
      const code = arg('lcsc');
      const ref = arg('ref');
      const hit = ref ? [{ ref, lcsc: code }] : lock.items.filter((i) => String(i.lcsc).toUpperCase() === code.toUpperCase());
      if (!hit.length) { console.error(`锁里没有 ${code}。先跑 select.js add`); return 1; }
      targets.push(...hit);
    } else if (has('all')) {
      targets.push(...lock.items.filter((i) => empty(i.price) || force));
      if (!targets.length) { console.log('没有缺价格的件。要全部刷新加 --force'); return 0; }
    } else {
      console.error('--live 需要 --lcsc <C号> 或 --all');
      return 2;
    }

    let failed = 0;
    for (const t of targets) {
      try {
        const raw = await mcpCall(TOOL, { product_code: t.lcsc });
        const norm = normalize(raw);
        const changes = applyToLock(lock, t.ref, norm, { force, fillMount });
        console.log(`${t.ref} ← ${t.lcsc}`);
        changes.forEach((c) => console.log(`  ${c}`));
        // 与 --from-json 分支输出对齐，免得两条路的日志数量不一样、看不出取到没有
        console.log(`  数据表 ${Object.keys(norm.params).length} 项${norm.datasheet ? '，Datasheet 已记录' : ''}`);
      } catch (e) {
        failed++;
        console.error(`${t.ref}(${t.lcsc}) 失败：${e.message}`);
      }
    }
    writeJson(lockPath, lock);
    console.log('');
    console.log(failed ? `${failed} 个失败。` : '全部写入成功。');
    console.log('锁已改，frozen 重置。跑 node select.js check 确认，再 freeze。');
    return failed ? 1 : 0;
  }

  console.error('需要 --show / --from-json / --live 之一');
  return 2;
}

if (require.main === module) {
  main().then((c) => process.exit(c)).catch((e) => { console.error(`错误: ${e.message}`); process.exit(2); });
}

module.exports = { normalize, applyToLock, FILLABLE, authHeaders };
