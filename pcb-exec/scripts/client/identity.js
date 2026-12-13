'use strict';
/** identity.snapshot — 只读工程/文档身份。 */
module.exports.source = () => `/* op:identity.snapshot */
try {
  const call = async (p) => {
    const r = await p;
    if (r && typeof r === 'object' && 'ok' in r) {
      if (!r.ok) throw Object.assign(new Error((r.error && r.error.message) || 'unknown'), { code: (r.error && r.error.code) || 'UNKNOWN' });
      return r.value;
    }
    return r;
  };
  const project = await call(eda.dmt_Project.getCurrentProjectInfo());
  const document = await call(eda.dmt_SelectControl.getCurrentDocumentInfo());
  const schematics = await call(eda.dmt_Schematic.getAllSchematicsInfo());
  const pcbs = await call(eda.dmt_Pcb.getAllPcbsInfo());
  return {
    ok: true,
    value: {
      project: project || null,
      document: document || null,
      schematics: Array.isArray(schematics) ? schematics : [],
      pcbs: Array.isArray(pcbs) ? pcbs : [],
      editorVersion: eda.sys_Environment.getEditorCurrentVersion(),
      isClient: eda.sys_Environment.isClient(),
    },
  };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
