#!/usr/bin/env node
/**
 * select.js — 选型冻结器（pcb-requirements 层的第二道门禁）
 *
 * 为什么需要：12-04 的根因之一是「选型错误在布局阶段才暴露，成本被转嫁到布局」。
 * 按键选了 6×6 才发现要塞进 3×4 的位置；USB-C 选了贴板才发现要沉板。
 * 本脚本把选型结果冻结成 selection.lock.json，并强制每个关键件带齐：
 *   本体 XY + 高度 Z + 安装方式 + 是否插拔件 + 插拔包络 + 数据来源 + 快照时间
 * 缺任何一项都 exit 1 —— 不允许"先选个型号，尺寸以后再说"。
 *
 * 数据来源（全部已实测可用，见 references/data-sources.md）：
 *   lcsc-mcp 官方连接器 → 价格/库存/MOQ/阶梯/交期/paramList/规格书
 *   供应商图纸 / 3D STEP → 机械尺寸（API 拿不到 3D 几何，必须人工补）
 *
 * 用法：
 *   node select.js init   --req req.json --out selection.lock.json
 *   node select.js add    --lock selection.lock.json --lcsc C2906290 --role connector --ref J1 [--set key=value ...]
 *   node select.js check  --lock selection.lock.json [--json]
 *   node select.js freeze --lock selection.lock.json
 */

'use strict';
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- 关键件定义
// 关键件 = 选错会导致布局返工的件。必须冻结尺寸。
const CRITICAL_ROLES = {
  connector: '连接器（USB-C / 排针 / 端子 / 卡座）',
  switch: '按键 / 开关',
  socket: '卡座 / 插座（SD / SIM / 电池座）',
  regulator: 'LDO / DC-DC',
  module: '模块（WiFi / 蓝牙 / 电源模块）',
  inductor: '电感（高度受限时）',
  crystal: '晶振（封装高度）',
  display: '显示屏 / 指示窗',
};
const PASSIVE_ROLES = {
  resistor: '电阻', capacitor: '电容', diode: '二极管', led: 'LED',
  fuse: '保险丝', bead: '磁珠', transistor: '三极管 / MOSFET', other: '其他',
};

// 关键件必填字段
const CRITICAL_REQUIRED = ['lcsc', 'mpn', 'package', 'mount', 'body_mm', 'height_mm', 'source', 'snapshot'];
// 插拔件额外必填
const PLUGGABLE_REQUIRED = ['overhang_mm', 'plug_direction'];

// ---------------------------------------------------------------- 工具
function readJson(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  return JSON.parse(s);
}
function writeJson(p, o) {
  fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n', 'utf8');
}
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : null;
}
function has(name) { return process.argv.includes(`--${name}`); }
function empty(v) {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
}
function nowCN() {
  // 北京时间快照（价格库存是易变数据，必须带时间戳）
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' +08:00';
}
function parseVal(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try { return JSON.parse(raw); } catch (e) { return raw; }
  }
  return raw;
}

// ---------------------------------------------------------------- init
function init(req) {
  return {
    schema: 'pcb-requirements/selection.lock/v1',
    created: nowCN(),
    frozen: false,
    board_thickness_mm: (req && req.mechanical && req.mechanical.board_thickness_mm) || 1.6,
    reflow_sides: (req && req.assembly && req.assembly.reflow_sides) || null,
    max_size_mm: (req && req.mechanical && req.mechanical.max_size_mm) || null,
    max_height_mm: (req && req.mechanical && req.mechanical.max_height_mm) || null,
    items: [],
    openQuestions: [],
    notes: [],
  };
}

