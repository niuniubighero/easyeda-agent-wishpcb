#!/usr/bin/env node
/**
 * req.js — 非电气需求采集器（pcb-requirements 层的核心门禁）
 *
 * 为什么要这一层：easyeda-eprj3 的 intake.js 只采电气需求（功能/电源/接口/MCU）。
 * 12-04 的 ESP32-S3 项目返工 8 轮，根因不是电气需求不清，而是**非电气需求从未被采集**：
 * 板子怎么用、装不装壳、谁焊、排针行距多少、接口朝哪边开孔——一个字段都没有。
 *
 * 本脚本不重写电气采集，直接复用 eprj3 的 intake.check()；只补机械/装配/使用/外壳四组字段。
 *
 * 档位：
 *   required — 缺了不许开工，exit 1
 *   ask      — 一次问完，带"不回答会用什么"，答完才允许进选型
 *   default  — 不问，套默认值并在确认点展示（可否决）
 *
 * 用法：
 *   node req.js template --out req.json
 *   node req.js check    --req req.json [--json]
 *   node req.js fields
 */

'use strict';
const fs = require('fs');
const path = require('path');

/** 各家 Agent 的用户级配置目录名（HOME 下）。探测顺序即优先级。 */
const AGENT_DIRS = [
  '.claude', '.codex', '.cursor', '.agents', '.gemini',
  '.workbuddy', '.config/opencode', '.trae', '.windsurf', '.openclaw',
];

// ---------------------------------------------------------------- 复用电气档
function loadIntake() {
  const candidates = [
    process.env.EPRJ3_INTAKE,
    // 同级目录优先：easyeda-eprj3 与本 skill 装在同一个 skills 根下
    path.join(__dirname, '..', '..', 'easyeda-eprj3', 'scripts', 'lib', 'intake.js'),
  ].filter(Boolean);
  const home = process.env.HOME || process.env.USERPROFILE || '';
  for (const d of AGENT_DIRS) {
    if (home) candidates.push(path.join(home, d, 'skills', 'easyeda-eprj3', 'scripts', 'lib', 'intake.js'));
  }
  for (const p of candidates) {
    try { return require(path.resolve(p)); } catch (e) { /* 试下一个 */ }
  }
  return null;
}

