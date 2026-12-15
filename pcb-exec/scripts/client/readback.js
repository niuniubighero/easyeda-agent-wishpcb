'use strict';
/** readback — DRC、网表、铜对象与铺铜读回。 */
module.exports.source = (args = {}) => `/* op:readback */
try {
  const call = async (p) => {
    const r = await p;
    if (r && typeof r === 'object' && 'ok' in r) {
      if (!r.ok) throw Object.assign(new Error((r.error && r.error.message) || 'unknown'), { code: (r.error && r.error.code) || 'UNKNOWN' });
      return r.value;
    }
    return r;
  };
  const st = (o, n) => { try { return typeof o[n] === 'function' ? o[n]() : undefined; } catch (e) { return { __error: String(e && e.message || e) }; } };
  const arr = (v) => (Array.isArray(v) ? v : []);
  const args = ${JSON.stringify(args)};
  const groups = new Set(arr(args.groups));
  const out = { groups: [...groups] };

  if (groups.has('schDrc')) out.schDrc = await call(eda.sch_Drc.check());
  if (groups.has('pcbDrc')) out.pcbDrc = await call(eda.pcb_Drc.checkDetailed({ includeGroups: args.includeDrcGroups !== false }));

  if (groups.has('netlist')) {
    out.netlist = {
      format: args.netlistFormat || 'Protel2',
      sch: await call(eda.sch_Netlist.getNetlist(args.netlistFormat || 'Protel2')),
      pcb: await call(eda.pcb_Net.getNetlist(args.netlistFormat || 'Protel2')),
    };
    if (args.schUuid && args.pcbUuid) out.netlistDiff = await call(eda.sys_Tool.netlistComparison(args.schUuid, args.pcbUuid));
  }

  if (groups.has('designRules')) {
    const configurationName = await call(eda.pcb_Drc.getCurrentRuleConfigurationName());
    const configuration = await call(eda.pcb_Drc.getCurrentRuleConfiguration());
    let netRules = null;
    let netRulesError = null;
    try {
      netRules = await call(eda.pcb_Drc.getNetRules());
    } catch (e) {
      netRulesError = { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) };
    }
    out.designRules = {
      source: 'PCB_Drc.getCurrentRuleConfiguration',
      configurationName: configurationName || null,
      configuration: configuration || null,
      netRules: Array.isArray(netRules) ? netRules : (netRules || null),
      netRulesError,
    };
  }

  if (groups.has('copper')) {
    const lines = arr(await call(eda.pcb_PrimitiveLine.getAll()));
    const vias = arr(await call(eda.pcb_PrimitiveVia.getAll()));
    const pads = arr(await call(eda.pcb_PrimitivePad.getAll()));
    const components = arr(await call(eda.pcb_PrimitiveComponent.getAll()));
    const pours = arr(await call(eda.pcb_PrimitivePour.getAll()));
    const poured = arr(await call(eda.pcb_PrimitivePoured.getAll()));
    const arcs = eda.pcb_PrimitiveArc && typeof eda.pcb_PrimitiveArc.getAll === 'function' ? arr(await call(eda.pcb_PrimitiveArc.getAll())) : [];

    out.copper = {
      counts: { lines: lines.length, arcs: arcs.length, vias: vias.length, pads: pads.length, components: components.length, pours: pours.length, poured: poured.length },
      lines: lines.map((o) => ({
        id: st(o, 'getState_PrimitiveId'), net: st(o, 'getState_Net'), layer: st(o, 'getState_Layer'),
        startX: st(o, 'getState_StartX'), startY: st(o, 'getState_StartY'),
        endX: st(o, 'getState_EndX'), endY: st(o, 'getState_EndY'), width: st(o, 'getState_LineWidth'),
      })),
      arcs: arcs.map((o) => ({ id: st(o, 'getState_PrimitiveId'), net: st(o, 'getState_Net'), layer: st(o, 'getState_Layer') })),
      vias: vias.map((o) => ({
        id: st(o, 'getState_PrimitiveId'), net: st(o, 'getState_Net'), x: st(o, 'getState_X'), y: st(o, 'getState_Y'),
        holeDiameter: st(o, 'getState_HoleDiameter'), diameter: st(o, 'getState_Diameter'), viaType: st(o, 'getState_ViaType'),
      })),
      pads: pads.map((o) => ({
        id: st(o, 'getState_PrimitiveId'), net: st(o, 'getState_Net'), layer: st(o, 'getState_Layer'),
        number: st(o, 'getState_PadNumber'), x: st(o, 'getState_X'), y: st(o, 'getState_Y'), rotation: st(o, 'getState_Rotation'),
      })),
      components: components.map((o) => ({
        id: st(o, 'getState_PrimitiveId'), designator: st(o, 'getState_Designator'), layer: st(o, 'getState_Layer'),
        x: st(o, 'getState_X'), y: st(o, 'getState_Y'), rotation: st(o, 'getState_Rotation'),
      })),
      pours: pours.map((o) => ({
        id: st(o, 'getState_PrimitiveId'), net: st(o, 'getState_Net'), layer: st(o, 'getState_Layer'),
        name: st(o, 'getState_PourName'), fillMethod: st(o, 'getState_PourFillMethod'), preserveSilos: st(o, 'getState_PreserveSilos'),
      })),
      poured: poured.map((o) => {
        const fills = st(o, 'getState_PourFills');
        return {
          id: st(o, 'getState_PrimitiveId'), pourPrimitiveId: st(o, 'getState_PourPrimitiveId'), layer: st(o, 'getState_Layer'),
          fillCount: arr(fills).length,
          fills: arr(fills).map((f) => ({ id: st(f, 'getState_PrimitiveId'), type: st(f, 'getState_PrimitiveType') })),
        };
      }),
    };
  }

  return out;
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
