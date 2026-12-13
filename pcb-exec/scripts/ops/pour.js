'use strict';
/** pour.js — 覆铜重建与真实填充读回。 */
const clientPour = require('../client/pour');

module.exports = {
  'pcb.rebuildPour': {
    requireDiskChange: false,
    async run(ctx, args) {
      const h = ctx.helpers;
      const act = await h.activate(ctx, 'pcb', args.pcbUuid);
      if (!act.ok) return { ok: false, findings: act.findings };
      const res = h.invoke(clientPour.source({}), 'pcb.rebuildPour');
      if (!res.ok) return { ok: false, findings: [h.finding(res.code || 'X006', `覆铜重建失败：${res.message}`, '确认当前 PCB 已激活且有编辑权限')], status: res.timeout ? 'unknown' : 'failed' };
      const save = await h.saveBarrier(ctx, 'pcb', null);
      if (!save.ok) return { ok: false, findings: save.findings };
      const rb = await h.readback(ctx, ['copper'], { pcbUuid: act.doc.uuid });
      if (!rb.ok) return { ok: false, findings: rb.findings };
      h.writeEvidence('exec/pour.json', {
        schema: 'pcb-exec/pour/1',
        rebuiltCount: res.value.rebuiltCount,
        pouredCount: res.value.pouredCount,
        poured: res.value.poured,
        borders: rb.value.copper ? rb.value.copper.pours : [],
      });
      return { ok: true, findings: [] };
    },
  },
};