// ---------------------------------------------------------------- add
function add(lock, opts) {
  const ref = opts.ref;
  if (!ref) throw new Error('--ref 必填（位号，如 J1 / SW1 / U2）');
  if (!opts.lcsc) throw new Error('--lcsc 必填（立创 C 号，如 C2906290）');
  const role = opts.role || 'other';
  if (!CRITICAL_ROLES[role] && !PASSIVE_ROLES[role]) {
    throw new Error(`未知 role "${role}"。关键件: ${Object.keys(CRITICAL_ROLES).join('/')}；被动件: ${Object.keys(PASSIVE_ROLES).join('/')}`);
  }
  const item = {
    ref,
    lcsc: opts.lcsc,
    role,
    critical: !!CRITICAL_ROLES[role],
    mpn: null,
    brand: null,
    package: null,
    mount: null,          // 贴板 / 沉板 / 立贴 / 卧贴 / 插装
    body_mm: null,        // {l, w} 本体 XY（不含焊盘）
    height_mm: null,      // 本体高度 Z
    pluggable: false,
    overhang_mm: null,    // 插拔后外伸长度
    plug_direction: null, // 插拔方向
    side: 'front',        // front / back —— 单面回流时 back 违规
    price: null,          // {lowest, moq, tiers:[...], stock, smtLabel}
    source: null,         // lcsc-mcp / datasheet / 3d-step / 实测
    source_url: null,
    snapshot: nowCN(),
    notes: null,
  };
  for (const [k, v] of Object.entries(opts.set || {})) {
    item[k] = parseVal(v);
  }
  const idx = lock.items.findIndex((i) => i.ref === ref);
  if (idx > -1) {
    // 合并语义：只覆盖本次显式给出的字段。模板里的 null 不能把之前 --set 的值抹掉。
    const prev = lock.items[idx];
    const merged = { ...prev };
    for (const [k, v] of Object.entries(item)) {
      // 模板默认值（null/false/空）不覆盖已有非空值；显式 --set 的值总是覆盖
      const isTemplateDefault = v === null || v === false;
      const hasPrev = !empty(prev[k]);
      if (isTemplateDefault && hasPrev) continue;
      merged[k] = v;
    }
    // 本次 --set 的字段必须无条件生效（即使值是 false/0）
    for (const k of Object.keys(opts.set || {})) {
      merged[k] = item[k];
    }
    lock.items[idx] = merged;
  } else {
    lock.items.push(item);
  }
  lock.frozen = false;
  return lock.items.findIndex((i) => i.ref === ref) > -1 ? lock.items[lock.items.findIndex((i) => i.ref === ref)] : item;
}

