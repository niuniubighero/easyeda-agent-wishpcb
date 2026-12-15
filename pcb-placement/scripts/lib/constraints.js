'use strict';
/**
 * constraints.js — 布局约束的四级模型：校验、从需求派生、L0/L1 判定。
 *
 * 优先级（用户定义，写死，不许调换）：
 *   L0 冻结     违反 = 候选作废。不许放宽、不许自动妥协。
 *               例：屏接口必须在正面、气体传感器必须在背面、按键在板边、
 *                   Type-C 在凹槽且开口对外、板框/限高/安装孔。
 *   L1 功能电气 违反 = 罚分，排在可布性之前。去耦紧贴电源脚、热源隔离、RF 净空。
 *   L2 可布性   评分项：引脚出口、线长、密度、平面风险。
 *   L3 美观     最后才看：栅格、成行成列、朝向一致、疏密均匀。
 *
 * 选优用**字典序**，不用加权求和 —— 一个烂权重会把硬失败平均掉。
 *
 * 关键约定：L0 条目必须带 `source`（出处）与 `confirmed_by`（人确认）。
 * 没有人工确认的 L0 一律报 C003 —— 人只在初定义参与，但初定义必须真的被确认过。
 */

const path = require('path');
const G = require('./geom');
const M = require('./model');

const SCHEMA = 'pcb-placement/constraints/1';

const L0_KINDS = new Set(['side_fixed', 'at_fixed', 'edge_fixed', 'opening_outward', 'keepout', 'height_max', 'mounting_hole']);
const L1_KINDS = new Set(['near', 'min_dist']);
const L2_KINDS = new Set(['clear', 'probe', 'escape_margin', 'long_net', 'density_cell']);
const L3_KINDS = new Set(['grid', 'align_tol']);

const KINDS = { L0: L0_KINDS, L1: L1_KINDS, L2: L2_KINDS, L3: L3_KINDS };

/** 消费类板子上常见的硬约束类别。缺哪类就点名问人，不默认它不存在。 */
const DEFAULT_EXPECTED = ['display_connector', 'sensor', 'button', 'external_port', 'antenna'];

const SIDE_OK = new Set(['top', 'bottom']);
const EDGE_OK = new Set(['x1', 'x2', 'y1', 'y2']);

function f(code, level, msg, extra = {}) {
  return { code, level, msg, ...extra };
}

