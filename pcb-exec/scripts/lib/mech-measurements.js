'use strict';
/**
 * mech-measurements.js — 把客户端机械实测读回结果规范化成 exec/mech-measurements.json。
 *
 * ## 2026-12-16 真机只读采样（lceda-pro 4.1.128.eafc08c8，系统临时目录合成工程 p311-mech-probe）
 *
 * 工程：500×350mil 板框；J1 = 内联两脚通孔连接器，封装 outline [-60,-40,160,40]，摆在 (40,175)
 * → 本体轮廓几何 -20..200 / 135..215，**左侧已出板 20mil**；R1/R2 = 0603，C1 = 0603 电容；
 * CLK 网三段铜（35.34 + 35.34 + 150 = 220.68mil）带 T 形分支，R1→R2 实际路径只有 70.68mil。
 *
 * 权威结论（doc api + 实测，不是记忆）：
 *   EPCB_LayerId.COMPONENT_SHAPE = 48（元件外形层）、SHELL_3D_OUTLINE = 53（3D 外壳边框层）、
 *   TOP_ASSEMBLY = 9 / BOTTOM_ASSEMBLY = 10（装配层，本工程为空）
 *   findPrimitives({types:['Polyline'], layers:[48]}) → 每条带 componentId + designator + bbox
 *   PCB_PrimitivePolyline.get(id).getState_LineWidth() / getState_Polygon().getSource()
 *   PCB_Net.getNetLength(net) → number | undefined（undefined = 无此网络，0 = 无长度）
 *   PCB_Layer.getStackup() → IPCB_Stackup{layers[],totalThickness,unit}
 *   PCB_Drc.getAllPadPairGroups() / getPadPairGroupMinWireLength(groupName)
 *   IPCB_PrimitiveComponent **没有任何本体尺寸 getter**；getState_Model3D 只给库 uuid，
 *   LIB_3DModel.get 返回 ILIB_3DModelItem（只有 name/uuid/libraryUuid，**无尺寸**）；
 *   doc api --search courtyard / 本体 / 外伸 / 回路 全部 total 0（或只有无关命中）
 *
 * 实测原文：
 *   J1 外形线 source [-20,135,'L',-20,215,200,215,200,135,-20,135]，lineWidth 2
 *     → bbox {left:-21, right:201, top:216, bottom:134}（= 几何外扩 lineWidth/2 = 1mil）
 *   R1（R0603）外形线 source [268.504,84.252 … 331.496,115.748]，lineWidth 2
 *     → bbox {267.504, 83.252, 332.496, 116.748}（本体 62.992×31.496mil ≈ 1.6×0.8mm，正是 0603）
 *   **但 R1 的 Component 摘要 bbox 是 {242.469, 70.992, 357.531, 129.008}** —— 那是封装全部
 *     绘制图元（含丝印层 3 的多段折线）的并集，比本体大得多。
 *   getNetLength('CLK') = 220.68（= 三段铜总长），getNetLength('GND') = 800，
 *     getNetLength('NO_SUCH_NET') = undefined
 *   getStackup()：Top Layer(copper,zIndex 1000) / Dielectric1(FR4,59.449mil) /
 *     Bottom Layer(copper,zIndex 9000)，totalThickness 62.994，unit 'mil'
 *   getAllPadPairGroups() = []、getAllEqualLengthNetGroups() = []
 *
 * ## 五个必须记住的坑
 * 1. **Component 摘要 bbox ≠ 本体 bbox。** 它是封装全部绘制图元（含丝印）的并集。
 *    本体只认 **48 层 COMPONENT_SHAPE**。用 Component bbox 当本体会把丝印算进外伸量。
 * 2. **外形层 bbox 含线宽外扩**（实测 lineWidth=2 → 每边 +1mil）。判定用含线宽的**保守外包络**
 *    （外伸量偏大、板边间距偏小），同时记录 lineWidth 与内缩后的几何矩形供人核对。
 * 3. **getNetLength 是 net 全部铜段总长，不是源→汇路径。** 有分支时是**上界**，
 *    实测 220.68 vs 实际路径 70.68。**上界不得冒充实测达标放行。**
 * 4. **没有本体高度/3D 尺寸接口。** IPCB_PrimitiveComponent 无尺寸 getter，
 *    ILIB_3DModelItem 只有 name/uuid。Z 向本体高度本阶段拿不到（M001–M012 的限高判定另有来源）。
 * 5. **回路面积没有接口**（--search 回路 total 0），需要真实电流回路拓扑（去/回路径配对），
 *    客户端不权威提供 → M016 回路面积**不可行**，保持 fail-closed + 人工验证。
 *
 * 单位：客户端几何是 mil；本证据的判定量（overhang_mm / board_edge_clearance_mm / length_mm）
 * 一律换算成 **mm**（1mil = 0.0254mm，精确换算，写明 milToMm），原始 mil 值同时保留。
 */