// ---------------------------------------------------------------- check
function checkItem(it, lock) {
  const errs = [];
  const warns = [];
  const tag = `${it.ref}(${it.lcsc || '?'})`;

  if (!CRITICAL_ROLES[it.role] && !PASSIVE_ROLES[it.role]) {
    errs.push(`${tag}: role "${it.role}" 不在已知角色表里`);
  }

  if (it.critical) {
    for (const k of CRITICAL_REQUIRED) {
      if (empty(it[k])) errs.push(`${tag}: 关键件缺 ${k}`);
    }
    if (it.body_mm && (empty(it.body_mm.l) || empty(it.body_mm.w))) {
      errs.push(`${tag}: body_mm 必须同时给 l 和 w（本体 XY，不含焊盘）`);
    }
    if (!empty(it.height_mm)) {
      // 高度有了才做限高比对
    } else if (!errs.some((e) => e.startsWith(`${tag}: 关键件缺 height_mm`))) {
      errs.push(`${tag}: 缺 height_mm。API 拿不到 3D 几何，必须从供应商图纸或 STEP 补`);
    }
  } else {
    if (empty(it.lcsc)) errs.push(`${tag}: 缺 lcsc`);
    if (empty(it.package)) warns.push(`${tag}: 被动件建议给 package`);
  }

  if (it.pluggable) {
    for (const k of PLUGGABLE_REQUIRED) {
      if (empty(it[k])) errs.push(`${tag}: 插拔件缺 ${k}`);
    }
  }

  // 单面回流 → 背面禁件（硬约束）
  const sides = String(lock.reflow_sides || '');
  if (/单面|single/i.test(sides) && it.side === 'back') {
    errs.push(`${tag}: 单面回流但标了 side=back —— 背面禁止放件`);
  }

  // 板厚 vs 沉板连接器
  if (/沉板|recessed/i.test(String(it.mount || ''))) {
    const th = Number(lock.board_thickness_mm || 1.6);
    if (Math.abs(th - 1.6) < 0.01 && /CB0\.8|0\.8mm?板/i.test(String(it.mpn || ''))) {
      errs.push(`${tag}: 板厚 ${th}mm 但型号是 CB0.8（配 0.8mm 板）—— 1.6mm 板插不进 0.8mm 卡槽`);
    }
    if (Math.abs(th - 0.8) < 0.01 && /CB1\.6/i.test(String(it.mpn || ''))) {
      errs.push(`${tag}: 板厚 ${th}mm 但型号是 CB1.6（配 1.6mm 板）—— 卡槽比板厚，插不紧`);
    }
  }

  // 限高
  if (it.height_mm && lock.max_height_mm) {
    const lim = it.side === 'back' ? lock.max_height_mm.back : lock.max_height_mm.front;
    if (lim && Number(it.height_mm) > Number(lim)) {
      errs.push(`${tag}: 高度 ${it.height_mm}mm 超过${it.side === 'back' ? '背' : '正'}面限高 ${lim}mm`);
    }
  }

  // 板框上限：单个器件不得超过整板（粗检，防选个比板子还大的件）
  if (it.body_mm && lock.max_size_mm && lock.max_size_mm.w && lock.max_size_mm.h) {
    const bw = Number(lock.max_size_mm.w);
    const bh = Number(lock.max_size_mm.h);
    const l = Number(it.body_mm.l);
    const w = Number(it.body_mm.w);
    if (l > bw || w > bh) {
      errs.push(`${tag}: 本体 ${l}×${w}mm 超过板框上限 ${bw}×${bh}mm`);
    }
  }

  // 数据来源纪律
  if (it.source === 'lcsc-mcp' && it.critical && empty(it.source_url)) {
    warns.push(`${tag}: 关键件只给了 lcsc-mcp 来源。价格/参数可信，但机械尺寸必须另附图纸或 STEP`);
  }
  if (it.price && empty(it.price.snapshot)) {
    warns.push(`${tag}: price 缺 snapshot 时间戳。价格库存是易变数据，必须标快照时间`);
  }
  if (!it.critical && empty(it.snapshot)) {
    warns.push(`${tag}: 缺 snapshot`);
  }

  return { errs, warns };
}

function check(lock) {
  const errs = [];
  const warns = [];
  const seen = new Set();

  for (const it of lock.items) {
    if (seen.has(it.ref)) errs.push(`位号重复: ${it.ref}`);
    seen.add(it.ref);
    const r = checkItem(it, lock);
    errs.push(...r.errs);
    warns.push(...r.warns);
  }

  if (!lock.items.length) errs.push('没有任何器件。先 add。');

  // 交接完整性
  if (empty(lock.reflow_sides)) {
    warns.push('lock.reflow_sides 为空 —— 应从 req.json 的 assembly.reflow_sides 带过来，单面回流是硬约束');
  }
  if (empty(lock.board_thickness_mm)) {
    warns.push('lock.board_thickness_mm 为空 —— 沉板连接器选型依赖板厚');
  }

  const criticals = lock.items.filter((i) => i.critical);
  const pluggables = lock.items.filter((i) => i.pluggable);

  return {
    ok: !errs.length,
    errs,
    warns,
    stats: {
      total: lock.items.length,
      critical: criticals.length,
      pluggable: pluggables.length,
      passive: lock.items.length - criticals.length,
    },
  };
}

