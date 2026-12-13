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
  return { ok: true, value: { jobId: job.jobId } };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.statusSource = (args = {}) => `/* op:route.status */
try {
${preamble}  const args = ${JSON.stringify(args)};
  const status = await call(eda.pcb_Document.getAutoJobStatus(args.jobId));
  if (!status) throw Object.assign(new Error('作业不存在：' + args.jobId), { code: 'JOB_NOT_FOUND' });
  return { ok: true, value: status };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.logSource = (args = {}) => `/* op:route.log */
try {
${preamble}  const args = ${JSON.stringify(args)};
  const log = await call(eda.pcb_Document.getAutoJobLog(args.jobId));
  return { ok: true, value: log || null };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.cancelSource = (args = {}) => `/* op:route.cancel */
try {
${preamble}  const args = ${JSON.stringify(args)};
  const canceled = await call(eda.pcb_Document.cancelAutoJob(args.jobId));
  return { ok: true, value: { canceled: canceled !== false } };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.manualSource = (args = {}) => `/* op:route.manual */
try {
${preamble}  const args = ${JSON.stringify(args)};
  let ratlines = null;
  if (eda.pcb_Document && typeof eda.pcb_Document.getRatlines === 'function') ratlines = await call(eda.pcb_Document.getRatlines(args.ratlineOptions || {}));
  return { ok: true, value: { strategy: 'manual-assisted', status: 'manual-required', ratlines: ratlines || null } };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
