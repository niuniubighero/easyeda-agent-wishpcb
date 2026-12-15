'use strict';
/** route — 自动布线作业模型与人工辅助布线状态。 */
const preamble = `  const call = async (p) => {
    const r = await p;
    if (r && typeof r === 'object' && 'ok' in r) {
      if (!r.ok) throw Object.assign(new Error((r.error && r.error.message) || 'unknown'), { code: (r.error && r.error.code) || 'UNKNOWN' });
      return r.value;
    }
    return r;
  };
`;

module.exports.startSource = (args = {}) => `/* op:route.start */
try {
${preamble}  const args = ${JSON.stringify(args)};
  const optimization = (typeof EPCB_AutoRoutingOptimization !== 'undefined' && EPCB_AutoRoutingOptimization.ULTRA_FAST) || undefined;
  const props = Object.assign({}, args.props || {});
  if (optimization && props.optimization === undefined) props.optimization = optimization;
  const job = await call(eda.pcb_Document.startAutoRouting(props));
  if (!job || !job.jobId) throw Object.assign(new Error('startAutoRouting 未返回 jobId'), { code: 'NO_JOB_ID' });
  return { jobId: job.jobId };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.statusSource = (args = {}) => `/* op:route.status */
try {
${preamble}  const args = ${JSON.stringify(args)};
  const status = await call(eda.pcb_Document.getAutoJobStatus(args.jobId));
  if (!status) throw Object.assign(new Error('作业不存在：' + args.jobId), { code: 'JOB_NOT_FOUND' });
  return status;
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.logSource = (args = {}) => `/* op:route.log */
try {
${preamble}  const args = ${JSON.stringify(args)};
  const log = await call(eda.pcb_Document.getAutoJobLog(args.jobId));
  return log || null;
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.cancelSource = (args = {}) => `/* op:route.cancel */
try {
${preamble}  const args = ${JSON.stringify(args)};
  const canceled = await call(eda.pcb_Document.cancelAutoJob(args.jobId));
  return { canceled: canceled !== false };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

/**
 * manual-assisted 的飞线读取（只读）。
 *
 * 真实接口（安装版 lceda-pro 4.1.128.eafc08c8 的 doc api 为准）：
 *   PCB_Document.getRatlines(options?: {net?, cursor?, limit?}) →
 *     { items: IPCB_Ratline[], hasMore: boolean, nextCursor?: string, total?: number }
 *     limit 必须是 1..1000 的整数（默认 200）；cursor 必须是非负整数。
 *   PCB_Document.getCalculatingRatlineStatus() → 'active' | 'inactive'
 *
 * 本源码只负责**取原始分页**，不做任何判定：completed / manual-required / unknown
 * 由 lib/ratlines.js 依据完整分页与 total 判定。空 items 不等于 0 飞线
 * （cursor 越界时客户端返回 items:[] 而 total 仍是真实数量）。
 */
module.exports.manualSource = (args = {}) => `/* op:route.manual */
try {
${preamble}  const args = ${JSON.stringify(args)};
  const doc = eda.pcb_Document || null;
  const apiPresent = {
    getRatlines: !!(doc && typeof doc.getRatlines === 'function'),
    getCalculatingRatlineStatus: !!(doc && typeof doc.getCalculatingRatlineStatus === 'function'),
  };
  const limitRaw = Number(args.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(1000, Math.floor(limitRaw)) : 1000;
  const maxPages = Number.isFinite(Number(args.maxPages)) && Number(args.maxPages) >= 1 ? Math.floor(Number(args.maxPages)) : 50;
  const out = {
    strategy: 'manual-assisted',
    apiPresent,
    calculatingStatus: null,
    calculatingStatusError: null,
    limit,
    maxPages,
    pages: [],
    pageError: null,
    truncated: false,
  };

  if (apiPresent.getCalculatingRatlineStatus) {
    try {
      const st = await call(doc.getCalculatingRatlineStatus());
      out.calculatingStatus = typeof st === 'string' ? st : (st === undefined || st === null ? null : String(st));
    } catch (e) {
      out.calculatingStatusError = { code: e.code || e.name || 'CLIENT_ERROR', message: String((e && e.message) || e) };
    }
  } else {
    out.calculatingStatusError = { code: 'UNSUPPORTED', message: '当前安装版没有 PCB_Document.getCalculatingRatlineStatus' };
  }

  if (!apiPresent.getRatlines) return out;

  let cursor = null;
  for (let page = 0; page < maxPages; page += 1) {
    const options = { limit };
    if (cursor !== null) options.cursor = cursor;
    let res = null;
    try {
      res = await call(doc.getRatlines(options));
    } catch (e) {
      out.pageError = { code: e.code || e.name || 'CLIENT_ERROR', message: String((e && e.message) || e), pageIndex: page, cursor };
      return out;
    }
    if (!res || typeof res !== 'object' || !Array.isArray(res.items) || typeof res.hasMore !== 'boolean') {
      out.pageError = { code: 'UNPARSEABLE', message: 'getRatlines 返回结构无法解析（缺 items 数组或 hasMore 布尔）', pageIndex: page, cursor };
      return out;
    }
    out.pages.push({
      items: res.items,
      hasMore: res.hasMore,
      nextCursor: res.nextCursor === undefined ? null : res.nextCursor,
      total: typeof res.total === 'number' ? res.total : null,
    });
    if (!res.hasMore) return out;
    const next = res.nextCursor === undefined || res.nextCursor === null ? null : String(res.nextCursor);
    if (next === null || next === cursor) { out.truncated = true; return out; }
    cursor = next;
    if (page === maxPages - 1) out.truncated = true;
  }
  return out;
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String((e && e.message) || e) } };
}
`;
