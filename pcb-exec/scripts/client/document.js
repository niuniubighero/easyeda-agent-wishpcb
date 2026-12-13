'use strict';
/** document.activate — 打开、等待并激活目标文档。 */
module.exports.source = (args = {}) => `/* op:document.activate */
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
  if (!args.uuid) throw Object.assign(new Error('缺少目标文档 UUID'), { code: 'INVALID_PARAM' });
  const tabId = await call(eda.dmt_EditorControl.openDocument(args.uuid));
  if (!tabId) throw Object.assign(new Error('openDocument 未返回 tabId'), { code: 'OPEN_FAILED' });
  const ready = await call(eda.dmt_EditorControl.waitForDocumentReady(tabId));
  if (!ready) throw Object.assign(new Error('文档未就绪'), { code: 'DOCUMENT_NOT_READY' });
  const activated = await call(eda.dmt_EditorControl.activateDocument(tabId));
  if (!activated) throw Object.assign(new Error('无法激活目标文档'), { code: 'ACTIVATE_FAILED' });
  return { ok: true, value: { tabId, uuid: args.uuid } };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