// ---------------------------------------------------------------- 校验
function validate(c) {
  const out = [];
  if (!c || typeof c !== 'object') {
    return [f('C001', 'error', 'constraints 不是对象')];
  }
  if (c.schema !== SCHEMA) {
    out.push(f('C001', 'error', `schema 必须是 ${SCHEMA}，实际 ${JSON.stringify(c.schema)}`));
  }
  if (c.unit !== 'mm') out.push(f('C001', 'error', 'unit 必须是 "mm"（本层内部只用 mm）'));
  if (!c.board || typeof c.board !== 'object') {
    out.push(f('C001', 'error', '缺 board（板框/板厚/板边间距）'));
  } else {
    if (!G.normShape(c.board.outline)) {
      out.push(f('C010', 'error', 'board.outline 缺失或形状非法 —— 没有板框就没法判"是否出板/贴边"', {
        fix: '从 PCB 几何或需求里给出 {type:"circle",cx,cy,r} 或 {type:"rect",x1,y1,x2,y2}',
      }));
    }
    if (c.board.assumed) {
      out.push(f('C011', 'warn', `板框是假定值（${c.board.assumed}），必须人确认后才能当 L0 基准`, {
        fix: '确认后在 constraints.json 里删掉 board.assumed，或改成实测值',
      }));
    }
  }
  if (!c.levels || typeof c.levels !== 'object') {
    out.push(f('C001', 'error', '缺 levels（L0/L1/L2/L3）'));
    return out;
  }
  for (const lv of ['L0', 'L1', 'L2', 'L3']) {
    if (!Array.isArray(c.levels[lv])) {
      out.push(f('C001', 'error', `levels.${lv} 必须是数组`));
      continue;
    }
    for (const r of c.levels[lv]) {
      const where = `${lv}/${r && r.id ? r.id : '(无 id)'}`;
      if (!r || typeof r !== 'object') { out.push(f('C001', 'error', `${where} 不是对象`)); continue; }
      if (!r.id) out.push(f('C001', 'error', `${where} 缺 id`));
      if (!KINDS[lv].has(r.kind)) {
        out.push(f('C002', 'error', `${where} 的 kind=${JSON.stringify(r.kind)} 不在 ${lv} 允许表内`, {
          allowed: [...KINDS[lv]],
        }));
        continue;
      }
      if (lv === 'L0') {
        if (!r.source) out.push(f('C004', 'error', `${where} 缺 source —— L0 必须能追到出处（需求条目/图纸/实测）`));
        if (!r.confirmed_by) {
          out.push(f('C003', 'error', `${where} 缺 confirmed_by —— L0 必须由人确认，Agent 不许自己确认`, {
            fix: '把这条念给用户听，用户回"确认"后写 confirmed_by（用户名/日期）',
          }));
        }
      }
      if (r.side !== undefined && !SIDE_OK.has(r.side) && r.side !== 'both') {
        out.push(f('C001', 'error', `${where} 的 side=${JSON.stringify(r.side)} 非法（top/bottom/both）`));
      }
      if (r.edge !== undefined && !EDGE_OK.has(r.edge)) {
        out.push(f('C001', 'error', `${where} 的 edge=${JSON.stringify(r.edge)} 非法（x1/x2/y1/y2）`));
      }
      if (r.kind === 'keepout' && !G.normShape(r.geometry)) {
        out.push(f('C001', 'error', `${where} 是 keepout 但 geometry 缺失或非法`));
      }
      if (r.exclude_refs !== undefined && (!Array.isArray(r.exclude_refs) || r.exclude_refs.some((x) => typeof x !== 'string'))) {
        out.push(f('C001', 'error', `${where} 的 exclude_refs 必须是字符串数组（禁布区豁免的器件位号）`));
      }
      if (r.kind === 'mounting_hole' && !(Number(r.x) >= 0 && Number(r.y) >= 0 && Number(r.d) > 0)) {
        out.push(f('C001', 'error', `${where} 是 mounting_hole 但 x/y/d 非法`));
      }
    }
  }

  // 显式电气规则（constraints.electrical，来自 req.electrical_rules 的传播；可缺省）
  // viaAnnularMin（E006 过孔环距）与 padAnnularMin（E010 通孔焊盘环距）校验完全同构，
  // 只是错误码不同：via 用 C033/C034，pad 用 C035/C036。
  const checkAnnular = (container, key, label, codes, reqField) => {
    const t = container[key];
    if (t === undefined) return;
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      out.push(f(codes.fields, 'error', `electrical.${key} 必须是对象 {value, unit, source, evidence, confirmed_by}；null ≠ 0，要表达"未提供"请整个删掉该字段`));
      return;
    }
    if (!(typeof t.value === 'number' && Number.isFinite(t.value) && t.value > 0)) {
      out.push(f(codes.fields, 'error', `electrical.${key}.value 必须是正有限数值（mil），实际 ${JSON.stringify(t.value)}`));
    }
    if (t.unit !== 'mil') out.push(f(codes.fields, 'error', `electrical.${key}.unit 必须是 "mil"，实际 ${JSON.stringify(t.unit)}`));
    if (!['user', 'frozen'].includes(t.source)) {
      out.push(f(codes.fields, 'error', `electrical.${key}.source 必须是 "user" 或 "frozen"，实际 ${JSON.stringify(t.source)}`, {
        fix: `回 req.json 的 electrical_rules.${reqField} 补来源，重跑 constraints derive`,
      }));
    }
    if (!t.evidence || (typeof t.evidence === 'string' && !t.evidence.trim())) {
      out.push(f(codes.fields, 'error', `electrical.${key}.evidence 缺失 —— ${label}阈值必须有可追溯出处（用户原话/制造厂规格/冻结记录）`));
    }
    if (!t.confirmed_by || (typeof t.confirmed_by === 'string' && !t.confirmed_by.trim())) {
      out.push(f(codes.confirm, 'error', `electrical.${key}.confirmed_by 缺失 —— 显式${label}阈值必须由人确认，Agent 不许自己确认`, {
        fix: '把阈值与出处念给用户，用户回"确认"后在 req.json 写 electrical_rules.confirmed_by，重跑 derive',
      }));
    }
  };

  if (c.electrical !== undefined) {
    if (!c.electrical || typeof c.electrical !== 'object' || Array.isArray(c.electrical)) {
      out.push(f('C001', 'error', 'electrical 存在但必须是对象'));
    } else {
      checkAnnular(c.electrical, 'viaAnnularMin', '过孔环距', { confirm: 'C033', fields: 'C034' }, 'via_annular_source');
      checkAnnular(c.electrical, 'padAnnularMin', '通孔焊盘环距', { confirm: 'C035', fields: 'C036' }, 'pad_annular_source');
      // 旧平铺格式（electrical.viaAnnularMinMil）：electrical.js 同样消费，这里一并校验
      const flat = c.electrical.viaAnnularMinMil;
      if (flat !== undefined && c.electrical.viaAnnularMin === undefined) {
        if (!(typeof flat === 'number' && Number.isFinite(flat) && flat > 0)) {
          out.push(f('C034', 'error', `electrical.viaAnnularMinMil 必须是正有限数值，实际 ${JSON.stringify(flat)}`));
        }
        if (!['user', 'frozen'].includes(c.electrical.viaAnnularMinSource)) {
          out.push(f('C034', 'error', `平铺格式必须同时给 electrical.viaAnnularMinSource（"user"|"frozen"），实际 ${JSON.stringify(c.electrical.viaAnnularMinSource)}`));
        }
      }
    }
  }

  // 未结构化的文本约束：这是 12-09 那块板最大的漏洞（keepouts 全是自然语言）
  const unparsed = Array.isArray(c.unparsed) ? c.unparsed : [];
  if (unparsed.length) {
    out.push(f('C005', 'error', `有 ${unparsed.length} 条约束还是自然语言，机器判不了`, {
      items: unparsed.map((u) => u.text),
      fix: '逐条改写成 L0/L1 条目（kind + 几何 + ref），或明确判定"不作为布局约束"后从 unparsed 删掉',
    }));
  }

  // L0 内部冲突：同一 ref 被两条互斥规则锁死
  const byRef = new Map();
  for (const r of c.levels.L0 || []) {
    if (!r || !r.ref) continue;
    if (!byRef.has(r.ref)) byRef.set(r.ref, []);
    byRef.get(r.ref).push(r);
  }
  for (const [ref, list] of byRef) {
    const sides = new Set(list.filter((r) => r.kind === 'side_fixed').map((r) => r.side));
    if (sides.size > 1) {
      out.push(f('C006', 'error', `${ref} 被两条 side_fixed 锁到不同面：${[...sides].join(' / ')}`));
    }
    const ats = list.filter((r) => r.kind === 'at_fixed');
    for (let i = 0; i < ats.length; i += 1) {
      for (let j = i + 1; j < ats.length; j += 1) {
        const d = Math.hypot(ats[i].x - ats[j].x, ats[i].y - ats[j].y);
        const tol = Math.max(ats[i].tolerance_mm || 0, ats[j].tolerance_mm || 0);
        if (d > tol) {
          out.push(f('C006', 'error', `${ref} 有两条 at_fixed 位置相差 ${d.toFixed(2)}mm，超过容差 ${tol}mm`));
        }
      }
    }
  }

  // 期望类别点名
  const expected = Array.isArray(c.expected_categories) ? c.expected_categories : DEFAULT_EXPECTED;
  const have = new Set((c.levels.L0 || []).map((r) => r && r.category).filter(Boolean));
  const missing = expected.filter((k) => !have.has(k));
  if (missing.length) {
    out.push(f('C013', 'warn', `以下常见硬约束类别一条都没有，点名问人确认是否真的不存在：${missing.join('、')}`, {
      missing,
      fix: '存在就补 L0 条目并标 category；不存在就在 expected_categories 里删掉该类',
    }));
  }
  return out;
}

