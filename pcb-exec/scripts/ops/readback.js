'use strict';
/** readback.js — PCB 证据导出与本地工程快照。 */
const path = require('path');
const { hashTree } = require('../lib/evidence');
const designRules = require('../lib/design-rules');
const boardOutline = require('../lib/board-outline');
const padGeometry = require('../lib/pad-geometry');
const silkscreen = require('../lib/silkscreen');
const mechMeasurements = require('../lib/mech-measurements');

module.exports = {
  'pcb.exportEvidence': {
    requireDiskChange: false,
    async run(ctx, args) {
      const h = ctx.helpers;
      const act = await h.activate(ctx, 'pcb', args.pcbUuid);
      if (!act.ok) return { ok: false, findings: act.findings };
      const sch = (ctx.identity.schematics || [])[0];
      const rb = await h.readback(ctx, args.groups || ['pcbDrc', 'netlist', 'copper', 'designRules'], {
        schUuid: args.schUuid || (sch && sch.uuid),
        pcbUuid: act.doc.uuid,
        netlistFormat: args.netlistFormat || 'Protel2',
        // mech 分组：只对计划显式给出的 net 测长度（getNetLength 是铜段总长 = 上界）
        nets: Array.isArray(args.nets) ? args.nets : [],
      });
      if (!rb.ok) return { ok: false, findings: rb.findings };
      const v = rb.value;
      const bo = v.boardOutline !== undefined ? boardOutline.normalize(v.boardOutline, { exportedAt: new Date().toISOString() }) : null;
      h.writeEvidence('exec/pcb-drc.json', { schema: 'pcb-exec/pcb-drc/1', result: v.pcbDrc || null });
      if (v.netlist) h.writeEvidence('exec/pcb-netlist.json', { schema: 'pcb-exec/netlist/1', side: 'pcb', format: v.netlist.format, text: v.netlist.pcb });
      if (v.netlistDiff) h.writeEvidence('exec/netlist-diff.json', { schema: 'pcb-exec/netlist-diff/1', diff: v.netlistDiff });
      else if (v.netlist && v.netlistSideEmpty) h.writeEvidence('exec/netlist-diff.json', { schema: 'pcb-exec/netlist-diff/1', diff: null, sideEmpty: true, schError: v.netlist.schError || null, pcbError: v.netlist.pcbError || null });
      if (v.copper) {
        // 焊盘几何规范化：SMD/through-hole 只按 getState_Hole 判定，绝不按 layer 猜
        const copper = padGeometry.normalizeCopper(v.copper);
        h.writeEvidence('exec/copper.json', { schema: 'pcb-exec/copper/1', ...copper });
        const dump = { schema: 'pcb-exec/pcb-dump/1', units: 'mil', pcb: act.doc, ...copper };
        // 板框可用时一并写进 dump，供 A005 的第二优先级读取
        if (bo && bo.available && bo.outline) dump.outline = bo.outline;
        h.writeEvidence('exec/pcb-dump.json', dump);
        h.writeEvidence('exec/pour.json', { schema: 'pcb-exec/pour/1', borders: copper.pours, poured: copper.poured, pouredCount: copper.counts.poured });
      }
      if (bo) h.writeEvidence('exec/board-outline.json', bo);
      if (v.silkscreen !== undefined) {
        h.writeEvidence('exec/silkscreen.json', silkscreen.normalize(v.silkscreen, { exportedAt: new Date().toISOString() }));
      }
      if (v.designRules !== undefined) {
        h.writeEvidence('exec/design-rules.json', designRules.normalize(v.designRules));
      }
      if (v.mech !== undefined) {
        // 本体包络的外伸量/板边间距需要**实测板框**：只用同一 run 的 board-outline 证据，
        // 拿不到就写 null + reason，由 mech.js 阻断 —— 绝不用 design.json 的板尺寸猜原点。
        h.writeEvidence('exec/mech-measurements.json', mechMeasurements.normalize(v.mech, {
          exportedAt: new Date().toISOString(),
          boardRect: bo && bo.available && bo.outline ? bo.outline : null,
          boardRectSource: bo && bo.available && bo.outline ? 'exec/board-outline.json' : null,
        }));
      }
      return { ok: true, findings: [] };
    },
  },

  'project.export': {
    requireDiskChange: false,
    async run(ctx, args) {
      const h = ctx.helpers;
      const source = hashTree(ctx.projectRoot);
      const dest = path.join(ctx.runDir, 'export', args.name || 'project');
      const copied = h.backup.copyDir(ctx.projectRoot, dest);
      const exported = hashTree(dest, { skip: null });
      if (exported.sha256 !== source.sha256 || exported.fileCount !== source.fileCount) {
        return { ok: false, findings: [h.finding('X004', '工程快照哈希复核失败', '删除不可信快照后重跑')] };
      }
      h.writeEvidence('exec/project-export.json', { schema: 'pcb-exec/project-export/1', dest, copiedFiles: copied, sourceSha256: source.sha256, exportSha256: exported.sha256 });
      return { ok: true, findings: [] };
    },
  },
};
