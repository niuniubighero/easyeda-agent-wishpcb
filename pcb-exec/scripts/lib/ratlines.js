'use strict';
/**
 * ratlines.js — 把客户端 `PCB_Document.getRatlines` 的分页原始结果规范化成
 * “未布线对象数 + 可信度”判定。manual-assisted 的 completed 只能从这里长出来。
 *
 * ## 2026-12-15 真实只读采样（lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程）
 *
 * 未布通工程（两只 0603 已摆放、无铜）：
 *   getRatlines({})                     → { items:[2 条 IPCB_Ratline], hasMore:false, total:2 }
 *   getRatlines({limit:1})              → { items:[1], hasMore:true,  nextCursor:'1', total:2 }
 *   getRatlines({limit:1,cursor:'1'})   → { items:[1], hasMore:false, total:2 }
 *   getRatlines({limit:1,cursor:'99'})  → { items:[],  hasMore:false, total:2 }  ← 空 items ≠ 0 飞线
 *   getRatlines({net:'LINK'})           → { items:[1], hasMore:false, total:1 }  ← net 过滤后 total 只算该网络
 *   getRatlines({net:'NO_SUCH_NET'})    → { items:[],  hasMore:false, total:0 }
 *   getRatlines({limit:0})              → 报错 INVALID_PARAM：limit 必须是 1..1000 的整数
 *   getRatlines({cursor:'abc'})         → 报错 INVALID_PARAM：cursor 必须是非负整数
 *
 * 已布通工程（同样两只 0603，LINK/RETURN 全连）：
 *   getRatlines({})                     → { items:[], hasMore:false, total:0 }
 *
 * 飞线计算开关：
 *   getCalculatingRatlineStatus()       → 'active'（枚举 active|inactive）
 *
 * 未激活任何 PCB 画布时（同一个 headless 会话，未 openDocument）：
 *   getRatlines({})                     → { ok:false, error:{ code:'UNSUPPORTED',
 *     message:'扩展 API 不可用（extensionApi.PCB_Document.getRatlines）：Error: 指定的主题消息在对应的画布内没有相关订阅' } }
 *   getCalculatingRatlineStatus()       → TypeError: Cannot read properties of null (reading 'status')
 *
 * ## 判定规则（写死，不许放宽）
 *
 * completed 的唯一合法路径：**飞线计算 active + 完整翻页到 hasMore=false + 权威计数为 0**。
 * 权威计数优先取 `total`（数值），没有 total 才用累计 `items.length`；两者矛盾按不安全方向处理。
 * null / undefined / API 不支持 / inactive / 翻页被截断 / 结构解析不了 → `unknown`，一律阻断。
 * 计数 > 0 → `manual-required`，一律阻断。**空 items 永远不等于 0 飞线**（cursor 越界样本已证明）。
 */

const SAMPLE_CAP = 50;
const NET_CAP = 50;