// ---------------------------------------------------------------- 从需求派生
/**
 * 从 req.json 派生一份**草案**。派生结果里 L0 一律 confirmed_by=null，
 * 必须人确认后才能过 check —— 派生不是确认。
 */
function derive(req, opts = {}) {
  const mech = (req && req.mechanical) || {};
  const c = {
    schema: SCHEMA,
    unit: 'mm',
    generated_from: opts.reqFile ? path.basename(opts.reqFile) : 'req.json',
    board: {},
    levels: { L0: [], L1: [], L2: [], L3: [] },
    unparsed: [],
  };

  // 板框
  const size = mech.max_size_mm || {};
  if (size.d) {
    const r = Number(size.d) / 2;
    c.board.outline = { type: 'circle', cx: r, cy: r, r };
    c.board.assumed = `圆心取外接正方形中心 (${r}, ${r})，来自 max_size_mm.d=${size.d}`;
  } else if (size.l && size.w) {
    c.board.outline = { type: 'rect', x1: 0, y1: 0, x2: Number(size.l), y2: Number(size.w) };
    c.board.assumed = `矩形原点取 (0,0)，来自 max_size_mm ${size.l}×${size.w}`;
  } else {
    c.board.outline = null;
  }
  if (mech.board_thickness_mm) c.board.thickness_mm = Number(mech.board_thickness_mm);
  c.board.edge_clear_mm = Number(opts.edgeClearMm || 0.3);

  // 限高
  const mh = mech.max_height_mm || {};
  for (const [k, side] of [['front', 'top'], ['back', 'bottom']]) {
    if (mh[k] === undefined) continue;
    c.levels.L0.push({
      id: `height-${side}`,
      kind: 'height_max',
      side,
      mm: Number(mh[k]),
      category: 'height',
      source: `req.mechanical.max_height_mm.${k}`,
      confirmed_by: null,
      why: `${side === 'top' ? '正面' : '背面'}限高 ${mh[k]}mm`,
    });
  }

  // 安装孔
  for (const [i, h] of (mech.mounting_holes || []).entries()) {
    c.levels.L0.push({
      id: `hole-${i + 1}`,
      kind: 'mounting_hole',
      x: Number(h.x),
      y: Number(h.y),
      d: Number(h.d),
      margin_mm: Number(h.margin_mm || 0.5),
      source: `req.mechanical.mounting_holes[${i}]`,
      confirmed_by: null,
      why: '安装孔周边禁件',
    });
  }

  // 屏/显示接口的 mate：位置 + 朝向 + 容差
  const mate = mech.screen && mech.screen.mate;
  if (mate && mate.ref) {
    c.levels.L0.push({
      id: `mate-${mate.ref}`,
      kind: 'at_fixed',
      ref: mate.ref,
      x: Number(mate.center.x),
      y: Number(mate.center.y),
      rot: mate.rotation_deg === undefined ? undefined : Number(mate.rotation_deg),
      tolerance_mm: Number(mate.tolerance_mm || 0),
      category: 'display_connector',
      source: 'req.mechanical.screen.mate',
      confirmed_by: null,
      why: `${mate.ref} 是屏的板对板座，位置由屏决定`,
    });
  }

  // 文本 keepout：全部进 unparsed，强制结构化
  for (const [i, text] of (mech.keepouts || []).entries()) {
    c.unparsed.push({ text: String(text), source: `req.mechanical.keepouts[${i}]` });
  }

  // 需求里已经结构化的布局通道（以后新增需求就写这里）
  for (const r of (req && req.placement) || []) {
    const lv = r.level && KINDS[r.level] ? r.level : 'L0';
    c.levels[lv].push({ ...r, confirmed_by: r.confirmed_by || null, source: r.source || 'req.placement' });
  }

  // 显式电气规则传播（req.electrical_rules → constraints.electrical → electrical.js E006/E010）。
  // 只在阈值非空时传播；null ≠ 0，留空即"未提供"，下游保持 fail-closed。
  // 三件套（source/evidence/confirmed_by）的完整性由 req.js check 把守，这里原样携带；
  // confirmed_by 是两条规则共用的人工确认字段。
  const er = (req && req.electrical_rules) || null;
  const propagate = (prefix, key) => {
    const mil = er ? er[`${prefix}_min_mil`] : null;
    if (mil === null || mil === undefined || mil === '') return null;
    return {
      [key]: {
        value: Number(mil),
        unit: 'mil',
        source: er[`${prefix}_source`] || null,
        evidence: er[`${prefix}_evidence`] || null,
        confirmed_by: er.confirmed_by || null,
      },
    };
  };
  const viaPart = propagate('via_annular', 'viaAnnularMin');
  const padPart = propagate('pad_annular', 'padAnnularMin');
  if (viaPart || padPart) c.electrical = Object.assign({}, viaPart, padPart);

  // L2 / L3 默认值
  c.levels.L2.push(
    { id: 'clear', kind: 'clear', mm: Number(opts.clearMm || 0.16), why: '走线到焊盘的最小间距（6.3mil）' },
    { id: 'probe', kind: 'probe', mm: Number(opts.probeMm || 1.0), why: '引脚出口探测距离' },
    { id: 'long-net', kind: 'long_net', mm: Number(opts.longNetMm || 40), why: '超过这个长度的网络算长网络（切平面风险）' },
    { id: 'density-cell', kind: 'density_cell', mm: Number(opts.densityCellMm || 5), why: '密度分桶边长' },
  );
  c.levels.L3.push(
    { id: 'grid', kind: 'grid', mm: Number(opts.gridMm || 0.5), why: '器件坐标吸附栅格' },
    { id: 'align-tol', kind: 'align_tol', mm: Number(opts.alignTolMm || 0.1), why: '成行成列判定容差' },
  );
  return c;
}

