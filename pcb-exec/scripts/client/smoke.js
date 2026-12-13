'use strict';
/** smoke — 临时合成工程中的无害写冒烟：创建/保存/删除测试 PCB。 */
const preamble = `  const call = async (p) => {
    const r = await p;
    if (r && typeof r === 'object' && 'ok' in r) {
      if (!r.ok) throw Object.assign(new Error((r.error && r.error.message) || 'unknown'), { code: (r.error && r.error.code) || 'UNKNOWN' });
      return r.value;
    }
    return r;
  };
`;

module.exports.snapshotSource = (args = {}) => `/* op:smoke.snapshot */
try {
${preamble}
  const args = ${JSON.stringify(args)};
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const attempts = Number.isFinite(args.attempts) ? args.attempts : 40;
  const intervalMs = Number.isFinite(args.intervalMs) ? args.intervalMs : 750;

  let ready = false;
  let readyState = null;
  try { ready = await call(eda.dmt_Project.waitForReady(args.projectPath, args.timeoutMs || 60000)) === true; } catch (e) { ready = false; }
  try { readyState = await call(eda.dmt_Project.getReadyState(args.projectPath)); } catch (e) { readyState = null; }

  let pcbs = [];
  for (let i = 0; i < attempts; i += 1) {
    try { pcbs = await call(eda.dmt_Pcb.getAllPcbsInfo()) || []; } catch (e) { pcbs = []; }
    if (Array.isArray(pcbs) && pcbs.length) break;
    await sleep(intervalMs);
  }
  if (!Array.isArray(pcbs) || !pcbs.length) {
    throw Object.assign(new Error('工程树未在限定时间内加载出 PCB'), { code: 'PROJECT_NOT_READY' });
  }

  let schematics = [];
  try { schematics = await call(eda.dmt_Schematic.getAllSchematicsInfo()) || []; } catch (e) { schematics = []; }
  let project = null;
  try { project = await call(eda.dmt_Project.getCurrentProjectInfo()) || null; } catch (e) { project = null; }

  return {
    ready,
    readyState,
    project,
    pcbs,
    schematics,
    editorVersion: eda.sys_Environment.getEditorCurrentVersion(),
    isClient: eda.sys_Environment.isClient(),
    note: 'smoke snapshot 不查询当前焦点文档；它轮询工程树，直到 headless 项目真正加载。',
  };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.createSource = (args = {}) => `/* op:smoke.createPcb */
try {
${preamble}
  const args = ${JSON.stringify(args)};
  const uuid = await call(eda.dmt_Pcb.createPcb());
  if (!uuid) throw Object.assign(new Error('createPcb 未返回 UUID'), { code: 'CREATE_FAILED' });
  const ready = await call(eda.dmt_Project.waitForReady(args.projectPath, args.timeoutMs || 60000));
  if (ready !== true) throw Object.assign(new Error('工程树未就绪'), { code: 'PROJECT_NOT_READY' });
  const info = await call(eda.dmt_Pcb.getPcbInfo(uuid));
  if (!info) throw Object.assign(new Error('创建后无法回读测试 PCB'), { code: 'READBACK_FAILED' });
  return { uuid, info };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.saveSource = (args = {}) => `/* op:smoke.savePcb */
try {
${preamble}
  const args = ${JSON.stringify(args)};
  const tabId = await call(eda.dmt_EditorControl.openDocument(args.uuid));
  if (!tabId) throw Object.assign(new Error('无法打开测试 PCB'), { code: 'OPEN_FAILED' });
  const ready = await call(eda.dmt_EditorControl.waitForDocumentReady(tabId));
  if (!ready) throw Object.assign(new Error('测试 PCB 未就绪'), { code: 'DOCUMENT_NOT_READY' });
  const activated = await call(eda.dmt_EditorControl.activateDocument(tabId));
  if (!activated) throw Object.assign(new Error('无法激活测试 PCB'), { code: 'ACTIVATE_FAILED' });
  const saved = await call(eda.pcb_Document.save());
  if (saved !== true) throw Object.assign(new Error('save 返回 ' + JSON.stringify(saved)), { code: 'SAVE_FAILED' });
  const info = await call(eda.dmt_Pcb.getPcbInfo(args.uuid));
  return { tabId, saved: true, info: info || null };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;

module.exports.deleteSource = (args = {}) => `/* op:smoke.deletePcb */
try {
${preamble}
  const args = ${JSON.stringify(args)};
  const deleted = await call(eda.dmt_Pcb.deletePcb(args.uuid));
  await call(eda.dmt_Project.waitForReady(args.projectPath, args.timeoutMs || 60000)).catch(() => false);
  let infoAfter = null;
  try { infoAfter = await call(eda.dmt_Pcb.getPcbInfo(args.uuid)) || null; } catch (e) { infoAfter = null; }
  if (deleted !== true) throw Object.assign(new Error('deletePcb 返回 ' + JSON.stringify(deleted)), { code: 'DELETE_FAILED' });
  if (infoAfter) throw Object.assign(new Error('删除后仍能回读测试 PCB'), { code: 'DELETE_READBACK_FAILED' });
  return { deleted: true, infoAfter: null };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