// ---------------------------------------------------------------- 非电气字段表
// key 用点路径；tier 决定门禁强度；q 是直接贴给用户的追问文案。
// when: 只在条件成立时才追问（条件不成立则整条跳过，不算缺失）。
const MECH = [
  // ---- 使用场景 ----
  { key: 'usage.scenario', tier: 'required', group: '使用场景',
    q: '这块板最终怎么用？插面包板 / 装进外壳 / 裸板手持 / 嵌入别的设备？（决定接口朝向与排针位置）' },
  { key: 'usage.breadboard_pitch_mil', tier: 'ask', group: '使用场景',
    when: (r) => /面包板|breadboard/i.test(String(getPath(r, 'usage.scenario') || '')),
    def: 1000,
    q: '插面包板时排针行距要多少 mil？（行业惯例 1000mil 跨中槽；不回答按 1000）' },
  { key: 'usage.operator', tier: 'ask', group: '使用场景', def: null,
    q: '谁操作这块板？手指要不要能按到按键、插拔接口？（写"无特殊要求"也算回答）' },
  { key: 'usage.cable_exit', tier: 'ask', group: '使用场景', def: null,
    q: '线缆从哪个方向出线？（前/后/左/右/上；不回答则选型阶段按板边最近方向估）' },

  // ---- 外壳 ----
  { key: 'enclosure.has_enclosure', tier: 'required', group: '外壳',
    q: '这块板要不要装外壳？（要 → 必须给出每个接口的开孔位置；不要 → 板边即最终边界）' },
  { key: 'enclosure.openings', tier: 'ask', group: '外壳', def: [],
    when: (r) => truthy(getPath(r, 'enclosure.has_enclosure')),
    q: '外壳上每个开孔在哪条边、什么位置、多大？（逐个接口列；不回答则无法判断接口能否露出）' },
  { key: 'enclosure.wall_thickness_mm', tier: 'ask', group: '外壳', def: null,
    when: (r) => truthy(getPath(r, 'enclosure.has_enclosure')),
    q: '外壳壁厚多少 mm？（影响沉板/贴板连接器的唇口能否穿出）' },
  { key: 'enclosure.board_edge_exposed', tier: 'ask', group: '外壳', def: null,
    when: (r) => truthy(getPath(r, 'enclosure.has_enclosure')),
    q: '板边是贴着外壳内壁，还是留缝？（贴壁 → 板边禁布器件；留缝 → 记下缝宽）' },

  // ---- 装配 ----
  { key: 'assembly.who', tier: 'required', group: '装配',
    q: '谁来焊？自己手焊 / 工厂 SMT / 混合（部分手焊）？（决定封装选择与双面可行性）' },
  { key: 'assembly.reflow_sides', tier: 'required', group: '装配',
    q: '回流焊几面？单面回流 / 双面回流 / 全手焊？（单面 → 背面一律不许放件，这是硬约束）' },
  { key: 'assembly.order_constraints', tier: 'ask', group: '装配', def: [],
    q: '有没有装配顺序要求？（例如"排针必须最后手焊"、"外壳先扣再焊"；不回答则由布局层推演）' },
  { key: 'assembly.fixation', tier: 'ask', group: '装配', def: null,
    q: '板子怎么固定？螺丝孔 / 卡扣 / 悬空 / 导轨？（决定固定孔与禁布区）' },

  // ---- 机械边界 ----
  { key: 'mechanical.max_size_mm', tier: 'required', group: '机械边界',
    q: '板子最大能多大？（给长×宽上限，单位 mm；这是硬上限，不是目标值）' },
  { key: 'mechanical.max_height_mm', tier: 'ask', group: '机械边界', def: null,
    q: '正/背面器件限高多少 mm？（装外壳时通常由内腔决定；不回答则按无限制并在评审时标红）' },
  { key: 'mechanical.board_thickness_mm', tier: 'default', group: '机械边界', def: 1.6,
    note: '默认 1.6mm。沉板连接器必须与板厚匹配（CB1.6 配 1.6 板，CB0.8 配 0.8 板），改板厚要重新核对连接器型号' },
  { key: 'mechanical.mounting_holes', tier: 'ask', group: '机械边界', def: [],
    q: '固定孔在哪、孔径多少？（不回答则不加孔）' },
  { key: 'mechanical.keepouts', tier: 'ask', group: '机械边界', def: [],
    q: '有没有禁布区？（板载天线区、结构凸台、散热片位置；不回答则只保留天线禁区）' },

  // ---- 接口机械属性（逐个接口） ----
  { key: 'interfaces_detail', tier: 'required', group: '接口机械属性', isList: true,
    q: '每个对外接口的机械属性：类型、插拔方向、是否插拔件、插拔后外伸多少、手指要多大空间？（逐个列；这一项缺了无法排布局）' },
];

// 接口机械属性的必填子字段（每个接口条目内）
const IFACE_REQUIRED = ['name', 'kind', 'plug_direction', 'pluggable'];
const IFACE_RECOMMENDED = ['overhang_mm', 'finger_space_mm', 'edge', 'cable_exit'];

// ---------------------------------------------------------------- 工具
function getPath(obj, key) {
  return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, key, val) {
  const parts = key.split('.');
  let o = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (typeof o[parts[i]] !== 'object' || o[parts[i]] === null) o[parts[i]] = {};
    o = o[parts[i]];
  }
  o[parts[parts.length - 1]] = val;
}
function truthy(v) {
  if (v === undefined || v === null || v === '' || v === false) return false;
  if (typeof v === 'string') return !/^(no|false|无|不要|不装|否|0)$/i.test(v.trim());
  if (Array.isArray(v)) return v.length > 0;
  return true;
}
function empty(v) {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
}

/**
 * 必填判定的严格版：对象型字段要求每个叶子都有值。
 * {w:null,h:null} 在 empty() 下不算空，于是板框上限被当成"已填"放过去 ——
 * 而布局层的 M001 完全依赖 max_size_mm，等于这条门禁静默失效（2026-12-08 测试抓出）。
 */
function missingValue(v) {
  if (v === undefined || v === null || v === '') return true;
  if (Array.isArray(v)) return !v.length;
  if (typeof v === 'object') {
    const vals = Object.values(v);
    return !vals.length || vals.some(missingValue);
  }
  return false;
}
function readJson(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1); // 记事本存的 BOM
  return JSON.parse(s);
}
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : null;
}
function has(name) { return process.argv.includes(`--${name}`); }

