'use strict';
/** pcb.js — PCB 导入、几何 dump 与布局应用。 */
const fs = require('fs');
const clientLayout = require('../client/layout');
const padGeometry = require('../lib/pad-geometry');

function readLayout(ctx, h, args) {
  if (args.layout) return { ok: true, layout: args.layout, fileName: args.fileName || 'inline-layout.json' };
  if (!args.file) return { ok: false, findings: [h.finding('X009', 'layout.apply 缺少 file 或 layout', '提供工程内布局 JSON 路径')], fileName: null };
  const file = h.projectFile(args.file);
  try {
    const text = fs.readFileSync(file, 'utf8');
    return { ok: true, layout: JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text), fileName: args.fileName || require('path').basename(file) };
  } catch (e) {
    return { ok: false, findings: [h.finding('X009', `布局 JSON 不可读或非法：${e.message}`, '修正布局文件后重跑')], fileName: null };
  }
}

module.exports = {
  'pcb.importChanges': {
    async run(ctx, args) {
      const h = ctx.helpers;
      const act = await h.activate(ctx, 'pcb', args.pcbUuid);
      if (!act.ok) return { ok: false, findings: act.findings };
      const res = h.invoke(clientLayout.importChangesSource({ schematicUuid: args.schematicUuid }), 'pcb.importChanges');
      if (!res.ok) return { ok: false, findings: [h.finding(res.code || 'X006', `导入原理图变更失败：${res.message}`, '按客户端错误修复后重跑；不要重复盲发')], status: res.timeout ? 'unknown' : 'failed' };
      const save = await h.saveBarrier(ctx, 'pcb', null);
      if (!save.ok) return { ok: false, findings: save.findings };
      const rb = await h.readback(ctx, ['netlist', 'copper'], { pcbUuid: act.doc.uuid, netlistFormat: args.netlistFormat || 'Protel2' });
      if (!rb.ok) return { ok: false, findings: rb.findings };
      const copper = padGeometry.normalizeCopper(rb.value.copper);
      h.writeEvidence('exec/copper.json', { schema: 'pcb-exec/copper/1', ...copper });
      return { ok: true, findings: [] };
    },
  },

  'pcb.dump': {
    requireDiskChange: false,
    async run(ctx, args) {
      const h = ctx.helpers;
      const act = await h.activate(ctx, 'pcb', args.pcbUuid);
      if (!act.ok) return { ok: false, findings: act.findings };
      const rb = await h.readback(ctx, ['copper'], { pcbUuid: act.doc.uuid });
      if (!rb.ok) return { ok: false, findings: rb.findings };
      const copper = padGeometry.normalizeCopper(rb.value.copper);
      const dump = { schema: 'pcb-exec/pcb-dump/1', units: 'mil', pcb: act.doc, ...copper };
      h.writeEvidence('exec/pcb-dump.json', dump);
      h.writeEvidence('exec/copper.json', { schema: 'pcb-exec/copper/1', ...copper });
      return { ok: true, findings: [] };
    },
  },

  'layout.apply': {
    async run(ctx, args) {
      const h = ctx.helpers;
      const layout = readLayout(ctx, h, args);
      if (!layout.ok) return layout;
      const act = await h.activate(ctx, 'pcb', args.pcbUuid);
      if (!act.ok) return { ok: false, findings: act.findings };
      const res = h.invoke(clientLayout.applySource({ layout: layout.layout, fileName: layout.fileName }), 'layout.apply');
      if (!res.ok) return { ok: false, findings: [h.finding(res.code || 'X006', `布局导入失败：${res.message}`, '检查布局 JSON 是否来自 placement.js 且目标 PCB 已激活')], status: res.timeout ? 'unknown' : 'failed' };
      const save = await h.saveBarrier(ctx, 'pcb', null);
      if (!save.ok) return { ok: false, findings: save.findings };
      const rb = await h.readback(ctx, ['copper'], { pcbUuid: act.doc.uuid });
      if (!rb.ok) return { ok: false, findings: rb.findings };
      const copper2 = padGeometry.normalizeCopper(rb.value.copper);
      h.writeEvidence('exec/pcb-dump.json', { schema: 'pcb-exec/pcb-dump/1', units: 'mil', pcb: act.doc, ...copper2 });
      h.writeEvidence('exec/copper.json', { schema: 'pcb-exec/copper/1', ...copper2 });
      return { ok: true, findings: [] };
    },
  },
};