// ---------------------------------------------------------------- 取值
function pick(c, level, kind, fallback) {
  const r = ((c.levels && c.levels[level]) || []).find((x) => x && x.kind === kind);
  return r && r.mm !== undefined ? Number(r.mm) : fallback;
}

function l2(c) {
  return {
    clear: pick(c, 'L2', 'clear', 0.16),
    probe: pick(c, 'L2', 'probe', 1.0),
    longNet: pick(c, 'L2', 'long_net', 40),
    densityCell: pick(c, 'L2', 'density_cell', 5),
  };
}

function l3(c) {
  return {
    grid: pick(c, 'L3', 'grid', 0.5),
    alignTol: pick(c, 'L3', 'align_tol', 0.1),
  };
}

/** 细间距器件要求的额外留铜：按 pitch 反推。0.4mm → 约 0.234mm（9.2mil）。 */
function escapeMargin(c, pitchMm) {
  const r = ((c.levels && c.levels.L2) || []).find((x) => x && x.kind === 'escape_margin' && Number(x.pitch_mm) <= pitchMm + 1e-9);
  return r ? Number(r.min_clear_mm) : null;
}

// ---------------------------------------------------------------- L0 判定
function evalL0(model, c, opts = {}) {
  const out = [];
  const outline = G.normShape(c.board && c.board.outline);
  const edgeClear = Number((c.board && c.board.edge_clear_mm) || 0.3);
  const comps = new Map(model.comps.map((x) => [x.ref, x]));
  const heights = opts.heights || null;

  if (outline) {
    for (const p of model.pads) {
      const corners = G.rectCorners(p.x, p.y, p.w, p.h, p.rot);
      const worst = Math.max(...corners.map(([x, y]) => G.distToShapeEdge(x, y, outline)));
      if (worst > -edgeClear) {
        out.push(f('C020', 'error', `${p.ref} 焊盘 ${p.number} 铜皮离板边 ${worst.toFixed(2)}mm（要求内缩 ≥${edgeClear}mm）`, {
          ref: p.ref, pad: p.number,
        }));
      }
    }
  }

  for (const r of (c.levels && c.levels.L0) || []) {
    if (!r || !L0_KINDS.has(r.kind)) continue;
    if (r.kind === 'keepout') {
      const shape = G.normShape(r.geometry);
      const sides = r.side === 'both' || !r.side ? ['top', 'bottom'] : [r.side];
      const exempt = new Set(Array.isArray(r.exclude_refs) ? r.exclude_refs : []);
      for (const p of model.pads) {
        if (exempt.has(p.ref)) continue; // 禁布区豁免：连接器/天线本体允许压在槽口/禁铜区上
        if (!p.sides.some((s) => sides.includes(s))) continue;
        const box = M.padBox(p);
        const hit = shape.type === 'circle'
          ? G.pointInCircle(p.x, p.y, shape, Math.max(p.w, p.h) / 2)
          : G.rectsOverlap(box, shape);
        if (hit) {
          out.push(f('C021', 'error', `${p.ref} 焊盘 ${p.number} 落在禁布区 ${r.id}`, { ref: p.ref, pad: p.number, rule: r.id }));
        }
      }
      continue;
    }
    if (r.kind === 'mounting_hole') {
      const circle = { cx: Number(r.x), cy: Number(r.y), r: Number(r.d) / 2 + Number(r.margin_mm || 0.5) };
      for (const p of model.pads) {
        if (G.pointInCircle(p.x, p.y, circle, Math.max(p.w, p.h) / 2)) {
          out.push(f('C022', 'error', `${p.ref} 焊盘 ${p.number} 侵入安装孔 ${r.id} 的禁件圈`, { ref: p.ref, pad: p.number, rule: r.id }));
        }
      }
      continue;
    }
    if (r.kind === 'height_max') {
      if (!heights) {
        out.push(f('C008', 'warn', `限高规则 ${r.id} 无法判定：没给选型锁（缺 height_mm）`, { rule: r.id }));
        continue;
      }
      for (const comp of model.comps) {
        if (comp.side !== r.side) continue;
        const h = heights.get(comp.ref);
        if (h === undefined) continue;
        if (h > Number(r.mm)) {
          out.push(f('C023', 'error', `${comp.ref} 高 ${h}mm 超过${r.side === 'top' ? '正面' : '背面'}限高 ${r.mm}mm`, { ref: comp.ref, rule: r.id }));
        }
      }
      continue;
    }
    // 以下都需要 ref
    const comp = comps.get(r.ref);
    if (!comp) {
      out.push(f('C007', 'error', `L0 规则 ${r.id} 指向的器件 ${r.ref} 在布局里不存在`, { rule: r.id, ref: r.ref }));
      continue;
    }
    if (r.kind === 'side_fixed') {
      if (comp.side !== r.side) {
        out.push(f('C024', 'error', `${r.ref} 必须在${r.side === 'top' ? '正面' : '背面'}，实际在${comp.side === 'top' ? '正面' : '背面'}`, { ref: r.ref, rule: r.id }));
      }
      continue;
    }
    if (r.kind === 'at_fixed') {
      const tol = Number(r.tolerance_mm || 0);
      const d = Math.hypot(comp.x - Number(r.x), comp.y - Number(r.y));
      if (d > tol + 1e-9) {
        out.push(f('C025', 'error', `${r.ref} 偏离冻结位置 ${d.toFixed(2)}mm（容差 ${tol}mm）`, { ref: r.ref, rule: r.id }));
      }
      if (r.rot !== undefined && Number(r.rot) !== comp.rot) {
        out.push(f('C026', 'error', `${r.ref} 朝向 ${comp.rot}° 与冻结值 ${r.rot}° 不符`, { ref: r.ref, rule: r.id }));
      }
      continue;
    }
    if (r.kind === 'edge_fixed' || r.kind === 'opening_outward') {
      const box = M.compBox(comp);
      if (!outline || !box) {
        out.push(f('C010', 'error', `规则 ${r.id} 需要板框与器件铜皮包围盒，当前缺失`, { rule: r.id }));
        continue;
      }
      const d = G.distToEdge(box, outline, r.edge);
      const max = Number(r.max_offset_mm || 0);
      if (!(d <= max + 1e-9)) {
        out.push(f('C027', 'error', `${r.ref} 离 ${r.edge} 边 ${d.toFixed(2)}mm，超过允许的 ${max}mm（必须在板边）`, { ref: r.ref, rule: r.id }));
      }
      if (r.rot_allowed && Array.isArray(r.rot_allowed) && !r.rot_allowed.includes(comp.rot)) {
        out.push(f('C028', 'error', `${r.ref} 朝向 ${comp.rot}° 不在允许集合 [${r.rot_allowed.join(',')}] 内（开口必须对外）`, { ref: r.ref, rule: r.id }));
      }
      continue;
    }
  }
  return out;
}