// ---------------------------------------------------------------- template
function template() {
  const base = {
    name: 'my-board',
    function: '',
    power: { input: '', rails: [], current_mA: null },
    interfaces: [],
    mcu: null,
    board: { width: null, height: null, layers: 2 },
    package: '0603',
    constraints: { differential: [], crystal: null },
    cost: { target_usd: null, quantity: 10 },
    environment: { temp_c: [-20, 70] },
    output: { schematic_only: false },
    recipes: [],
    // ---- 以下为 pcb-requirements 新增（非电气）----
    usage: {
      scenario: '',
      breadboard_pitch_mil: null,
      operator: null,
      cable_exit: null,
    },
    enclosure: {
      has_enclosure: null,
      openings: [],
      wall_thickness_mm: null,
      board_edge_exposed: null,
    },
    assembly: {
      who: '',
      reflow_sides: '',
      order_constraints: [],
      fixation: null,
    },
    mechanical: {
      max_size_mm: { w: null, h: null },
      max_height_mm: { front: null, back: null },
      board_thickness_mm: 1.6,
      mounting_holes: [],
      keepouts: [],
    },
    // 结构化布局约束（S1 产出 → constraints derive 消费）。
    // 每一条都必须带 level（L0/L1/L2/L3）与 source；L0 的 confirmed_by 由人确认后填。
    // 屏接口必须在正面、传感器必须在背面、按键在板边、Type-C 开口对外 —— 全写在这里，
    // 不许只写在 keepouts 的自然语言里（机器判不了，C005 会拦）。
    placement: [
      {
        id: 'example-usbc',
        level: 'L0',
        kind: 'opening_outward',
        ref: 'J1',
        edge: 'x2',
        max_offset_mm: 0.5,
        rot_allowed: [90, 270],
        category: 'external_port',
        source: 'req.mechanical / 用户 2026-12-11 确认',
        confirmed_by: null,
        why: '示例条目：Type-C 必须在板边凹槽且开口对外。按实际改写或删除',
      },
    ],
    // 逐个接口的机械属性。pluggable=true 的必须给 overhang_mm（插拔后外伸长度）
    interfaces_detail: [
      {
        name: 'USB-C',
        kind: 'connector',
        pluggable: true,
        plug_direction: 'right',
        edge: 'right',
        overhang_mm: null,
        finger_space_mm: null,
        cable_exit: 'right',
        note: '示例条目，按实际接口改写或删除',
      },
    ],
    // 显式电气规则（可选，默认全 null）。填了值才要求三件套齐：
    // source（user|frozen）、evidence（出处）、confirmed_by（人确认，两条规则共用）—— Agent 不许自动填。
    // 下游链路：req.js check → constraints derive → electrical.js
    //   via_annular_* → constraints.electrical.viaAnnularMin → E006（过孔环距）
    //   pad_annular_* → constraints.electrical.padAnnularMin → E010（通孔焊盘环距）
    // 不填时对应门禁保持 fail-closed（E006 另有 PCB DRC 覆盖证明的例外，E010 没有）。
    electrical_rules: {
      via_annular_min_mil: null,
      via_annular_source: null,
      via_annular_evidence: null,
      pad_annular_min_mil: null,
      pad_annular_source: null,
      pad_annular_evidence: null,
      confirmed_by: null,
    },
  };
  return base;
}

