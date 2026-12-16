'use strict';
/** schematic.js — 原理图证据导出。 */
const schTexts = require('../lib/sch-texts');
const schDrc = require('../lib/sch-drc');

module.exports = {
  'sch.exportEvidence': {
    requireDiskChange: false,
    async run(ctx, args) {
      const h = ctx.helpers;
      const act = await h.activate(ctx, 'sch', args.pageUuid || args.schematicUuid);
      if (!act.ok) return { ok: false, findings: act.findings };
      const pcb = (ctx.identity.pcbs || [])[0];
      const rb = await h.readback(ctx, args.groups || ['schDrc', 'netlist'], {
        schUuid: act.doc.schematicUuid || act.doc.uuid,
        pcbUuid: args.pcbUuid || (pcb && pcb.uuid),
        netlistFormat: args.netlistFormat || 'Protel2',
        // schTexts 分组专用：SCH_PrimitiveText.getAll 是 canvas 系 API，只读**当前激活图页**，
        // 且激活的不是原理图页时会静默返回 0 条。把"已激活哪一页 + 激活确实成功"一起带进证据，
        // 规范化层据此判定空结果是否可信（activated !== true → available:false）。
        pageUuid: act.doc.uuid,
        pageName: act.doc.name,
        activated: true,
      });
      if (!rb.ok) return { ok: false, findings: rb.findings };
      h.writeEvidence('exec/sch-drc.json', { schema: 'pcb-exec/sch-drc/1', source: act.doc, result: schDrc.normalize(rb.value.schDrc) });
      if (rb.value.netlist) h.writeEvidence('exec/sch-netlist.json', { schema: 'pcb-exec/netlist/1', side: 'sch', format: rb.value.netlist.format, text: rb.value.netlist.sch });
      if (rb.value.netlistDiff) h.writeEvidence('exec/netlist-diff.json', { schema: 'pcb-exec/netlist-diff/1', diff: rb.value.netlistDiff });
      else if (rb.value.netlist && rb.value.netlistSideEmpty) h.writeEvidence('exec/netlist-diff.json', { schema: 'pcb-exec/netlist-diff/1', diff: null, sideEmpty: true, schError: rb.value.netlist.schError || null, pcbError: rb.value.netlist.pcbError || null });
      if (rb.value.schTexts !== undefined) {
        h.writeEvidence('exec/sch-texts.json', schTexts.normalize(rb.value.schTexts, { exportedAt: new Date().toISOString() }));
      }
      return { ok: true, findings: [] };
    },
  },
};
