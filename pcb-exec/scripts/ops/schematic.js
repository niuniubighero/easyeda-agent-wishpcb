'use strict';
/** schematic.js — 原理图证据导出。 */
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
      });
      if (!rb.ok) return { ok: false, findings: rb.findings };
      h.writeEvidence('exec/sch-drc.json', { schema: 'pcb-exec/sch-drc/1', source: act.doc, result: rb.value.schDrc || null });
      if (rb.value.netlist) h.writeEvidence('exec/sch-netlist.json', { schema: 'pcb-exec/netlist/1', side: 'sch', format: rb.value.netlist.format, text: rb.value.netlist.sch });
      if (rb.value.netlistDiff) h.writeEvidence('exec/netlist-diff.json', { schema: 'pcb-exec/netlist-diff/1', diff: rb.value.netlistDiff });
      return { ok: true, findings: [] };
    },
  },
};