// ---------------------------------------------------------------- check
function checkMech(req) {
  const missing = [];
  const ask = [];
  const defaults = [];
  const notes = [];

  for (const f of MECH) {
    if (f.when && !f.when(req)) continue; // 条件不成立 → 整条跳过
    const v = getPath(req, f.key);
    if (f.tier === 'required') {
      if (missingValue(v)) missing.push({ key: f.key, q: f.q, group: f.group });
      continue;
    }
    if (f.tier === 'ask') {
      if (empty(v)) ask.push({ key: f.key, q: f.q, fallback: f.def, group: f.group });
      continue;
    }
    if (empty(v) && f.def !== undefined) {
      setPath(req, f.key, f.def);
      const meaningful = !(f.def === null || (Array.isArray(f.def) && !f.def.length));
      if (meaningful) defaults.push({ key: f.key, value: f.def, note: f.note, group: f.group });
    }
  }

  // 接口条目内部字段体检
  const ifaces = getPath(req, 'interfaces_detail');
  if (Array.isArray(ifaces)) {
    ifaces.forEach((it, idx) => {
      const label = it && it.name ? it.name : `#${idx + 1}`;
      for (const k of IFACE_REQUIRED) {
        if (empty(it && it[k])) {
          missing.push({
            key: `interfaces_detail[${idx}].${k}`,
            q: `接口「${label}」缺 ${k}（${k === 'plug_direction' ? '插拔方向' : k === 'pluggable' ? '是否插拔件' : k === 'kind' ? '类型' : '名称'}）`,
            group: '接口机械属性',
          });
        }
      }
      // 插拔件必须给外伸长度 —— 这是 12-05「沉板唇口穿不出去」那类错的直接防线
      let overhangBlocked = false;
      if (it && truthy(it.pluggable) && empty(it.overhang_mm)) {
        overhangBlocked = true;
        missing.push({
          key: `interfaces_detail[${idx}].overhang_mm`,
          q: `接口「${label}」是插拔件，必须给插拔后外伸长度 overhang_mm（mm）。连接器唇口外伸、卡体插入外伸都算`,
          group: '接口机械属性',
        });
      }
      for (const k of IFACE_RECOMMENDED) {
        // 已经在必填里阻断的字段不再重复进建议问
        if (k === 'overhang_mm' && overhangBlocked) continue;
        if (empty(it && it[k])) {
          ask.push({
            key: `interfaces_detail[${idx}].${k}`,
            q: `接口「${label}」建议补 ${k}（不回答则布局层按最近板边估，并在评审图标注为假设）`,
            fallback: null,
            group: '接口机械属性',
          });
        }
      }
    });
  }

  // placement 结构化约束体检（S1 → constraints.json 的通道）
  const placement = getPath(req, 'placement');
  if (Array.isArray(placement) && placement.length) {
    let l0Unconfirmed = 0;
    placement.forEach((it, idx) => {
      const label = (it && it.id) || `#${idx + 1}`;
      if (!it || typeof it !== 'object') {
        missing.push({ key: `placement[${idx}]`, q: `布局约束「${label}」不是对象`, group: '布局约束' });
        return;
      }
      for (const k of ['id', 'level', 'kind']) {
        if (empty(it[k])) {
          missing.push({ key: `placement[${idx}].${k}`, q: `布局约束「${label}」缺 ${k}（level 必须是 L0/L1/L2/L3）`, group: '布局约束' });
        }
      }
      if (it.level && !['L0', 'L1', 'L2', 'L3'].includes(String(it.level))) {
        missing.push({ key: `placement[${idx}].level`, q: `布局约束「${label}」的 level 非法：${it.level}（必须是 L0/L1/L2/L3）`, group: '布局约束' });
      }
      if (String(it.level) === 'L0' && empty(it.confirmed_by)) l0Unconfirmed += 1;
    });
    if (l0Unconfirmed) {
      notes.push(`有 ${l0Unconfirmed} 条 L0 冻结约束未确认（confirmed_by 为空）。L0 必须由用户逐条确认后才生效 —— constraints check 会以 C003 拦下，Agent 不许自己填。`);
    }
  }

  // electrical_rules 显式电气规则体检（S1 → constraints → electrical.js E006/E010 的通道）
  // via_annular_* 与 pad_annular_* 校验完全同构；confirmed_by 是两条规则共用的人工确认字段。
  const er = getPath(req, 'electrical_rules');
  if (er !== undefined && er !== null) {
    if (typeof er !== 'object' || Array.isArray(er)) {
      missing.push({ key: 'electrical_rules', q: 'electrical_rules 必须是对象（含 via_annular_min_mil / via_annular_source / via_annular_evidence / pad_annular_min_mil / pad_annular_source / pad_annular_evidence / confirmed_by）', group: '电气规则' });
    } else {
      const ER_RULES = [
        { prefix: 'via_annular', code: 'E006' },
        { prefix: 'pad_annular', code: 'E010' },
      ];
      const isProvided = (k) => !(er[k] === null || er[k] === undefined || er[k] === '');
      const anyThreshold = ER_RULES.some((r) => isProvided(`${r.prefix}_min_mil`));
      for (const rule of ER_RULES) {
        const minKey = `${rule.prefix}_min_mil`;
        const srcKey = `${rule.prefix}_source`;
        const evKey = `${rule.prefix}_evidence`;
        const v = er[minKey];
        if (isProvided(minKey)) {
          const n = Number(v);
          if (!Number.isFinite(n) || n <= 0) {
            missing.push({ key: `electrical_rules.${minKey}`, q: `${minKey} 必须是正有限数值（mil），实际 ${JSON.stringify(v)}。0 与负数非法 —— 要表达"不设阈值"请留 null`, group: '电气规则' });
          }
          if (!['user', 'frozen'].includes(er[srcKey])) {
            missing.push({ key: `electrical_rules.${srcKey}`, q: `填了 ${minKey} 就必须给 ${srcKey}（"user" 或 "frozen"）—— 阈值来源必须可追溯，Agent 不许猜`, group: '电气规则' });
          }
          if (empty(er[evKey])) {
            missing.push({ key: `electrical_rules.${evKey}`, q: `填了 ${minKey} 就必须给 ${evKey}（出处：用户原话/制造厂规格/冻结记录）`, group: '电气规则' });
          }
          if (empty(er.confirmed_by)) {
            missing.push({ key: 'electrical_rules.confirmed_by', q: `填了 ${minKey} 就必须给 confirmed_by（人确认后写入用户名/日期）。Agent 不许自己确认`, group: '电气规则' });
          }
        } else if (!empty(er[srcKey]) || !empty(er[evKey]) || (!anyThreshold && !empty(er.confirmed_by))) {
          notes.push(`electrical_rules 未提供 ${minKey}（null），但填了 source/evidence/confirmed_by 之一 —— 请要么补全阈值，要么把多余字段清回 null；constraints derive 只在阈值非空时传播。`);
        }
      }
    }
  }

  // 交叉一致性：单面回流 vs 背面有件（此刻还没布局，这里只做规则提示）
  const sides = String(getPath(req, 'assembly.reflow_sides') || '');
  if (/单面|single/i.test(sides)) {
    notes.push('单面回流：布局阶段背面一律禁止放件（插拔件投影区与其焊头区同样单面）。此约束会写进 selection.lock.json 交给布局层强制执行。');
  }
  if (/双面|double/i.test(sides)) {
    notes.push('双面回流：需在布局层推演装配顺序，任何「先装 A 才能焊 B」的组合即违规。');
  }
  const th = getPath(req, 'mechanical.board_thickness_mm');
  if (th && Math.abs(Number(th) - 1.6) > 0.01) {
    notes.push(`板厚 ${th}mm ≠ 1.6mm：沉板连接器型号必须与板厚匹配（CB1.6 配 1.6 板 / CB0.8 配 0.8 板），选型阶段要重新核对。`);
  }
  const maxSize = getPath(req, 'mechanical.max_size_mm');
  if (maxSize && !empty(maxSize.w) && !empty(maxSize.h)) {
    notes.push(`板框上限 ${maxSize.w}×${maxSize.h}mm：这是硬上限。布局层超出即违规，不允许"稍微超一点"。`);
  }

  return { ready: !missing.length, missing, ask, defaults, notes };
}

