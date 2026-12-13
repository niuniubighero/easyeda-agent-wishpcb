'use strict';
/** pour — 重建并读回真实覆铜填充。 */
module.exports.source = (args = {}) => `/* op:pcb.rebuildPour */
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
  const rebuilt = arr(await call(eda.pcb_PrimitivePour.rebuildAllCopperRegions()));
  const poured = arr(await call(eda.pcb_PrimitivePoured.getAll()));
  return {
    ok: true,
    value: {
      rebuiltCount: rebuilt.length,
      pouredCount: poured.length,
      poured: poured.map((o) => {
        const fills = st(o, 'getState_PourFills');
        return {
          id: st(o, 'getState_PrimitiveId'),
          pourPrimitiveId: st(o, 'getState_PourPrimitiveId'),
          layer: st(o, 'getState_Layer'),
          fillCount: arr(fills).length,
        };
      }),
    },
  };
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