// ---------------------------------------------------------------- L1 判定（罚分，不阻断）
function evalL1(model, c) {
  const out = [];
  const comps = new Map(model.comps.map((x) => [x.ref, x]));
  for (const r of (c.levels && c.levels.L1) || []) {
    if (!r || !L1_KINDS.has(r.kind)) continue;
    const a = comps.get(r.ref);
    const b = comps.get(r.target);
    if (!a || !b) {
      out.push(f('C030', 'warn', `L1 规则 ${r.id} 指向的器件不存在（${r.ref} / ${r.target}）`, { rule: r.id }));
      continue;
    }
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (r.kind === 'near' && d > Number(r.max_dist_mm)) {
      out.push(f('C031', 'penalty', `${r.ref} 距 ${r.target} ${d.toFixed(2)}mm，超过要求的 ${r.max_dist_mm}mm`, { rule: r.id, ref: r.ref, dist: Number(d.toFixed(3)) }));
    }
    if (r.kind === 'min_dist' && d < Number(r.min_dist_mm)) {
      out.push(f('C032', 'penalty', `${r.ref} 距 ${r.target} ${d.toFixed(2)}mm，小于隔离要求的 ${r.min_dist_mm}mm`, { rule: r.id, ref: r.ref, dist: Number(d.toFixed(3)) }));
    }
  }
  return out;
}

/** 被 L0 锁死、候选生成时**绝不允许移动**的器件集合。 */
function frozenRefs(c) {
  const s = new Set();
  for (const r of (c.levels && c.levels.L0) || []) {
    if (!r) continue;
    if (['side_fixed', 'at_fixed', 'edge_fixed', 'opening_outward'].includes(r.kind) && r.ref) s.add(r.ref);
  }
  return s;
}

module.exports = {
  SCHEMA, L0_KINDS, L1_KINDS, L2_KINDS, L3_KINDS, DEFAULT_EXPECTED,
  validate, derive, evalL0, evalL1, l2, l3, escapeMargin, frozenRefs, pick,
};