// eprj3 的 q 是 {zh,en} 对象，本层的 q 是纯字符串 —— 统一成字符串再渲染
function qText(q) {
  if (!q) return '';
  if (typeof q === 'string') return q;
  return q.zh || q.en || JSON.stringify(q);
}

function check(req) {
  const intake = loadIntake();
  let elec = { ready: true, missing: [], ask: [], defaults: [], notes: [] };
  if (intake) {
    elec = intake.check(req);
    elec.missing.forEach((m) => { m.group = '电气'; m.q = qText(m.q); });
    elec.ask.forEach((a) => { a.group = '电气'; a.q = qText(a.q); });
    elec.defaults.forEach((d) => { d.group = '电气'; });
  } else {
    elec.notes.push('未找到 easyeda-eprj3 的 intake.js，电气档未检查。设 EPRJ3_INTAKE 环境变量指向它。');
  }
  const mech = checkMech(req);
  return {
    ready: elec.ready && mech.ready,
    missing: [...elec.missing, ...mech.missing],
    ask: [...elec.ask, ...mech.ask],
    defaults: [...elec.defaults, ...mech.defaults],
    notes: [...elec.notes, ...mech.notes],
    intakeAvailable: !!intake,
  };
}

// ---------------------------------------------------------------- 渲染
function groupBy(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const g = r[key] || '其他';
    if (!m.has(g)) m.set(g, []);
    m.get(g).push(r);
  }
  return m;
}