function fin(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function unknown(reason, extra = {}) {
  return Object.assign({
    status: 'unknown',
    unroutedCount: null,
    countSource: null,
    complete: false,
    reason,
    calculatingStatus: null,
    total: null,
    accumulated: 0,
    pages: 0,
    hasMore: null,
    truncated: false,
    ratlines: [],
    nets: [],
  }, extra);
}

/**
 * @param {*} payload 客户端 `route.manual` 源码的返回体（见 client/route.js manualSource）
 * @returns {{status:'completed'|'manual-required'|'unknown', unroutedCount:number|null, ...}}
 */
function normalize(payload) {
  if (!payload || typeof payload !== 'object') return unknown('客户端未返回飞线读取结果（null/undefined 不得当作 0 飞线）');

  const apiPresent = payload.apiPresent && typeof payload.apiPresent === 'object' ? payload.apiPresent : null;
  if (!apiPresent || apiPresent.getRatlines !== true) {
    return unknown('当前安装版客户端没有 PCB_Document.getRatlines，未布线数量无法获取', {
      apiPresent,
      calculatingStatus: typeof payload.calculatingStatus === 'string' ? payload.calculatingStatus : null,
    });
  }

  const calculatingStatus = typeof payload.calculatingStatus === 'string' ? payload.calculatingStatus : null;
  const base = {
    apiPresent,
    calculatingStatus,
    limit: fin(payload.limit) ? payload.limit : null,
    maxPages: fin(payload.maxPages) ? payload.maxPages : null,
  };

  // 飞线计算没开时，空列表只说明"没在算"，不说明"布通了"
  if (payload.calculatingStatusError) {
    return unknown(`飞线计算状态读取失败：${payload.calculatingStatusError.code || 'UNKNOWN'} ${payload.calculatingStatusError.message || ''}`, base);
  }
  if (calculatingStatus !== 'active') {
    return unknown(`飞线计算状态为 ${calculatingStatus === null ? '未获取' : calculatingStatus}（必须 active），空飞线不可信`, base);
  }

  if (payload.pageError) {
    return unknown(`getRatlines 调用失败：${payload.pageError.code || 'UNKNOWN'} ${payload.pageError.message || ''}`, base);
  }

  const pages = Array.isArray(payload.pages) ? payload.pages : null;
  if (!pages || !pages.length) return unknown('getRatlines 没有返回任何分页结果', base);

  const items = [];
  let accumulated = 0;
  let totals = [];
  let lastHasMore = null;
  for (let i = 0; i < pages.length; i += 1) {
    const p = pages[i];
    if (!p || typeof p !== 'object' || !Array.isArray(p.items) || typeof p.hasMore !== 'boolean') {
      return unknown(`第 ${i + 1} 页飞线结果结构无法解析（缺 items 数组或 hasMore 布尔）`, base);
    }
    accumulated += p.items.length;
    if (items.length < SAMPLE_CAP) items.push(...p.items.slice(0, SAMPLE_CAP - items.length));
    if (fin(p.total) && p.total >= 0) totals.push(p.total);
    lastHasMore = p.hasMore;
  }

  let total = null;
  if (totals.length) {
    const uniq = [...new Set(totals)];
    if (uniq.length > 1) return unknown(`分页之间 total 不一致（${uniq.join(' / ')}），飞线计数不可信`, Object.assign({ pages: pages.length, accumulated }, base));
    total = uniq[0];
  }

  const nets = [];
  for (const it of items) {
    if (it && typeof it.net === 'string' && it.net && !nets.includes(it.net)) nets.push(it.net);
    if (nets.length >= NET_CAP) break;
  }

  const truncated = payload.truncated === true || lastHasMore === true;
  const info = Object.assign({
    pages: pages.length,
    accumulated,
    total,
    hasMore: lastHasMore,
    truncated,
    ratlines: items,
    nets,
  }, base);

  // 翻页没走完：已知至少还有飞线，但计数不完整 → 不得判 completed
  if (truncated) {
    if (accumulated === 0 && (total === null || total === 0)) {
      return unknown('飞线分页被截断且没读到任何条目，无法判定', info);
    }
    const count = total !== null ? total : accumulated;
    return Object.assign({
      status: 'manual-required',
      unroutedCount: count,
      countSource: total !== null ? 'total' : 'items(截断下限)',
      complete: false,
      reason: `飞线分页未取完（hasMore=true，已翻 ${pages.length} 页），至少还有 ${count} 条飞线`,
    }, info);
  }

  // 权威计数：total 优先；没有 total 才用累计条数
  if (total !== null) {
    if (accumulated > total) {
      return unknown(`累计飞线条数 ${accumulated} 超过 total ${total}，分页结果自相矛盾`, info);
    }
    if (total === 0) {
      if (accumulated !== 0) return unknown(`total=0 但读到 ${accumulated} 条飞线，证据自相矛盾`, info);
      return Object.assign({
        status: 'completed',
        unroutedCount: 0,
        countSource: 'total',
        complete: true,
        reason: null,
      }, info);
    }
    return Object.assign({
      status: 'manual-required',
      unroutedCount: total,
      countSource: 'total',
      complete: false,
      reason: accumulated === total ? null : `total=${total} 但只翻到 ${accumulated} 条（以 total 为准，空 items 不等于 0 飞线）`,
    }, info);
  }

  if (accumulated === 0) {
    return Object.assign({
      status: 'completed',
      unroutedCount: 0,
      countSource: 'items',
      complete: true,
      reason: '客户端未返回 total；已完整翻页（hasMore=false）且累计 0 条飞线',
    }, info);
  }
  return Object.assign({
    status: 'manual-required',
    unroutedCount: accumulated,
    countSource: 'items',
    complete: false,
    reason: null,
  }, info);
}

module.exports = { normalize, SAMPLE_CAP, NET_CAP };
