'use strict';
/**
 * aesthetics.js — 原理图与 PCB 美观门禁（A001–A008）。
 *
 * 硬几何错误（重叠、裁切、压焊盘、越界）是 error；纯风格偏差是 warn。
 * 不用一个加权“美观分”掩盖硬错误，也不在证据缺失时猜测。
 */
const fs = require('fs');
const path = require('path');
const { resolveEvidence } = require('./electrical');

const RULES = {
  A001: { level: 'error', text: '原理图功能分区缺失或器件归属不明' },
  A002: { level: 'warn', text: '符号朝向与信号流不一致' },
  A003: { level: 'error', text: '原理图文本重叠或裁切' },
  A004: { level: 'warn', text: 'PCB 器件对齐/朝向偏差' },
  A005: { level: 'error', text: '实测板边间距不足' },
  A006: { level: 'error', text: '丝印归属错误、压焊盘、越界或重叠' },
  A007: { level: 'error', text: '丝印字高/线宽/方向不可读' },
  A008: { level: 'error', text: '接口引脚编号、极性或 1 脚标识不完整' },
};

function readJsonSafe(file) {
  if (!file || !fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function rectsOverlap(a, b, tol = 0) {
  return a.x1 < b.x2 - tol && b.x1 < a.x2 - tol && a.y1 < b.y2 - tol && b.y1 < a.y2 - tol;
}

/** 板框矩形必须是四个有限数且非退化；缺一个都不许拿来算板边间距。 */
function outlineRectOk(r) {
  return !!r && [r.x1, r.y1, r.x2, r.y2].every((n) => typeof n === 'number' && Number.isFinite(n)) && r.x2 > r.x1 && r.y2 > r.y1;
}

function bboxOf(points) {
  const xs = points.map((p) => p.x); const ys = points.map((p) => p.y);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

function check(opts) {
  const findings = [];
  const add = (code, msg, fix, extra = {}) => findings.push({ code, level: RULES[code].level, msg, fix, ...extra });
  const runDir = resolveEvidence(opts);
  const execDir = runDir ? path.join(runDir, 'exec') : null;
  const design = readJsonSafe(opts.design) || null;
  const constraints = readJsonSafe(opts.constraints) || null;
  const aesCfg = (constraints && constraints.aesthetics) || {};
  const exceptions = new Set((aesCfg.orientationExceptions || []).map(String));

  const schZones = design && design.schematic ? design.schematic.zones : null;
  const schParts = design && design.schematic ? design.schematic.parts : null;
  const texts = execDir ? readJsonSafe(path.join(execDir, 'sch-texts.json')) : null;
  const copper = execDir ? readJsonSafe(path.join(execDir, 'copper.json')) : null;
  const dump = execDir ? readJsonSafe(path.join(execDir, 'pcb-dump.json')) : null;
  const silk = execDir ? readJsonSafe(path.join(execDir, 'silkscreen.json')) : null;
  // 板框证据优先级：exec/board-outline.json → exec/pcb-dump.json#outline → exec/copper.json#boardOutline。
  // board-outline.json 一旦存在就必须自证可用（available/units/source/outline 齐全），
  // 损坏或字段缺失直接判 A005，不许悄悄退到旧来源，更不许用 design.json 的宽高猜原点。
  const outlineFile = execDir ? path.join(execDir, 'board-outline.json') : null;
  const outlineFileExists = !!(outlineFile && fs.existsSync(outlineFile));
  const outlineEvidence = outlineFileExists ? readJsonSafe(outlineFile) : null;
  let outline = null;
  let outlineSource = null;
  let outlineProblem = null;
  if (outlineFileExists) {
    if (!outlineEvidence || typeof outlineEvidence !== 'object') outlineProblem = 'exec/board-outline.json 损坏或不是对象';
    else if (outlineEvidence.available !== true) outlineProblem = `板框不可用：${outlineEvidence.reason || outlineEvidence.notAvailable || '未说明原因'}`;
    else if (outlineEvidence.units !== 'mil') outlineProblem = `board-outline.json 的 units=${JSON.stringify(outlineEvidence.units)}，必须是 "mil"`;
    else if (typeof outlineEvidence.source !== 'string' || !outlineEvidence.source) outlineProblem = 'board-outline.json 缺 source（必须标明客户端 API 或 eprj3-geometry）';
    else if (!outlineRectOk(outlineEvidence.outline)) outlineProblem = 'board-outline.json 的 outline 缺失或非法（需要 x1/y1/x2/y2 四个有限数）';
    else { outline = outlineEvidence.outline; outlineSource = 'exec/board-outline.json'; }
  } else if (dump && outlineRectOk(dump.outline)) {
    outline = dump.outline; outlineSource = 'exec/pcb-dump.json#outline';
  } else if (copper && outlineRectOk(copper.boardOutline)) {
    outline = copper.boardOutline; outlineSource = 'exec/copper.json#boardOutline';
  }

  // A001
  if (!schZones) add('A001', '缺原理图功能分区证据（design.schematic.zones）', '在 design.json 中按电源/MCU/接口/传感器等结构化分区');
  else {
    const seen = new Map();
    for (const z of schZones) {
      if (!z.name) add('A001', '存在未命名功能分区', '为每个分区命名');
      for (const ref of z.refs || []) {
        if (seen.has(ref)) add('A001', `${ref} 同时归属分区 ${seen.get(ref)} 与 ${z.name}`, '一个器件只能有一个主功能分区');
        seen.set(ref, z.name);
      }
    }
    const parts = (schParts || (design && design.parts) || []).map((p) => p.id || p.ref).filter(Boolean);
    const unassigned = parts.filter((p) => !seen.has(p));
    if (unassigned.length) add('A001', `${unassigned.length} 个器件未归属功能分区：${unassigned.slice(0, 8).join(',')}`, '补齐分区归属');
  }

  // A002
  if (!schParts) add('A002', '缺原理图符号朝向证据（design.schematic.parts）', '导出符号朝向与信号流');
  else {
    for (const p of schParts) {
      const ref = p.id || p.ref;
      if (!p.orientation || !p.signalDirection) { add('A002', `${ref} 缺朝向或信号流方向`, '补齐朝向证据；不得凭截图猜测'); continue; }
      const okPairs = { left: ['right'], right: ['left'], top: ['bottom'], bottom: ['top'] };
      const expected = okPairs[p.signalDirection] || [];
      if (expected.length && !expected.includes(p.orientation) && !exceptions.has(ref)) {
        add('A002', `${ref} 信号流向 ${p.signalDirection}，但符号朝向 ${p.orientation}`, '旋转符号，或在 constraints.aesthetics.orientationExceptions 显式登记例外');
      }
    }
  }

  // A003
  if (!texts) add('A003', '缺原理图文本包围盒证据（exec/sch-texts.json）', '客户端无法提供 bbox 时严格模式判未知，不猜');
  else {
    const boxes = texts.items || texts;
    if (!Array.isArray(boxes)) add('A003', 'sch-texts.json 格式非法', '导出文本 bbox 数组');
    else {
      const page = texts.page;
      for (const t of boxes) {
        if (!t.bbox) { add('A003', `文本 ${t.text || t.id || ''} 缺 bbox`, '导出完整包围盒'); continue; }
        if (page && (t.bbox.x1 < page.x1 || t.bbox.y1 < page.y1 || t.bbox.x2 > page.x2 || t.bbox.y2 > page.y2)) {
          add('A003', `文本「${t.text || t.id}」超出图页边界`, '移动文本或缩小字号');
        }
      }
      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          if (boxes[i].bbox && boxes[j].bbox && rectsOverlap(boxes[i].bbox, boxes[j].bbox)) {
            add('A003', `文本「${boxes[i].text || i}」与「${boxes[j].text || j}」包围盒重叠`, '移动文本，避免遮挡');
          }
        }
      }
    }
  }

  // A004
  const comps = (copper && copper.components) || (dump && dump.components) || [];
  if (!comps.length) add('A004', '缺 PCB 器件坐标证据', '运行 pcb.dump 导出真实器件');
  else {
    const grid = Number(aesCfg.gridMil || 25);
    for (const c of comps) {
      const dx = Math.abs(((c.x % grid) + grid) % grid);
      const dy = Math.abs(((c.y % grid) + grid) % grid);
      const dev = Math.min(dx, grid - dx) + Math.min(dy, grid - dy);
      if (dev > 0.5) add('A004', `${c.designator || c.id} 偏离 ${grid}mil 网格 ${dev.toFixed(1)}mil`, '对齐到布局网格', { ref: c.designator });
      if (c.rotation !== undefined && ![0, 90, 180, 270, -90, -180, -270].includes(Number(c.rotation))) {
        add('A004', `${c.designator || c.id} 旋转角 ${c.rotation} 非标准正交角`, '改为 0/90/180/270，或登记特殊装配理由', { ref: c.designator });
      }
    }
  }

  // A005
  const edgeMin = Number(aesCfg.edgeClearanceMil || 20);
  if (!outline) add('A005', outlineProblem || '缺实测板框几何，无法计算板边间距', '运行 pcb.exportEvidence --groups boardOutline 导出真实板框；不得用 design.json 尺寸替代真实几何原点', { outlineSource });
  else {
    const objs = [];
    for (const l of (copper && copper.lines) || []) objs.push({ kind: 'line', net: l.net, pts: [{ x: l.startX, y: l.startY }, { x: l.endX, y: l.endY }] });
    for (const v of (copper && copper.vias) || []) objs.push({ kind: 'via', net: v.net, pts: [{ x: v.x, y: v.y }] });
    for (const p of (copper && copper.pads) || []) objs.push({ kind: 'pad', net: p.net, pts: [{ x: p.x, y: p.y }] });
    for (const o of objs) {
      for (const pt of o.pts) {
        const clr = Math.min(pt.x - outline.x1, outline.x2 - pt.x, pt.y - outline.y1, outline.y2 - pt.y);
        if (clr < edgeMin) add('A005', `${o.kind}${o.net ? `(${o.net})` : ''} 在 (${pt.x},${pt.y}) 距板边 ${clr}mil，小于 ${edgeMin}mil`, '内移铜对象或扩大板框', { outlineSource });
      }
    }
  }

  // A006/A007/A008
  const parts = (design && (design.parts || (design.schematic && design.schematic.parts))) || [];
  const refs = new Set(parts.map((p) => String(p.id || p.ref)).filter(Boolean));
  if (!silk) {
    add('A006', '缺丝印证据（exec/silkscreen.json）', '导出丝印文本与几何后再判归属/压焊盘');
    add('A007', '缺丝印证据，无法判断可读性', '导出字高、线宽与方向');
    add('A008', '缺丝印证据，无法判断接口标识', '导出连接器位号、极性与 1 脚标识');
  } else {
    const items = silk.items || silk;
    const pads = (copper && copper.pads) || [];
    const minH = Number(aesCfg.silkMinHeightMil || 32);
    const minW = Number(aesCfg.silkMinLineWidthMil || 5);
    for (let i = 0; i < items.length; i += 1) {
      const t = items[i];
      if (!t.bbox) { add('A006', `丝印 ${t.text || i} 缺 bbox`, '导出完整包围盒'); continue; }
      if (t.ref && refs.size && !refs.has(String(t.ref))) add('A006', `丝印引用不存在的位号 ${t.ref}`, '修正丝印归属');
      if (outline && (t.bbox.x1 < outline.x1 || t.bbox.y1 < outline.y1 || t.bbox.x2 > outline.x2 || t.bbox.y2 > outline.y2)) add('A006', `丝印「${t.text || t.ref}」越出板框`, '内移丝印');
      for (const p of pads) {
        const pr = { x1: p.x - (p.width || 20) / 2, y1: p.y - (p.height || 20) / 2, x2: p.x + (p.width || 20) / 2, y2: p.y + (p.height || 20) / 2 };
        if (rectsOverlap(t.bbox, pr)) { add('A006', `丝印「${t.text || t.ref}」压到焊盘 ${p.id || `${p.ref || ''}.${p.number || ''}`}`, '移动丝印，禁止压焊盘'); break; }
      }
      for (let j = i + 1; j < items.length; j += 1) {
        if (items[j].bbox && rectsOverlap(t.bbox, items[j].bbox)) add('A006', `丝印「${t.text || i}」与「${items[j].text || j}」重叠`, '调整丝印位置');
      }
      if (typeof t.heightMil !== 'number' || typeof t.lineWidthMil !== 'number') add('A007', `丝印「${t.text || t.ref}」缺字高/线宽`, '导出可读性参数');
      else {
        if (t.heightMil < minH) add('A007', `丝印「${t.text || t.ref}」字高 ${t.heightMil}mil 小于 ${minH}mil`, '加大字高');
        if (t.lineWidthMil < minW) add('A007', `丝印「${t.text || t.ref}」线宽 ${t.lineWidthMil}mil 小于 ${minW}mil`, '加大线宽');
        if (t.mirrored && t.layer !== 'bottom') add('A007', `丝印「${t.text || t.ref}」镜像与层不匹配`, '修正正面/背面镜像');
      }
    }

    const connectors = parts.filter((p) => /connector|接口|usb|type-c/i.test(`${p.role || ''} ${p.value || ''} ${p.ic || ''}`));
    for (const c of connectors) {
      const ref = String(c.id || c.ref);
      const related = items.filter((t) => String(t.ref || '') === ref || String(t.text || '').includes(ref));
      const hasPin1 = related.some((t) => /pin\s*1|1脚|首脚/i.test(String(t.text || '')) || t.pin1 === true);
      const hasPolarity = related.some((t) => /\+|-|vbus|gnd|pol/i.test(String(t.text || '')) || t.polarity === true);
      if (!related.length) add('A008', `接口 ${ref} 没有任何丝印标识`, '补位号、引脚编号、极性或 1 脚标识');
      else {
        if (!hasPin1) add('A008', `接口 ${ref} 缺 1 脚标识`, '补 1 脚标记');
        if (!hasPolarity) add('A008', `接口 ${ref} 缺极性/引脚编号标识`, '补极性、引脚编号或接口名称');
      }
    }
  }

  const errors = findings.filter((f) => f.level === 'error');
  return { ok: !errors.length, findings, errors, warns: findings.filter((f) => f.level === 'warn'), evidenceDir: runDir };
}

function arg(name) { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : null; }
function has(name) { return process.argv.includes(`--${name}`); }

function main() {
  const cmd = process.argv[2];
  if (cmd === 'rules') { for (const [c, r] of Object.entries(RULES)) console.log(`${c}  ${r.level.padEnd(6)} ${r.text}`); return 0; }
  if (cmd === 'check') {
    const res = check({ project: arg('project'), evidence: arg('evidence'), design: arg('design'), constraints: arg('constraints') });
    if (has('json')) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(`美观门禁：${res.errors.length} 阻断 / ${res.warns.length} 警告`);
      for (const f of res.findings) console.log(`${f.level === 'error' ? '✗' : '!'} ${f.code} ${f.msg}`);
    }
    return res.ok ? 0 : 1;
  }
  console.error('用法：node aesthetics.js check --project <工程> [--evidence <runDir>] [--design design.json] [--constraints constraints.json] [--json]');
  return 2;
}

module.exports = { RULES, check, bboxOf };
if (require.main === module) process.exit(main());