function renderQuestions(res) {
  const L = [];
  L.push('需求采集结果');
  L.push('='.repeat(60));
  if (res.missing.length) {
    L.push('');
    L.push(`■ 必填（缺了不能开工）共 ${res.missing.length} 条：`);
    for (const [g, rows] of groupBy(res.missing, 'group')) {
      L.push(`  【${g}】`);
      rows.forEach((m) => L.push(`    - ${m.key}: ${m.q}`));
    }
  }
  if (res.ask.length) {
    L.push('');
    L.push(`■ 建议问（一次问完，不回答会用默认值）共 ${res.ask.length} 条：`);
    for (const [g, rows] of groupBy(res.ask, 'group')) {
      L.push(`  【${g}】`);
      rows.forEach((a) => {
        const fb = a.fallback === null || a.fallback === undefined
          ? '不回答则留空并标为假设'
          : `不回答则用 ${JSON.stringify(a.fallback)}`;
        L.push(`    - ${a.key}: ${a.q}（${fb}）`);
      });
    }
  }
  if (res.defaults.length) {
    L.push('');
    L.push('■ 已套用的默认值（可否决）：');
    res.defaults.forEach((d) => L.push(`  - ${d.key} = ${JSON.stringify(d.value)} — ${d.note || ''}`));
  }
  if (res.notes.length) {
    L.push('');
    L.push('■ 约束提示：');
    res.notes.forEach((n) => L.push(`  - ${n}`));
  }
  L.push('');
  L.push(res.ready
    ? '→ 必填齐了。可以进选型阶段（select.js）。'
    : '→ 必填未齐。把上面的追问清单一次性发给用户，不要串行追问。');
  return L.join('\n');
}

function fieldsTable() {
  const L = ['tier      group          key                                    说明/问题', '-'.repeat(100)];
  for (const f of MECH) {
    const cond = f.when ? ' [条件触发]' : '';
    L.push(`${(f.tier + cond).padEnd(22)}${(f.group || '').padEnd(12)}${f.key.padEnd(40)}${f.q}`);
  }
  L.push('');
  L.push(`接口条目必填子字段：${IFACE_REQUIRED.join(', ')}`);
  L.push(`接口条目建议子字段：${IFACE_RECOMMENDED.join(', ')}`);
  L.push('电气字段不在此表——由 easyeda-eprj3 的 intake.js 负责（node scripts/intake.js fields）。');
  return L.join('\n');
}

// ---------------------------------------------------------------- main
function main() {
  const cmd = process.argv[2];
  if (cmd === 'template') {
    const out = arg('out');
    const tpl = template();
    if (out) {
      fs.writeFileSync(out, JSON.stringify(tpl, null, 2) + '\n', 'utf8');
      console.log(`需求模板 → ${out}`);
      console.log(`填好后：node ${path.basename(__filename)} check --req ${out}`);
    } else {
      process.stdout.write(JSON.stringify(tpl, null, 2) + '\n');
    }
    return 0;
  }
  if (cmd === 'check') {
    const p = arg('req');
    if (!p) { console.error('用法: node req.js check --req req.json [--json]'); return 2; }
    let req;
    try { req = readJson(p); } catch (e) {
      console.error(`读不到或解析不了 ${p}：${e.message}`);
      console.error('用法: node req.js check --req req.json [--json]');
      return 2;
    }
    const res = check(req);
    if (has('json')) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else {
      console.log(renderQuestions(res));
    }
    return res.ready ? 0 : 1;
  }
  if (cmd === 'fields') {
    console.log(fieldsTable());
    return 0;
  }
  console.error('用法:\n  node req.js template --out req.json\n  node req.js check --req req.json [--json]\n  node req.js fields');
  return 2;
}

if (require.main === module) process.exit(main());

module.exports = { MECH, IFACE_REQUIRED, IFACE_RECOMMENDED, template, check, checkMech, renderQuestions, loadIntake };