const SCHEMA = 'pcb-exec/mech-measurements/1';
const SOURCE = 'PCB_Primitive.findPrimitives(Polyline@COMPONENT_SHAPE=48) + PCB_PrimitivePolyline.get + PCB_PrimitiveComponent.getAll + PCB_Net.getNetLength + PCB_Layer.getStackup + PCB_Drc.getAllPadPairGroups';
const SHAPE_LAYER = 48;
const MIL_TO_MM = 0.0254;

function fin(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function mm(mil) {
  return fin(mil) ? Number((mil * MIL_TO_MM).toFixed(6)) : null;
}

function base(extra = {}) {
  return Object.assign({
    schema: SCHEMA,
    source: SOURCE,
    units: 'mm',
    sourceUnits: 'mil',
    milToMm: MIL_TO_MM,
    coordinateSystem: 'cartesian-y-up',
    shapeLayerId: SHAPE_LAYER,
    available: false,
    notAvailable: 'mech',
    truncated: false,
    reason: null,
    board: null,
    summary: null,
    components: [],
    plug_envelopes: [],
    clock_paths: [],
    stackup: null,
    notMeasured: [],
  }, extra);
}

/** 摘要 bbox{left,right,top,bottom} → {x1,y1,x2,y2}（Cartesian，y1 是下边）。 */
function rectFromSummary(b) {
  if (!b || typeof b !== 'object') return null;
  if (![b.left, b.right, b.top, b.bottom].every(fin)) return null;
  if (b.right <= b.left || b.top <= b.bottom) return null;
  return { x1: b.left, y1: b.bottom, x2: b.right, y2: b.top };
}

function unionRect(rects) {
  const ok = rects.filter(Boolean);
  if (!ok.length) return null;
  return {
    x1: Math.min(...ok.map((r) => r.x1)),
    y1: Math.min(...ok.map((r) => r.y1)),
    x2: Math.max(...ok.map((r) => r.x2)),
    y2: Math.max(...ok.map((r) => r.y2)),
  };
}

function insetRect(r, d) {
  if (!r || !fin(d) || d < 0) return null;
  const out = { x1: r.x1 + d, y1: r.y1 + d, x2: r.x2 - d, y2: r.y2 - d };
  return (out.x2 > out.x1 && out.y2 > out.y1) ? out : null;
}

/** 本体相对板框的外伸量（mil）：任一边出板的最大量；全在板内则 0。 */
function overhangMil(body, board) {
  return Math.max(0, board.x1 - body.x1, body.x2 - board.x2, board.y1 - body.y1, body.y2 - board.y2);
}

/** 本体到板框四边的最小间距（mil）：负值表示已出板。 */
function edgeClearanceMil(body, board) {
  return Math.min(body.x1 - board.x1, board.x2 - body.x2, body.y1 - board.y1, board.y2 - body.y2);
}

/**
 * 不可行 / 只能上界的子项清单 —— 如实记录，绝不伪造测量。
 * 消费侧（mech.js）对 M014/M016 保持 fail-closed，这份清单供「本地无证据、必须人工验证」使用。
 */
function notMeasuredList(extra) {
  const list = [
    {
      rule: 'M014', item: 'length_mil', status: 'upper-bound-only',
      reason: 'PCB_Net.getNetLength 给的是该 net 全部铜段总长；有分支时是源→汇路径的上界，不是实测路径长度',
      evidence: '实测 CLK 三段 35.34+35.34+150=220.68mil，而 R1→R2 实际路径只有 70.68mil',
      authority: 'PCB_Net.getNetLength（上界）；源→汇权威长度需工程已配置焊盘对组后读 getPadPairGroupMinWireLength（建组是写操作，本证据链不做）',
    },
    {
      rule: 'M014', item: 'reference_layer', status: 'partial',
      reason: 'getStackup 权威给出层序与 kind=copper，可推出相邻铜层；但"相邻层是否为完整地平面、走线正下方是否被完整覆盖"需要覆铜 net + 几何求交证据，本阶段未实现',
      authority: 'PCB_Layer.getStackup（层序权威）+ exec/pour.json（覆铜 net）；覆盖完整性未测',
    },
    {
      rule: 'M014', item: 'ground_pad_refs', status: 'not-implemented',
      reason: '参考地焊盘连接需要真实铜拓扑连通图（E005 已有同类能力），本阶段未接入 M014',
      authority: 'exec/copper.json 拓扑可推，但未实现',
    },
    {
      rule: 'M016', item: 'loop_area_mm2', status: 'not-available',
      reason: '客户端没有回路面积接口（doc api --search 回路 total 0）；回路面积需要真实电流回路拓扑（去/回路径配对），无法从 net 长度或焊盘坐标权威推出',
      authority: '无 —— 本地无证据，必须人工验证',
    },
    {
      rule: 'M016', item: 'feedback_length_mm', status: 'upper-bound-only',
      reason: '同时钟路径：只有 getNetLength 的铜段总长上界，没有源→汇反馈路径实测',
      authority: 'PCB_Net.getNetLength（上界）',
    },
    {
      rule: 'M016', item: 'decoupling_distance_mm', status: 'reference-only',
      reason: '焊盘中心欧氏距可从权威坐标算出，但它 ≤ 实际走线长度、也 ≠ 边缘距；接受它当达标就是放宽，故只作参考、不参与放行',
      authority: 'exec/copper.json pads[].x/y（中心距可算，语义不等价于去耦走线距离）',
    },
    {
      rule: 'M013', item: 'body_height_mm', status: 'not-available',
      reason: 'IPCB_PrimitiveComponent 没有本体高度 getter，ILIB_3DModelItem 只有 name/uuid/libraryUuid，3D 模型尺寸不权威下发；本证据只给 XY 本体轮廓',
      authority: '无 —— Z 向限高仍需选型锁冻结值 / 供应商图纸',
    },
  ];
  return list.concat(extra || []);
}

/**
 * @param {*} payload 客户端 readback 的 mech 分组原始结果
 * @param {{exportedAt?: string, boardRect?: object|null, boardRectSource?: string|null}} opts
 *   boardRect 来自同一 run 的 exec/board-outline.json（mil）。拿不到时外伸量/板边间距写 null + reason，
 *   由消费侧阻断 —— 绝不用 design.json 的板尺寸猜。
 */
function normalize(payload, opts = {}) {
  const exportedAt = opts.exportedAt || new Date().toISOString();
  if (!payload || typeof payload !== 'object') {
    return base({ exportedAt, reason: '客户端未返回机械实测读回结果（null/undefined 不得当作"没有器件"）' });
  }
  if (payload.shapeTruncated === true) {
    return base({
      exportedAt,
      truncated: true,
      reason: `元件外形层分页被截断（TRUNCATED，上限 ${payload.shapePageLimit || 50} 页）：本体包络不完整，不得当作可用`,
    });
  }
  if (payload.shapeError) {
    return base({ exportedAt, reason: `元件外形层读回失败：${payload.shapeError.code || 'UNKNOWN'} ${payload.shapeError.message || ''}` });
  }
  if (payload.componentError) {
    return base({ exportedAt, reason: `pcb_PrimitiveComponent.getAll 失败：${payload.componentError.code || 'UNKNOWN'} ${payload.componentError.message || ''}` });
  }

  const shapes = Array.isArray(payload.shapes) ? payload.shapes : [];
  const comps = Array.isArray(payload.components) ? payload.components : [];
  const summaries = Array.isArray(payload.componentSummaries) ? payload.componentSummaries : [];
  const summaryById = new Map();
  for (const s of summaries) if (s && typeof s.primitiveId === 'string') summaryById.set(s.primitiveId, s);

  // 按 componentId 归组外形线（归属只认客户端给的 componentId，绝不用坐标邻近猜）
  const byComponent = new Map();
  let shapesWithoutComponent = 0;
  for (const s of shapes) {
    const cid = typeof s.componentId === 'string' && s.componentId ? s.componentId : null;
    if (!cid) { shapesWithoutComponent += 1; continue; }
    if (!byComponent.has(cid)) byComponent.set(cid, []);
    byComponent.get(cid).push(s);
  }

  const boardRect = opts.boardRect && fin(opts.boardRect.x1) && fin(opts.boardRect.y1)
    && fin(opts.boardRect.x2) && fin(opts.boardRect.y2)
    && opts.boardRect.x2 > opts.boardRect.x1 && opts.boardRect.y2 > opts.boardRect.y1
    ? { x1: opts.boardRect.x1, y1: opts.boardRect.y1, x2: opts.boardRect.x2, y2: opts.boardRect.y2 }
    : null;
  const boardRectSource = boardRect ? (opts.boardRectSource || 'exec/board-outline.json') : null;
  const boardReason = boardRect ? null
    : '缺实测板框（同一 run 未导出 boardOutline 或板框不可用）；不用 design.json 的板尺寸猜原点';

  const components = [];
  const envelopes = [];
  for (const c of comps) {
    if (!c || typeof c !== 'object') continue;
    const id = typeof c.id === 'string' ? c.id : null;
    const ref = typeof c.designator === 'string' && c.designator ? c.designator : null;
    const mine = id ? (byComponent.get(id) || []) : [];
    const errors = {};
    const rects = [];
    let lineWidth = null;
    let lineWidthMixed = false;
    for (const s of mine) {
      const r = rectFromSummary(s.bbox);
      if (!r) { errors.bbox = '外形层图元没有有效 bbox（缺失或退化）'; continue; }
      rects.push(r);
      if (fin(s.lineWidth)) {
        if (lineWidth === null) lineWidth = s.lineWidth;
        else if (lineWidth !== s.lineWidth) lineWidthMixed = true;
      } else if (s.lineWidth && s.lineWidth.__error) {
        errors.lineWidth = s.lineWidth.__error;
      }
      if (s.getError) errors.polyline = typeof s.getError === 'string' ? s.getError : (s.getError.message || 'get 失败');
    }
    const body = unionRect(rects);
    if (!mine.length) errors.shape = `元件外形层（${SHAPE_LAYER}）没有该器件的轮廓图元，本体包络未获取`;
    else if (!body) errors.bbox = errors.bbox || '外形层图元 bbox 全部不可用';
    if (!ref) errors.ref = 'getState_Designator 未返回位号，无法与选型锁对应';
    if (lineWidthMixed) errors.lineWidth = '同一器件的多条外形线线宽不一致，无法给出唯一内缩量';

    const cs = id ? summaryById.get(id) : null;
    const compBBox = rectFromSummary(cs && cs.bbox);
    const geometryRect = body && fin(lineWidth) ? insetRect(body, lineWidth / 2) : null;

    components.push({
      ref,
      componentId: id,
      x: fin(c.x) ? c.x : null,
      y: fin(c.y) ? c.y : null,
      rotation: fin(c.rotation) ? c.rotation : null,
      layer: fin(c.layer) ? c.layer : null,
      footprintName: (c.footprint && typeof c.footprint.name === 'string') ? c.footprint.name : null,
      shapeCount: mine.length,
      // 本体包络：含线宽外扩的保守外包络（判定用）
      bodyBBox: body,
      bodyBBoxMm: body ? { x1: mm(body.x1), y1: mm(body.y1), x2: mm(body.x2), y2: mm(body.y2) } : null,
      // 轮廓几何（内缩 lineWidth/2）：供人核对，不用于判定
      geometryRect,
      lineWidthMil: fin(lineWidth) ? lineWidth : null,
      // Component 摘要 bbox = 封装全部绘制图元（含丝印）的并集，**只作对照，绝不用于本体判定**
      componentBBox: compBBox,
      componentBBoxIsBodyUnion: false,
      getError: Object.keys(errors).length ? errors : null,
    });

    // 插拔包络：导出层不知道选型锁，故对每个器件都给出；消费侧按 lock.items[].pluggable 挑选
    const over = body && boardRect ? overhangMil(body, boardRect) : null;
    const clr = body && boardRect ? edgeClearanceMil(body, boardRect) : null;
    const reason = body ? (boardRect ? null : boardReason) : (errors.shape || errors.bbox || '本体包络未获取');
    envelopes.push({
      ref,
      componentId: id,
      semantics: body && boardRect ? 'measured' : 'not-measured',
      method: `PCB_Primitive.findPrimitives(types:['Polyline'],layers:[${SHAPE_LAYER} COMPONENT_SHAPE]) + PCB_PrimitivePolyline.getState_LineWidth`,
      source: `findPrimitives:Polyline@${SHAPE_LAYER}`,
      overhang_mm: mm(over),
      overhang_mil: fin(over) ? Number(over.toFixed(6)) : null,
      board_edge_clearance_mm: mm(clr),
      board_edge_clearance_mil: fin(clr) ? Number(clr.toFixed(6)) : null,
      bbox: body,
      bboxMm: body ? { x1: mm(body.x1), y1: mm(body.y1), x2: mm(body.x2), y2: mm(body.y2) } : null,
      geometryRect,
      lineWidthMil: fin(lineWidth) ? lineWidth : null,
      boardRect,
      boardRectSource,
      shapeCount: mine.length,
      reason,
    });
  }

  // 时钟/电源路径长度：只有上界，明确标语义，绝不冒充实测
  const clockPaths = (Array.isArray(payload.netLengths) ? payload.netLengths : []).map((n) => {
    const len = fin(n.lengthMil) ? n.lengthMil : null;
    return {
      net: n.net,
      semantics: len === null ? 'not-measured' : 'upper-bound',
      method: 'PCB_Net.getNetLength',
      length_mil: len === null ? null : Number(len.toFixed(6)),
      length_mm: mm(len),
      note: 'getNetLength 是该 net 全部铜段总长；有分支时是源→汇路径的上界，非实测。上界超上限可阻断，上界达标不得放行。',
      reason: len !== null ? null
        : (n.undefinedResult ? 'getNetLength 返回 undefined（无此网络）'
          : (n.error ? `getNetLength 失败：${n.error.code || 'UNKNOWN'} ${n.error.message || ''}` : '长度未获取')),
    };
  });

  const stackup = payload.stackup && typeof payload.stackup === 'object' ? {
    layers: Array.isArray(payload.stackup.layers) ? payload.stackup.layers : [],
    totalThickness: fin(payload.stackup.totalThickness) ? payload.stackup.totalThickness : null,
    unit: typeof payload.stackup.unit === 'string' ? payload.stackup.unit : null,
    source: 'PCB_Layer.getStackup',
    error: payload.stackupError || null,
  } : null;

  const padPairGroups = Array.isArray(payload.padPairGroups) ? payload.padPairGroups : null;
  const extraNotMeasured = [];
  if (padPairGroups !== null && padPairGroups.length === 0) {
    extraNotMeasured.push({
      rule: 'M014', item: 'pad_pair_min_wire_length', status: 'not-configured',
      reason: 'getAllPadPairGroups() 返回空数组：工程没有焊盘对组，读不到源→汇最短导线长度；建组是写操作，本证据链不做',
      authority: 'PCB_Drc.getPadPairGroupMinWireLength 需已有组名',
    });
  }

  const summary = {
    componentCount: components.length,
    shapeCount: shapes.length,
    shapesWithoutComponent,
    componentsWithoutShape: components.filter((c) => !c.bodyBBox).length,
    componentsWithoutRef: components.filter((c) => !c.ref).length,
    componentsWithGetError: components.filter((c) => c.getError).length,
    plugEnvelopeCount: envelopes.length,
    measuredEnvelopeCount: envelopes.filter((e) => e.semantics === 'measured').length,
    boardRectAvailable: !!boardRect,
    clockPathCount: clockPaths.length,
    upperBoundCount: clockPaths.filter((c) => c.semantics === 'upper-bound').length,
    padPairGroupCount: padPairGroups === null ? null : padPairGroups.length,
    stackupAvailable: !!stackup,
    componentSummaryError: payload.componentSummaryError || null,
    padPairError: payload.padPairError || null,
    stackupError: payload.stackupError || null,
    netsRequested: Array.isArray(payload.netsRequested) ? payload.netsRequested : [],
  };

  return base({
    exportedAt,
    available: true,
    notAvailable: null,
    truncated: false,
    reason: null,
    board: { rect: boardRect, units: 'mil', source: boardRectSource, reason: boardReason },
    summary,
    components,
    plug_envelopes: envelopes,
    clock_paths: clockPaths,
    stackup,
    notMeasured: notMeasuredList(extraNotMeasured),
  });
}

module.exports = {
  normalize, SCHEMA, SOURCE, SHAPE_LAYER, MIL_TO_MM,
  rectFromSummary, unionRect, insetRect, overhangMil, edgeClearanceMil, mm, notMeasuredList,
};
