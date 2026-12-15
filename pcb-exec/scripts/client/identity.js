'use strict';
/** identity.snapshot — 只读工程/文档树身份。 */
module.exports.source = (args = {}) => `/* op:identity.snapshot */
try {
  const call = async (p) => {
    const r = await p;
    if (r && typeof r === 'object' && 'ok' in r) {
      if (!r.ok) throw Object.assign(new Error((r.error && r.error.message) || 'unknown'), { code: (r.error && r.error.code) || 'UNKNOWN' });
      return r.value;
    }
    return r;
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const args = ${JSON.stringify(args)};
  const attempts = Number.isFinite(args.attempts) ? args.attempts : 40;
  const intervalMs = Number.isFinite(args.intervalMs) ? args.intervalMs : 750;

  let pcbs = [];
  for (let i = 0; i < attempts; i += 1) {
    try { pcbs = await call(eda.dmt_Pcb.getAllPcbsInfo()) || []; } catch (e) { pcbs = []; }
    if (Array.isArray(pcbs) && pcbs.length) break;
    await sleep(intervalMs);
  }

  let schematics = [];
  try { schematics = await call(eda.dmt_Schematic.getAllSchematicsInfo()) || []; } catch (e) { schematics = []; }
  const project = await call(eda.dmt_Project.getCurrentProjectInfo());

  return {
    project: project || null,
    document: null,
    schematics: Array.isArray(schematics) ? schematics : [],
    pcbs: Array.isArray(pcbs) ? pcbs : [],
    editorVersion: eda.sys_Environment.getEditorCurrentVersion(),
    isClient: eda.sys_Environment.isClient(),
    note: '不查询 DMT_SelectControl.getCurrentDocumentInfo：headless 无焦点文档时该 API 可能超时；目标文档由后续 activate 操作显式校验。',
  };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
