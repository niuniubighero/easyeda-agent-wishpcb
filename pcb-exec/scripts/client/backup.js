'use strict';
/** project.persistBarrier — 备份前等待源码落盘。 */
module.exports.source = (args = {}) => `/* op:project.persistBarrier */
try {
  const call = async (p) => {
    const r = await p;
    if (r && typeof r === 'object' && 'ok' in r) {
      if (!r.ok) throw Object.assign(new Error((r.error && r.error.message) || 'unknown'), { code: (r.error && r.error.code) || 'UNKNOWN' });
      return r.value;
    }
    return r;
  };
  const args = ${JSON.stringify(args)};
  const value = await call(eda.sch_SourceDocument.waitForPersistReady({
    projectId: args.projectId,
    timeoutMs: args.timeoutMs || 60000,
  }));
  return { ok: true, value: value && typeof value === 'object' ? value : { persisted: true } };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
