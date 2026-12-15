'use strict';
/** readback — DRC、网表、铜对象与铺铜读回。 */
const { PAD_SUMMARY_PAGE_LIMIT } = require('../lib/pad-geometry');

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

    // 焊盘 bbox / 位号摘要：findPrimitives 的焊盘类型名是 **ComponentPad**（实测 types:['Pad'] 返回 0 条）。
    // 分页 limit 1..1000；hasMore=true 却拿不到可前进游标、或撞到页数上限，都显式标截断。
    const SUM_PAGE_LIMIT = ${PAD_SUMMARY_PAGE_LIMIT};
    let padSummaries = [];
    let padSummaryError = null;
    let padSummaryTruncated = false;
    if (eda.pcb_Primitive && typeof eda.pcb_Primitive.findPrimitives === 'function') {
      let cursor = null;
      for (let page = 0; page < SUM_PAGE_LIMIT; page += 1) {
        const q = { types: ['ComponentPad'], limit: 1000 };
        if (cursor) q.cursor = cursor;
        let res = null;
        try {
          res = await call(eda.pcb_Primitive.findPrimitives(q));
        } catch (e) {
          padSummaryError = { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) };
          break;
        }
        if (!res || typeof res !== 'object' || !Array.isArray(res.items)) {
          padSummaryError = { code: 'UNPARSEABLE', message: 'findPrimitives(ComponentPad) 返回结构无法解析', page };
          break;
        }
        padSummaries.push(...res.items);
        if (res.hasMore !== true) break;
        if (res.nextCursor === undefined || res.nextCursor === null) { padSummaryTruncated = true; break; }
        const next = String(res.nextCursor);
        if (next === cursor) { padSummaryTruncated = true; break; }
        cursor = next;
        if (page === SUM_PAGE_LIMIT - 1) padSummaryTruncated = true;
      }
    } else {
      padSummaryError = { code: 'UNSUPPORTED', message: '当前安装版没有 PCB_Primitive.findPrimitives，焊盘 bbox/位号摘要不可用' };
    }

    // 摘要不可用时退回逐个 getPrimitivesBBox（只在退化路径上付这个代价）
    let padBBoxes = [];
    if ((!padSummaries.length || padSummaryError || padSummaryTruncated)
      && eda.pcb_Primitive && typeof eda.pcb_Primitive.getPrimitivesBBox === 'function') {
      for (const o of pads) {
        const pid = st(o, 'getState_PrimitiveId');
        if (typeof pid !== 'string') continue;
        try {
          const bb = await call(eda.pcb_Primitive.getPrimitivesBBox([pid]));
          padBBoxes.push({ id: pid, bbox: bb || null });
        } catch (e) {
          padBBoxes.push({ id: pid, bbox: null, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } });
        }
      }
    }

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
        // P3.8a：真实 pad 几何（原样透传 getter 结果，规范化在 lib/pad-geometry.js）
        pad: st(o, 'getState_Pad'), hole: st(o, 'getState_Hole'),
        holeOffsetX: st(o, 'getState_HoleOffsetX'), holeOffsetY: st(o, 'getState_HoleOffsetY'),
        holeRotation: st(o, 'getState_HoleRotation'), metallization: st(o, 'getState_Metallization'),
        padType: st(o, 'getState_PadType'), specialPad: st(o, 'getState_SpecialPad'),
        locked: st(o, 'getState_PrimitiveLock'),
      })),
      components: components.map((o) => {
        const fp = st(o, 'getState_Footprint');
        return {
          id: st(o, 'getState_PrimitiveId'), designator: st(o, 'getState_Designator'), layer: st(o, 'getState_Layer'),
          x: st(o, 'getState_X'), y: st(o, 'getState_Y'), rotation: st(o, 'getState_Rotation'),
          // P3.8b：封装名来自 getState_Footprint().name（真实采样 R1→"R0603"、J1→"TH2"）。
          // 不用 getState_Pads() 建归属：实测它返回**截断短 ID**（"e7"/"e8"），
          // 权威归属走 findPrimitives({types:['ComponentPad']}) 的 componentId（完整 ID）。
          footprintName: fp && typeof fp === 'object' && typeof fp.name === 'string' ? fp.name : null,
          footprintUuid: fp && typeof fp === 'object' && typeof fp.uuid === 'string' ? fp.uuid : null,
        };
      }),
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
      padSummaries,
      padSummaryError,
      padSummaryTruncated,
      padBBoxes,
    };
  }

  if (groups.has('boardOutline')) {
    // 板框层 = EPCB_LayerId.BOARD_OUTLINE = 11（doc api 查询所得）。
    // findPrimitives 至少要一个过滤条件；分页 limit 1..1000，nextCursor 续取。
    // 实测：摘要 type 报 "Region"，但真正能取到几何的是 pcb_PrimitivePolyline.get
    //（pcb_PrimitiveRegion.get 返回空数组）。discretize() 本版本 "Not implemented"。
    const LAYER = 11;
    const PAGE_LIMIT = 20;
    const items = [];
    let findError = null;
    let cursor = null;
    let pagesRead = 0;
    let truncated = false;
    try {
      for (let page = 0; page < PAGE_LIMIT; page += 1) {
        const opts = { layers: [LAYER], limit: 1000 };
        if (cursor) opts.cursor = cursor;
        const res = await call(eda.pcb_Primitive.findPrimitives(opts));
        if (!res || typeof res !== 'object' || !Array.isArray(res.items)) {
          findError = { code: 'UNPARSEABLE', message: 'findPrimitives 返回结构无法解析', page };
          break;
        }
        pagesRead += 1;
        items.push(...res.items);
        if (res.hasMore !== true) break;
        // hasMore=true 却拿不到可前进的游标 → 明确截断，绝不静默当作读完
        if (res.nextCursor === undefined || res.nextCursor === null) { truncated = true; break; }
        const next = String(res.nextCursor);
        if (next === cursor) { truncated = true; break; }
        cursor = next;
        // 达到页数上限而最后一页仍 hasMore=true → 明确截断
        if (page === PAGE_LIMIT - 1) truncated = true;
      }
    } catch (e) {
      findError = { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) };
    }
    const primitives = [];
    for (const it of items) {
      const rec = {
        primitiveId: it.primitiveId,
        summaryType: it.type,
        layerId: it.layerId,
        net: it.net === undefined ? null : it.net,
        locked: it.locked,
        bbox: it.bbox || null,
      };
      try {
        const obj = await call(eda.pcb_PrimitivePolyline.get(it.primitiveId));
        if (obj && typeof obj.getState_Polygon === 'function') {
          rec.primitiveType = st(obj, 'getState_PrimitiveType');
          rec.lineWidth = st(obj, 'getState_LineWidth');
          const poly = obj.getState_Polygon();
          rec.polygonSource = poly && typeof poly.getSource === 'function' ? poly.getSource() : null;
        } else {
          rec.getError = 'pcb_PrimitivePolyline.get 未返回带 getState_Polygon 的图元';
        }
      } catch (e) {
        rec.getError = { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) };
      }
      primitives.push(rec);
    }
    out.boardOutline = {
      layerId: LAYER,
      source: 'PCB_Primitive.findPrimitives + PCB_PrimitivePolyline.getState_Polygon',
      findError,
      truncated,
      pagesRead,
      pageLimit: PAGE_LIMIT,
      primitives,
    };
  }

  if (groups.has('silkscreen')) {
    // 丝印层：EPCB_LayerId.TOP_SILKSCREEN=3 / BOTTOM_SILKSCREEN=4（doc api 查询所得）。
    // 2026-12-16 实测：位号丝印是 **Attribute** 图元（key='Designator'、valueVisible=true），
    // 不是 String；findPrimitives 的 type 名 'Attribute' 有效（'Pad' 无效那个坑不适用于此）。
    // 同一器件还有 Footprint / Device 两个 Attribute，valueVisible=false 且 bbox 全 0，
    // 属于"存在但不打印"，必须在规范化层剔除，否则 A006 会拿 (0,0,0,0) 判重叠。
    const SILK_LAYERS = [3, 4];
    const st2 = (o, n) => { try { return typeof o[n] === 'function' ? o[n]() : undefined; } catch (e) { return { __error: String(e && e.message || e) }; } };

    let strings = [];
    let stringError = null;
    try {
      strings = arr(await call(eda.pcb_PrimitiveString.getAll()));
    } catch (e) {
      stringError = { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) };
    }

    let attributes = [];
    let attributeError = null;
    try {
      attributes = arr(await call(eda.pcb_PrimitiveAttribute.getAll()));
    } catch (e) {
      attributeError = { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) };
    }

    // 摘要（bbox + componentId + designator 的权威来源）；分页硬规则同 boardOutline：
    // 撞页上限 / hasMore 无游标 / 游标不前进 → 显式 truncated，绝不静默截断。
    const SILK_PAGE_LIMIT = 50;
    let summaries = [];
    let summaryError = null;
    let summaryTruncated = false;
    if (eda.pcb_Primitive && typeof eda.pcb_Primitive.findPrimitives === 'function') {
      let cursor = null;
      for (let page = 0; page < SILK_PAGE_LIMIT; page += 1) {
        const q = { types: ['String', 'Attribute'], layers: SILK_LAYERS, limit: 1000 };
        if (cursor) q.cursor = cursor;
        let res = null;
        try {
          res = await call(eda.pcb_Primitive.findPrimitives(q));
        } catch (e) {
          summaryError = { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) };
          break;
        }
        if (!res || typeof res !== 'object' || !Array.isArray(res.items)) {
          summaryError = { code: 'UNPARSEABLE', message: 'findPrimitives(String|Attribute) 返回结构无法解析', page };
          break;
        }
        summaries.push(...res.items);
        if (res.hasMore !== true) break;
        if (res.nextCursor === undefined || res.nextCursor === null) { summaryTruncated = true; break; }
        const next = String(res.nextCursor);
        if (next === cursor) { summaryTruncated = true; break; }
        cursor = next;
        if (page === SILK_PAGE_LIMIT - 1) summaryTruncated = true;
      }
    } else {
      summaryError = { code: 'UNSUPPORTED', message: '当前安装版没有 PCB_Primitive.findPrimitives，丝印 bbox/归属摘要不可用' };
    }

    // 摘要不可用时，bbox 退回逐个 getPrimitivesBBox
    let silkBBoxes = [];
    if ((!summaries.length || summaryError || summaryTruncated)
      && eda.pcb_Primitive && typeof eda.pcb_Primitive.getPrimitivesBBox === 'function') {
      const all = [...attributes.map((o) => st2(o, 'getState_PrimitiveId')), ...strings.map((o) => st2(o, 'getState_PrimitiveId'))];
      for (const id of all) {
        if (typeof id !== 'string') continue;
        try {
          silkBBoxes.push({ id, bbox: await call(eda.pcb_Primitive.getPrimitivesBBox([id])) });
        } catch (e) {
          silkBBoxes.push({ id, bbox: null, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } });
        }
      }
    }

    const mapText = (o, kind) => ({
      kind,
      id: st2(o, 'getState_PrimitiveId'),
      primitiveType: st2(o, 'getState_PrimitiveType'),
      layer: st2(o, 'getState_Layer'),
      x: st2(o, 'getState_X'),
      y: st2(o, 'getState_Y'),
      rotation: st2(o, 'getState_Rotation'),
      mirror: st2(o, 'getState_Mirror'),
      reverse: st2(o, 'getState_Reverse'),
      fontSize: st2(o, 'getState_FontSize'),
      lineWidth: st2(o, 'getState_LineWidth'),
      alignMode: st2(o, 'getState_AlignMode'),
      fontFamily: st2(o, 'getState_FontFamily'),
      expansion: st2(o, 'getState_Expansion'),
      locked: st2(o, 'getState_PrimitiveLock'),
      // Attribute 专有：父图元（权威归属）与 key/value 可见性
      parentPrimitiveId: kind === 'attribute' ? st2(o, 'getState_ParentPrimitiveId') : null,
      key: kind === 'attribute' ? st2(o, 'getState_Key') : null,
      value: kind === 'attribute' ? st2(o, 'getState_Value') : null,
      keyVisible: kind === 'attribute' ? st2(o, 'getState_KeyVisible') : null,
      valueVisible: kind === 'attribute' ? st2(o, 'getState_ValueVisible') : null,
      // String 专有：文本本体
      text: kind === 'string' ? st2(o, 'getState_Text') : null,
    });

    out.silkscreen = {
      layerIds: SILK_LAYERS,
      source: 'PCB_PrimitiveAttribute.getAll + PCB_PrimitiveString.getAll + PCB_Primitive.findPrimitives',
      attributes: attributes.map((o) => mapText(o, 'attribute')),
      strings: strings.map((o) => mapText(o, 'string')),
      stringError,
      attributeError,
      summaries,
      summaryError,
      summaryTruncated,
      silkBBoxes,
    };
  }

  return out;
} catch (e) {
  return { ok: false, error: { code: e.code || e.name || 'CLIENT_ERROR', message: String(e && e.message || e) } };
}
`;
