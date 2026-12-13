'use strict';
/** document.saveBarrier — 保存当前文档，并按用途等待落盘或画布一致。 */
module.exports.source = (args = {}) => `/* op:document.saveBarrier */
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
  const saved = args.target === 'pcb'
    ? await call(eda.pcb_Document.save())
    : await call(eda.sch_Document.save());
  if (saved !== true) throw Object.assign(new Error('save 返回 ' + JSON.stringify(saved)), { code: 'SAVE_FAILED' });

  let barrier = null;
  if (args.barrier === 'persist') {
    barrier = await call(eda.sch_SourceDocument.waitForPersistReady({ projectId: args.projectId, timeoutMs: args.timeoutMs || 60000 }));
  } else if (args.barrier === 'consistent') {
    barrier = await call(eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: args.timeoutMs || 60000 }));
  }
  if (barrier && barrier.ok === false) throw Object.assign(new Error('等待屏障失败'), { code: 'BARRIER_FAILED' });
  if (barrier && barrier.timeout === true) throw Object.assign(new Error('等待屏障超时'), { code: 'BARRIER_TIMEOUT' });
  return { ok: true, value: { saved: true, target: args.target, barrier: barrier || null } };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
