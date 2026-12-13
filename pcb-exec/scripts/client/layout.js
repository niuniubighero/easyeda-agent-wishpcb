'use strict';
/** layout — 导入原理图变更或应用布局 JSON。 */
module.exports.importChangesSource = (args = {}) => `/* op:pcb.importChanges */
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
  const imported = await call(eda.pcb_Document.importChanges(args.schematicUuid, true));
  if (imported !== true) throw Object.assign(new Error('importChanges 返回 ' + JSON.stringify(imported)), { code: 'IMPORT_FAILED' });
  return { ok: true, value: { imported: true } };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.applySource = (args = {}) => `/* op:layout.apply */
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
  const file = new File([JSON.stringify(args.layout)], args.fileName || 'wishpcb-layout.json', { type: 'application/json' });
  const imported = await call(eda.pcb_Document.importAutoLayoutJsonFile(file));
  if (imported !== true) throw Object.assign(new Error('importAutoLayoutJsonFile 返回 ' + JSON.stringify(imported)), { code: 'LAYOUT_IMPORT_FAILED' });
  return { ok: true, value: { imported: true, fileName: args.fileName || 'wishpcb-layout.json' } };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