function render(res, lock) {
  const L = [];
  L.push('选型冻结检查');
  L.push('='.repeat(60));
  L.push(`器件 ${res.stats.total} 个（关键件 ${res.stats.critical} / 插拔件 ${res.stats.pluggable} / 被动件 ${res.stats.passive}）`);
  L.push(`板厚 ${lock.board_thickness_mm}mm | 回流 ${lock.reflow_sides || '未指定'} | 板框上限 ${lock.max_size_mm ? `${lock.max_size_mm.w}×${lock.max_size_mm.h}` : '未指定'}mm`);
  L.push('');
  if (res.errs.length) {
    L.push(`■ 阻断项 ${res.errs.length} 条（必须修完才能 freeze）：`);
    res.errs.forEach((e) => L.push(`  ✗ ${e}`));
    L.push('');
  }
  if (res.warns.length) {
    L.push(`■ 警告 ${res.warns.length} 条（可带病 freeze，但要写进评审报告）：`);
    res.warns.forEach((w) => L.push(`  ! ${w}`));
    L.push('');
  }
  if (res.ok) {
    L.push(lock.frozen
      ? '→ 已冻结。可以交给布局层。'
      : '→ 检查通过。跑 freeze 冻结，然后交给布局层。');
  } else {
    L.push('→ 阻断项未清零。不许 freeze，不许进布局。');
    L.push('  尺寸缺失就去拿供应商图纸或 3D STEP —— API 给不了 3D 几何。');
  }
  return L.join('\n');
}

// ---------------------------------------------------------------- main
function main() {
  const cmd = process.argv[2];
  try {
    if (cmd === 'init') {
      const out = arg('out') || 'selection.lock.json';
      const req = arg('req') ? readJson(arg('req')) : null;
      writeJson(out, init(req));
      console.log(`选型锁 → ${out}`);
      console.log(`加器件：node ${path.basename(__filename)} add --lock ${out} --lcsc Cxxxxxx --role connector --ref J1 --set mpn=... --set body_mm='{"l":11.58,"w":8.3}'`);
      return 0;
    }
    if (cmd === 'add') {
      const p = arg('lock');
      if (!p) { console.error('用法: node select.js add --lock selection.lock.json --lcsc Cxxx --role connector --ref J1 [--set k=v ...]'); return 2; }
      const lock = readJson(p);
      const set = {};
      process.argv.forEach((a, i) => {
        if (a === '--set' && process.argv[i + 1]) {
          const kv = process.argv[i + 1];
          const eq = kv.indexOf('=');
          if (eq > 0) set[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      });
      const item = add(lock, { lcsc: arg('lcsc'), role: arg('role'), ref: arg('ref'), set });
      writeJson(p, lock);
      console.log(`已加/更新 ${item.ref} = ${item.lcsc} [${item.role}${item.critical ? ' 关键件' : ''}]`);
      if (item.critical) {
        const miss = CRITICAL_REQUIRED.filter((k) => empty(item[k]));
        if (miss.length) console.log(`  还缺: ${miss.join(', ')}`);
      }
      return 0;
    }
    if (cmd === 'check') {
      const p = arg('lock');
      if (!p) { console.error('用法: node select.js check --lock selection.lock.json [--json]'); return 2; }
      const lock = readJson(p);
      const res = check(lock);
      if (has('json')) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      else console.log(render(res, lock));
      return res.ok ? 0 : 1;
    }
    if (cmd === 'freeze') {
      const p = arg('lock');
      if (!p) { console.error('用法: node select.js freeze --lock selection.lock.json'); return 2; }
      const lock = readJson(p);
      const res = check(lock);
      if (!res.ok) {
        console.error('阻断项未清零，拒绝冻结：');
        res.errs.forEach((e) => console.error(`  ✗ ${e}`));
        return 1;
      }
      lock.frozen = true;
      lock.frozenAt = nowCN();
      lock.frozenWarnings = res.warns;
      writeJson(p, lock);
      console.log(`已冻结 @ ${lock.frozenAt}`);
      if (res.warns.length) {
        console.log(`带 ${res.warns.length} 条警告进入布局层（会写进评审报告）：`);
        res.warns.forEach((w) => console.log(`  ! ${w}`));
      }
      return 0;
    }
    console.error('用法:\n  node select.js init   --req req.json --out selection.lock.json\n  node select.js add    --lock ... --lcsc Cxxx --role connector --ref J1 [--set k=v]\n  node select.js check  --lock ... [--json]\n  node select.js freeze --lock ...');
    return 2;
  } catch (e) {
    console.error(`错误: ${e.message}`);
    return 2;
  }
}

if (require.main === module) process.exit(main());

module.exports = { CRITICAL_ROLES, PASSIVE_ROLES, CRITICAL_REQUIRED, PLUGGABLE_REQUIRED, init, add, check, checkItem };
