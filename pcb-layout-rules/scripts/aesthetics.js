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
  A005: { level: 'error', text: '实测板边间距不足（按铜件真实外形边界判，非中心点）' },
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

function finNum(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

/** 证据坐标统一保留 3 位小数：客户端 bbox 常带 1294.996078491211 这种长尾，会淹没 finding。 */
function fmt3(n) {
  return Number.isFinite(n) ? Number(n.toFixed(3)) : n;
}

/**
 * 焊盘真实外形矩形（mil，Cartesian）。三级来源，全部拿不到就返回 null（调用方阻断）：
 *   1. `bbox`：findPrimitives({types:['ComponentPad']}) 摘要，客户端权威
 *   2. `shapeWidth`/`shapeHeight` + `x`/`y`/`rotation`：自行算旋转后的 AABB
 *      （0/90/180/270 时是精确值；任意角度是外接上界，偏保守）
 *   3. 旧字段 `width`/`height` + `x`/`y`：必须是真实数值，**不再用 `|| 20` 假默认**
 */
function padOutlineRect(p) {
  if (!p || typeof p !== 'object') return null;
  const b = p.bbox;
  if (b && typeof b === 'object' && [b.left, b.right, b.top, b.bottom].every(finNum) && b.right > b.left && b.top > b.bottom) {
    return { x1: b.left, y1: b.bottom, x2: b.right, y2: b.top, source: b.source || 'copper.pads[].bbox' };
  }
  if (finNum(p.x) && finNum(p.y)) {
    const w = finNum(p.shapeWidth) ? p.shapeWidth : (finNum(p.width) ? p.width : null);
    const h = finNum(p.shapeHeight) ? p.shapeHeight : (finNum(p.height) ? p.height : null);
    if (w !== null && h !== null && w > 0 && h > 0) {
      const rot = finNum(p.rotation) ? p.rotation : 0;
      const rad = (rot * Math.PI) / 180;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const halfW = (w * cos + h * sin) / 2;
      const halfH = (w * sin + h * cos) / 2;
      return {
        x1: p.x - halfW, y1: p.y - halfH, x2: p.x + halfW, y2: p.y + halfH,
        source: finNum(p.shapeWidth) ? 'shapeWidth/shapeHeight+rotation' : 'legacy width/height',
      };
    }
  }
  return null;
}

/**
 * 丝印项的 bbox。新 schema 的 bbox 来自 findPrimitives 摘要或 getPrimitivesBBox；
 * 退化 bbox（0,0,0,0，不可见属性的典型值）不算可用 —— 否则会在原点制造假重叠。
 */
function silkItemBBox(t) {
  if (!t || typeof t !== 'object') return null;
  const b = t.bbox;
  if (!b || typeof b !== 'object') return null;
  if (![b.x1, b.y1, b.x2, b.y2].every(finNum)) return null;
  if (b.x2 <= b.x1 || b.y2 <= b.y1) return null;
  return b;
}

/**
 * 两两求重叠对（A003 用）。做法与 electrical.js 的 E005 一致：按最大 bbox 边长建均匀网格，
 * 只在同格内两两比较，避免 O(n²)；返回的下标对已去重并排序，保证结果可复现。
 * rects 元素必须是 {x1,y1,x2,y2}（已确认可用）。
 */
function overlapPairs(rects) {
  const pairs = [];
  if (!Array.isArray(rects) || rects.length < 2) return pairs;
  let cell = 0;
  for (const r of rects) cell = Math.max(cell, r.x2 - r.x1, r.y2 - r.y1);
  if (!(cell > 0)) cell = 1;
  const grid = new Map();
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    const cx1 = Math.floor(r.x1 / cell); const cx2 = Math.floor(r.x2 / cell);
    const cy1 = Math.floor(r.y1 / cell); const cy2 = Math.floor(r.y2 / cell);
    for (let cx = cx1; cx <= cx2; cx += 1) {
      for (let cy = cy1; cy <= cy2; cy += 1) {
        const k = `${cx}:${cy}`;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(i);
      }
    }
  }
  const seen = new Set();
  for (const bucket of grid.values()) {
    for (let a = 0; a < bucket.length; a += 1) {
      for (let b = a + 1; b < bucket.length; b += 1) {
        const i = Math.min(bucket[a], bucket[b]); const j = Math.max(bucket[a], bucket[b]);
        if (i === j) continue;
        const key = `${i}:${j}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (rectsOverlap(rects[i], rects[j])) pairs.push([i, j]);
      }
    }
  }
  return pairs.sort((p, q) => (p[0] - q[0]) || (p[1] - q[1]));
}

function bboxOf(points) {
  const xs = points.map((p) => p.x); const ys = points.map((p) => p.y);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

function check(opts) {
  const findings = [];
  // notes 只记录"没判/不适用"的事实，不参与 ok 判定（与 electrical.js 的 notes 一致）
  const notes = [];
  const add = (code, msg, fix, extra = {}) => findings.push({ code, level: RULES[code].level, msg, fix, ...extra });
  const runDir = resolveEvidence(opts);
  const execDir = runDir ? path.join(runDir, 'exec') : null;
  const design = readJsonSafe(opts.design) || null;
  const constraints = readJsonSafe(opts.constraints) || null;
  const aesCfg = (constraints && constraints.aesthetics) || {};
  const exceptions = new Set((aesCfg.orientationExceptions || []).map(String));

  const schZones = design && design.schematic ? design.schematic.zones : null;
  const schParts = design && design.schematic ? design.schematic.parts : null;
  // 原理图文本证据（A003）：新 schema `pcb-exec/sch-texts/1` 一旦存在就必须自证可用
  //（available/units/items/schema），损坏、available=false、单位不对、items 不是数组、
  // 未知 schema 一律 A003 阻断，**不退回旧结构、不按字数×字号估算文本宽高**。
  // 没有 schema 字段的旧 sch-texts.json 仍按旧结构消费（向后兼容，行为不变）。
  const textsFile = execDir ? path.join(execDir, 'sch-texts.json') : null;
  const textsExists = !!(textsFile && fs.existsSync(textsFile));
  const textsRaw = textsExists ? readJsonSafe(textsFile) : null;
  let texts = null;        // 新 schema，已自证可用
  let textsLegacy = null;  // 旧结构（无 schema 字段）
  let textsProblem = null;
  if (textsExists) {
    if (!textsRaw || typeof textsRaw !== 'object') textsProblem = 'exec/sch-texts.json 损坏或不是对象';
    else if (textsRaw.schema === 'pcb-exec/sch-texts/1') {
      if (textsRaw.available !== true) textsProblem = textsRaw.reason || textsRaw.notAvailable || '未说明原因';
      else if (textsRaw.units !== '0.01inch') textsProblem = `sch-texts.json 的 units=${JSON.stringify(textsRaw.units)}，必须是 "0.01inch"（原理图坐标系 1 单位 = 10mil，不与 PCB 的 mil 混用）`;
      else if (!Array.isArray(textsRaw.items)) textsProblem = 'sch-texts.json 的 items 不是数组';
      else texts = textsRaw;
    } else if (typeof textsRaw.schema === 'string') textsProblem = `不认识的 sch-texts schema ${JSON.stringify(textsRaw.schema)}，只支持 pcb-exec/sch-texts/1`;
    else textsLegacy = textsRaw;
  }
  const copper = execDir ? readJsonSafe(path.join(execDir, 'copper.json')) : null;
  const dump = execDir ? readJsonSafe(path.join(execDir, 'pcb-dump.json')) : null;
  // 丝印证据：优先新 schema `pcb-exec/silkscreen/1`（真实 Attribute/String 图元 + bbox +
  // 字高/线宽/镜像/归属）。文件存在就必须自证可用：损坏、available=false、units 不是 mil、
  // items 不是数组、未知 schema 一律按"缺证据"阻断 A006/A007/A008，不退回旧结构、不猜。
  // 没有 schema 字段的旧 silkscreen.json 仍按旧结构消费（向后兼容，行为不变）。
  const silkFile = execDir ? path.join(execDir, 'silkscreen.json') : null;
  const silkExists = !!(silkFile && fs.existsSync(silkFile));
  const silkRaw = silkExists ? readJsonSafe(silkFile) : null;
  let silk = null;
  let silkProblem = null;
  let silkSchema = null;
  if (silkExists) {
    if (!silkRaw || typeof silkRaw !== 'object') silkProblem = 'exec/silkscreen.json 损坏或不是对象';
    else if (silkRaw.schema === 'pcb-exec/silkscreen/1') {
      silkSchema = silkRaw.schema;
      if (silkRaw.available !== true) silkProblem = `丝印证据不可用：${silkRaw.reason || silkRaw.notAvailable || '未说明原因'}`;
      else if (silkRaw.units !== 'mil') silkProblem = `silkscreen.json 的 units=${JSON.stringify(silkRaw.units)}，必须是 "mil"`;
      else if (!Array.isArray(silkRaw.items)) silkProblem = 'silkscreen.json 的 items 不是数组';
      else silk = silkRaw;
    } else if (typeof silkRaw.schema === 'string') {
      silkProblem = `不认识的 silkscreen schema ${JSON.stringify(silkRaw.schema)}，只支持 pcb-exec/silkscreen/1`;
    } else {
      silk = silkRaw; // 旧结构（无 schema）：保持既有消费方式
    }
  }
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
  if (!textsExists) {
    add('A003', '缺原理图文本包围盒证据（exec/sch-texts.json）', '运行 sch.exportEvidence --groups schTexts 导出真实文本 bbox；客户端无法提供 bbox 时严格模式判未知，不猜');
  } else if (textsProblem) {
    add('A003', `原理图文本证据不可用：${textsProblem}`, '重新导出 exec/sch-texts.json；不得退回旧结构消费，也不得按字数×字号估算文本宽高', { schema: (textsRaw && textsRaw.schema) || null });
  } else if (texts) {
    // 新 schema：真实 bbox（SCH_Primitive.getPrimitivesBBox）+ 真实图页边界（componentType='sheet' 图框 bbox）
    const items = texts.items;
    const page = texts.page && outlineRectOk(texts.page.rect) ? texts.page.rect : null;
    const pageReason = (texts.page && texts.page.reason) || '页面边界未获取';
    const summary = texts.summary || {};
    const label = (t, i) => t.text || t.id || `#${i}`;

    // 1) 覆盖完整性：SCH_PrimitiveText.getAll 是 canvas API，一次只读**被激活的那一页**。
    //    工程有更多页时，只判这一页就等于给其余页发假绿。
    const pageCount = finNum(summary.pageCount) ? summary.pageCount : null;
    const covered = finNum(summary.coveredPageCount) ? summary.coveredPageCount : 1;
    if (pageCount !== null && pageCount > covered) {
      add('A003', `原理图文本证据只覆盖 ${covered}/${pageCount} 页，其余图页的重叠与裁切无法判定`, '对每一页分别运行 sch.exportEvidence --groups schTexts（args.pageUuid 指定页）后再判', { pageCount, coveredPageCount: covered });
    }

    // 2) 页面边界拿不到 → 裁切子项记「无法判定」并阻断，不静默跳过
    if (!page) {
      add('A003', `图页边界未获取，无法判定文本是否被裁切：${pageReason}`, "重新导出 schTexts 证据（页面边界来自 componentType='sheet' 的图框图元真实 bbox）；不得用固定图纸尺寸猜原点", { pageReason });
    }

    // 3) 逐项：bbox 缺失/getError → 该项判「未获取」并阻断；bbox 可用且在页内 → 参与重叠判定
    const usable = [];
    items.forEach((t, i) => {
      const b = t && t.bbox;
      if (!outlineRectOk(b)) {
        add('A003', `文本「${label(t, i)}」包围盒未获取，无法判定重叠与裁切`, '重新导出 schTexts 证据；getPrimitivesBBox 返回 undefined/退化 bbox 都算未获取，不得按字数×字号估算', { id: (t && t.id) || null, getError: (t && t.getError) || null });
        return;
      }
      if (page && (b.x1 < page.x1 || b.y1 < page.y1 || b.x2 > page.x2 || b.y2 > page.y2)) {
        add('A003', `文本「${label(t, i)}」超出图页边界被裁切：bbox [${fmt3(b.x1)},${fmt3(b.y1)}-${fmt3(b.x2)},${fmt3(b.y2)}] vs 图页 [${fmt3(page.x1)},${fmt3(page.y1)}-${fmt3(page.x2)},${fmt3(page.y2)}]`, '把文本移进图页或缩小字号', {
          id: (t && t.id) || null, pageUuid: (t && t.pageUuid) || null,
          bbox: b, page, pageRectSource: (texts.page && texts.page.rectSource) || null,
          overflow: { left: page.x1 - b.x1, bottom: page.y1 - b.y1, right: b.x2 - page.x2, top: b.y2 - page.y2 },
        });
      }
      usable.push({ i, t, b });
    });

    // 4) 重叠：真实 bbox 两两判定，用空间网格避免 O(n²)（同 E005 做法）
    const rects = usable.map((u) => u.b);
    for (const [ai, bi] of overlapPairs(rects)) {
      const A = usable[ai]; const B = usable[bi];
      add('A003', `文本「${label(A.t, A.i)}」与「${label(B.t, B.i)}」包围盒重叠`, '移动文本，避免遮挡', {
        pair: [A.t.id || A.i, B.t.id || B.i],
        a: A.b, b: B.b,
        overlap: { x1: Math.max(A.b.x1, B.b.x1), y1: Math.max(A.b.y1, B.b.y1), x2: Math.min(A.b.x2, B.b.x2), y2: Math.min(A.b.y2, B.b.y2) },
      });
    }
  } else {
    // 旧结构（无 schema）：保持既有兼容消费，行为不变
    const boxes = textsLegacy.items || textsLegacy;
    if (!Array.isArray(boxes)) add('A003', 'sch-texts.json 格式非法', '导出文本 bbox 数组');
    else {
      const page = textsLegacy.page;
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

  // A005：板边间距按**真实外形边界**判，不再用中心点。
  // 中心点判据会漏掉"中心达标但外形越界/贴边"的大焊盘、粗铜线和大过孔 —— 这是 12-04 那类
  // "看着没问题、打样却报废"的典型。外形拿不到就判"无法判定"并阻断，绝不退回中心点。
  const edgeMin = Number(aesCfg.edgeClearanceMil || 20);
  if (!outline) add('A005', outlineProblem || '缺实测板框几何，无法计算板边间距', '运行 pcb.exportEvidence --groups boardOutline 导出真实板框；不得用 design.json 尺寸替代真实几何原点', { outlineSource });
  else {
    const fmt = (n) => (Number.isFinite(n) ? Number(n.toFixed(3)) : n);
    const label = (o, kind) => {
      const who = o.designator || o.ref || o.id || '';
      const num = o.number ? `.${o.number}` : '';
      const net = o.net ? `(${o.net})` : '';
      return `${kind}${who ? ` ${who}${num}` : ''}${net}`;
    };
    // 外形矩形四边到板框四边的最小距离；负值表示已经出板
    const clearanceOf = (r) => Math.min(r.x1 - outline.x1, outline.x2 - r.x2, r.y1 - outline.y1, outline.y2 - r.y2);
    const judge = (kind, o, r) => {
      const clr = clearanceOf(r);
      if (clr + 1e-9 < edgeMin) {
        add('A005', `${label(o, kind)} 外形 [${fmt(r.x1)},${fmt(r.y1)}-${fmt(r.x2)},${fmt(r.y2)}] 距板边 ${fmt(clr)}mil，小于 ${edgeMin}mil`,
          '内移铜对象或扩大板框', {
            outlineSource, kind, id: o && o.id ? o.id : null, net: o && o.net ? o.net : null,
            designator: o && o.designator ? o.designator : null,
            clearanceMil: Number(clr.toFixed(4)), rectSource: r.source || null,
            rect: { x1: fmt(r.x1), y1: fmt(r.y1), x2: fmt(r.x2), y2: fmt(r.y2) },
          });
      }
    };
    const cannot = (kind, o, reason) => add('A005', `${label(o, kind)} 板边间距无法判定：${reason}`,
      '重新导出 copper 证据（pcb.exportEvidence --groups copper），补齐外形几何；不得退回中心点判据，也不得把 null 当 0',
      { outlineSource, kind, id: o && o.id ? o.id : null });

    // 焊盘：复用 A006 的三级真实外形来源
    for (const p of (copper && Array.isArray(copper.pads) ? copper.pads : [])) {
      const r = padOutlineRect(p);
      if (!r) cannot('pad', p, '缺 bbox 且缺 shapeWidth/shapeHeight/width，外形不可解析');
      else judge('pad', p, r);
    }

    // 过孔：用真实 diameter 外扩成外接矩形（diameter 缺失/非正数/非数值一律无法判定）
    for (const v of (copper && Array.isArray(copper.vias) ? copper.vias : [])) {
      const d = v && v.diameter;
      if (!finNum(d) || d <= 0) { cannot('via', v, `diameter 缺失或非正数（${JSON.stringify(d === undefined ? null : d)}），不得把 null 当 0`); continue; }
      if (!finNum(v.x) || !finNum(v.y)) { cannot('via', v, '缺 x/y 坐标'); continue; }
      judge('via', v, { x1: v.x - d / 2, y1: v.y - d / 2, x2: v.x + d / 2, y2: v.y + d / 2, source: 'via.diameter' });
    }

    // 铜线：用真实线宽外扩，取两端点的包围盒（正交/斜线都按 AABB 保守处理）
    for (const l of (copper && Array.isArray(copper.lines) ? copper.lines : [])) {
      const w = l && l.width;
      if (!finNum(w) || w <= 0) { cannot('line', l, `width 缺失或非正数（${JSON.stringify(w === undefined ? null : w)}），不得按中心线判`); continue; }
      if (![l.startX, l.startY, l.endX, l.endY].every(finNum)) { cannot('line', l, '缺 startX/startY/endX/endY 端点坐标'); continue; }
      const half = w / 2;
      judge('line', l, {
        x1: Math.min(l.startX, l.endX) - half, y1: Math.min(l.startY, l.endY) - half,
        x2: Math.max(l.startX, l.endX) + half, y2: Math.max(l.startY, l.endY) + half,
        source: 'line.width+endpoints',
      });
    }

    // 圆弧：当前 copper.arcs 只有 id/net/layer，没有圆心/半径/起止角等几何字段，
    // 无法算外形边界。如实记录"未纳入"，绝不假装覆盖。
    const arcs = copper && Array.isArray(copper.arcs) ? copper.arcs : [];
    if (arcs.length) {
      notes.push({
        code: 'A005',
        status: 'not-covered',
        subject: 'arc',
        count: arcs.length,
        outlineSource,
        msg: `arc 未纳入 A005 板边间距判定：copper.arcs 只有 id/net/layer，圆弧几何证据未获取（${arcs.length} 条未判）。不得当作已覆盖。`,
        evidence: ['exec/copper.json'],
      });
    }
  }

  // A006/A007/A008
  const parts = (design && (design.parts || (design.schematic && design.schematic.parts))) || [];
  const refs = new Set(parts.map((p) => String(p.id || p.ref)).filter(Boolean));
  if (!silk) {
    const why = silkProblem ? `（${silkProblem}）` : '';
    add('A006', `缺丝印证据（exec/silkscreen.json）${why}`, '运行 pcb.exportEvidence --groups silkscreen 导出真实丝印文本与几何后再判归属/压焊盘');
    add('A007', `缺丝印证据，无法判断可读性${why}`, '导出字高（getState_FontSize）、线宽（getState_LineWidth）与镜像/层');
    add('A008', `缺丝印证据，无法判断接口标识${why}`, '导出连接器位号、极性与 1 脚标识');
  } else {
    const items = silk.items || silk;
    const hasPadArray = !!(copper && Array.isArray(copper.pads));
    const pads = hasPadArray ? copper.pads : [];
    // 丝印有条目却没有铜证据 → 压焊盘判定无从下手，必须阻断，不得静默跳过
    if (Array.isArray(items) && items.length && !hasPadArray) {
      add('A006', `缺铜证据（exec/copper.json${copper ? ' 的 pads 不是数组' : ''}），无法判定丝印是否压焊盘`,
        '运行 pcb.exportEvidence --groups copper 导出真实焊盘后再判；不得因为读不到焊盘就当作没压',
        { padCount: null });
    }
    const minH = Number(aesCfg.silkMinHeightMil || 32);
    const minW = Number(aesCfg.silkMinLineWidthMil || 5);
    // 焊盘真实外形：优先 copper.pads[].bbox（findPrimitives 摘要，权威），
    // 其次 shapeWidth/shapeHeight + x/y/rotation 自行算旋转后的 AABB，
    // 再次旧字段的 width/height（必须是真实数值）。三者都没有 → 判"无法判定"并阻断，
    // **不再用 p.width || 20 这种假默认值**（假默认会让压焊盘漏判）。
    const padRects = [];
    const unparsablePads = [];
    for (const p of pads) {
      const r = padOutlineRect(p);
      if (r) padRects.push({ pad: p, rect: r });
      else unparsablePads.push(p);
    }
    if (items.length && unparsablePads.length) {
      for (const p of unparsablePads) {
        add('A006', `焊盘 ${p.id || `${p.designator || p.ref || ''}.${p.number || ''}`} 外形不可用（缺 bbox 且缺 shapeWidth/shapeHeight/width），无法判定丝印是否压焊盘`,
          '重新导出 copper 证据（pcb.exportEvidence --groups copper），确保焊盘带 bbox 或 shapeWidth/shapeHeight',
          { pad: p.id || null, designator: p.designator || null });
      }
    }
    for (let i = 0; i < items.length; i += 1) {
      const t = items[i];
      const tbox = silkItemBBox(t);
      if (!tbox) { add('A006', `丝印 ${t.text || t.ref || i} 缺可用 bbox`, '导出完整包围盒（findPrimitives 摘要或 getPrimitivesBBox）；退化 bbox(0,0,0,0) 不算'); continue; }
      if (t.ref && refs.size && !refs.has(String(t.ref))) add('A006', `丝印引用不存在的位号 ${t.ref}`, '修正丝印归属');
      if (outline && (tbox.x1 < outline.x1 || tbox.y1 < outline.y1 || tbox.x2 > outline.x2 || tbox.y2 > outline.y2)) add('A006', `丝印「${t.text || t.ref}」越出板框`, '内移丝印', { outlineSource });
      for (const { pad, rect } of padRects) {
        if (rectsOverlap(tbox, rect)) {
          add('A006', `丝印「${t.text || t.ref}」压到焊盘 ${pad.id || `${pad.designator || pad.ref || ''}.${pad.number || ''}`}`, '移动丝印，禁止压焊盘',
            { pad: pad.id || null, designator: pad.designator || null, padRectSource: rect.source });
          break;
        }
      }
      for (let j = i + 1; j < items.length; j += 1) {
        const ob = silkItemBBox(items[j]);
        if (ob && rectsOverlap(tbox, ob)) add('A006', `丝印「${t.text || t.ref || i}」与「${items[j].text || items[j].ref || j}」重叠`, '调整丝印位置');
      }
      // A007：字高/线宽必须来自真实 getter；null / 非数值 / getError 一律按"未获取"阻断，不得当达标
      const h = t.heightMil;
      const w = t.lineWidthMil;
      const hErr = t.getError && t.getError.fontSize;
      const wErr = t.getError && t.getError.lineWidth;
      if (typeof h !== 'number' || !Number.isFinite(h) || hErr) {
        add('A007', `丝印「${t.text || t.ref || i}」字高未获取${hErr ? `（${hErr}）` : ''}，不得当作达标`, '重新导出丝印证据，确保 getState_FontSize 有值');
      } else if (h < minH) {
        add('A007', `丝印「${t.text || t.ref || i}」字高 ${h}mil 小于 ${minH}mil`, '加大字高');
      }
      if (typeof w !== 'number' || !Number.isFinite(w) || wErr) {
        add('A007', `丝印「${t.text || t.ref || i}」线宽未获取${wErr ? `（${wErr}）` : ''}，不得当作达标`, '重新导出丝印证据，确保 getState_LineWidth 有值');
      } else if (w < minW) {
        add('A007', `丝印「${t.text || t.ref || i}」线宽 ${w}mil 小于 ${minW}mil`, '加大线宽');
      }
      // 镜像/层匹配：层号未知时不得默认当顶层放行
      if (t.layer !== 'top' && t.layer !== 'bottom') {
        add('A007', `丝印「${t.text || t.ref || i}」层未获取（layer=${JSON.stringify(t.layer === undefined ? null : t.layer)}），无法判定镜像与层是否匹配`,
          '重新导出丝印证据，确保 getState_Layer 有值（3=顶丝印 / 4=底丝印）；不得默认当顶层放行',
          { layerId: t.layerId === undefined ? null : t.layerId });
      } else if (t.mirrored && t.layer !== 'bottom') {
        add('A007', `丝印「${t.text || t.ref || i}」镜像与层不匹配`, '修正正面/背面镜像');
      }
    }

    // A008：客户端没有 pin1 / 极性的权威字段（实测丝印项的 pin1/polarity 只能为 null），
    // 因此仍按现状消费 design.json 的连接器清单 + 丝印文本匹配，不伪造 pin1 证据。
    const connectors = parts.filter((p) => /connector|接口|usb|type-c/i.test(`${p.role || ''} ${p.value || ''} ${p.ic || ''}`));
    for (const c of connectors) {
      const ref = String(c.id || c.ref);
      const related = items.filter((t) => String(t.ref || '') === ref || String(t.text || '').includes(ref));
      const hasPin1 = related.some((t) => /pin\s*1|1脚|首脚/i.test(String(t.text || '')) || t.pin1 === true);
      const hasPolarity = related.some((t) => /\+|-|vbus|gnd|pol/i.test(String(t.text || '')) || t.polarity === true);
      if (!related.length) add('A008', `接口 ${ref} 没有任何丝印标识`, '补位号、引脚编号、极性或 1 脚标识');
      else {
        if (!hasPin1) add('A008', `接口 ${ref} 缺 1 脚标识（丝印侧 pin1 证据未获取，当前只能靠丝印文本判断）`, '补 1 脚标记');
        if (!hasPolarity) add('A008', `接口 ${ref} 缺极性/引脚编号标识`, '补极性、引脚编号或接口名称');
      }
    }
  }

  const errors = findings.filter((f) => f.level === 'error');
  return { ok: !errors.length, findings, errors, warns: findings.filter((f) => f.level === 'warn'), notes, evidenceDir: runDir };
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
