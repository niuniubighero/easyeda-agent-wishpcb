#!/usr/bin/env node
/**
 * mech.js — 机械规则门禁（pcb-layout-rules 层的核心）
 *
 * 为什么需要这一层：easyeda-eprj3 的 DRC 有 D013/D014，但它们判的是
 * 「PART BBOX 旋转后的 AABB」（代码自己注释 "courtyard proxy"）。12-04 崩盘的全部错误
 * 都落在它抓不到的地方：
 *
 *   - Z 向干涉：height 完全没进检查（那时的 height() 是死代码）
 *   - 双面管控：footprints 有 layer 字段，但没有任何规则用它
 *   - 插拔包络：卡体外伸、唇口外伸、手指空间零覆盖
 *   - 沉板结构：板边在唇口内侧、板料挡嘴口、焊盘出板 —— 零覆盖
 *   - 禁布区：天线区/结构凸台零覆盖
 *   - 装配顺序：零覆盖
 *
 * 本脚本不重写 eprj3 的电气 DRC，只补机械维度。输入是 eprj3 产出的 .eprj3 PCB 文档
 * + selection.lock.json（尺寸来源）+ layout.json（分区/禁布/装配声明）。
 *
 * 检查项：
 *   M001 器件超出板框上限（req 的硬上限，不是板框实际尺寸）
 *   M002 器件本体超出板框
 *   M003 焊盘超出板框 / 距板边不足（含接口件，不跳过）
 *   M004 Z 向干涉：同面两件高度之和超限高 / 叠放
 *   M005 双面违规：单面回流但背面有件；插拔件投影区两面有件
 *   M006 插拔包络被占：卡体外伸 / 手指空间 / 线缆出线方向上有件
 *   M007 沉板结构：板边在唇口内侧、板料挡嘴口、焊盘出板
 *   M008 禁布区被占（天线区 / 结构凸台）
 *   M009 板厚与沉板型号不匹配
 *   M010 关键件尺寸与 selection.lock 不一致（布局时偷改尺寸）
 *   M011 装配顺序矛盾（先装 A 才能焊 B）
 *   M012 竖向长条板：USB-C 未在长边居中
 *
 * 用法：
 *   node mech.js check --pcb <file.eprj3> --lock selection.lock.json [--layout layout.json] [--json]
 *   node mech.js explain M007
 */

'use strict';
const fs = require('fs');
const path = require('path');

const MIL = 0.0254;

/** 各家 Agent 的用户级配置目录名（HOME 下）。探测顺序即优先级。 */
const AGENT_DIRS = [
  '.claude', '.codex', '.cursor', '.agents', '.gemini',
  '.workbuddy', '.config/opencode', '.trae', '.windsurf', '.openclaw',
];

// constraint_level：对应 pcb-placement 的四级约束模型（L0 冻结 / L1 功能电气 / L2 可布性 / L3 美观）。
// 机械维度全部是 L0（物理世界与产品定义决定，违反 = 候选作废），只有 M012 是 L3（美观偏好）。
// 这个字段让上层能把机械 finding 直接翻译成布局候选层的处置：L0 → 候选作废并报告，L3 → 只进评分。
const RULES = {
  M001: { level: 'error', constraint_level: 'L0', text: '器件超出板框上限' },
  M002: { level: 'error', constraint_level: 'L0', text: '器件本体超出板框' },
  M003: { level: 'error', constraint_level: 'L0', text: '焊盘超出板框或距板边不足' },
  M004: { level: 'error', constraint_level: 'L0', text: 'Z 向干涉 / 超限高' },
  M005: { level: 'error', constraint_level: 'L0', text: '双面违规' },
  M006: { level: 'error', constraint_level: 'L0', text: '插拔包络被占用' },
  M007: { level: 'error', constraint_level: 'L0', text: '沉板结构错误' },
  M008: { level: 'error', constraint_level: 'L0', text: '禁布区被占用' },
  M009: { level: 'error', constraint_level: 'L0', text: '板厚与沉板型号不匹配' },
  M010: { level: 'error', constraint_level: 'L0', text: '关键件尺寸与选型锁不一致' },
  M011: { level: 'error', constraint_level: 'L0', text: '装配顺序矛盾' },
  M012: { level: 'warn', constraint_level: 'L3', text: '竖向长条板接口位置不当' },
  M013: { level: 'error', constraint_level: 'L0', text: '插拔包络/板边实测间距与冻结数据不符' },
  M014: { level: 'error', constraint_level: 'L1', text: '时钟路径、参考层或参考地不满足冻结约束' },
  M015: { level: 'error', constraint_level: 'L0', text: '天线净空区被铜、器件或丝印侵入' },
  M016: { level: 'error', constraint_level: 'L1', text: '电源回路、反馈布线或去耦策略未验证/不满足' },
};

// 焊盘到板边最小间距。接口件不跳过 —— 12-04 的检查器跳过了 J1/J2，
// 结果 J2 壳焊盘外缘 0.0mil 贴板边。
const PAD_EDGE_MIN_MIL = 20;

const EXPLAIN = {
  M001: 'req.json 的 mechanical.max_size_mm 是硬上限。超出即违规，不允许"稍微超一点"。改板框或换小封装。',
  M002: '器件本体必须完全在板框内。注意沉板连接器是例外 —— 它的唇口本来就该伸出板边，判据见 M007。',
  M003: '按焊盘算，不是按 bbox。接口件（连接器/卡座/按键）一律要查，不许跳过。焊盘骑板边打样必出问题。',
  M004: 'Z 向干涉是 12-04 检查器结构上抓不到的洞（height() 是死代码）。同面两件高度之和超限高即违规；叠放（XY 重叠且都在同面）也违规。',
  M005: '单面回流 → 背面禁件，插拔件投影区与其焊头区同样单面。12-04 把 SD 卡座放在 USB-C 正下方就是这类结构死锁。',
  M006: '插拔包络必须算进布局：卡体插入后外伸长度、线缆出线方向、手指捏取空间、外壳开孔位置。包络区被别的件占住 = 插不进去或手指伸不进。',
  M007: '沉板 = 板子插进连接器的卡槽，不是"在板边开个槽把连接器塞进去"。判据是供应商图纸的 P.C.B. EDGE ↔ PRODUCT EDGE 两条线。三条硬检：①板边在唇口内侧，绝不允许有板料挡在嘴口前方 ②全部焊盘必须在板上（距板边 ≥20mil）③壳体夹住板子两面 → 连接器 XY 区域内两面都不许有件。',
  M008: '天线净空区、结构凸台、散热片位置禁止放件和走铜。',
  M009: 'CB1.6 配 1.6mm 板，CB0.8 配 0.8mm 板。型号与板厚不匹配 = 板子插不进卡槽或插不紧。',
  M010: '选型锁冻结的尺寸不许在布局阶段偷改。改了要回 pcb-requirements 重跑选型。',
  M011: '写出焊接与装配步骤（先焊哪面、二次回流、外壳怎么扣），任何"先装 A 才能焊 B"的组合即违规。',
  M012: '竖向长条板：USB-C 放长边（宽边）居中，按键靠边角并保证插线时手指可及（BOOT 与 USB 同端）。',
  M013: '插拔件不能只查包络是否被占，还要实测本体相对板边的外伸量是否与选型锁冻结值一致；尺寸缺失时标"未获取"并阻断。',
  M014: '时钟约束来自已冻结需求/布局测量：路径长度、参考层、参考地焊盘必须全部有证据。没有测量数据不得猜通过。',
  M015: '天线净空区是 L0。器件、铜、丝印都不得侵入；净空边界只能来自需求或器件手册。',
  M016: '电源回路面积、反馈布线、去耦位置属于功能电气约束。没有策略或测量证据时列为待确认，不能自动通过。',
};

// ---------------------------------------------------------------- 工具
function readJson(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  return JSON.parse(s);
}

/**
 * 机械实测证据（P3.11）：exec/mech-measurements.json，schema `pcb-exec/mech-measurements/1`。
 * 文件一旦存在就必须自证可用（available/units/plug_envelopes/schema），损坏或不可用一律
 * 由 M013 阻断，**不退回旧结构、不用 Component 摘要 bbox（含丝印）冒充本体**。
 * 没有该文件时返回 exists:false，保持既有「缺原生实测」语义。
 */
function loadMechEvidence(execDir) {
  const file = execDir ? path.join(execDir, 'mech-measurements.json') : null;
  if (!file || !fs.existsSync(file)) return { exists: false, evidence: null, problem: null };
  let raw = null;
  try { raw = readJson(file); } catch (e) { raw = null; }
  if (!raw || typeof raw !== 'object') return { exists: true, evidence: null, problem: 'exec/mech-measurements.json 损坏或不是对象' };
  if (raw.schema !== 'pcb-exec/mech-measurements/1') {
    return { exists: true, evidence: null, problem: `不认识的 mech-measurements schema ${JSON.stringify(raw.schema)}，只支持 pcb-exec/mech-measurements/1` };
  }
  if (raw.available !== true) return { exists: true, evidence: null, problem: `机械实测证据不可用：${raw.reason || raw.notAvailable || '未说明原因'}` };
  if (raw.units !== 'mm') return { exists: true, evidence: null, problem: `mech-measurements.json 的 units=${JSON.stringify(raw.units)}，必须是 "mm"（客户端原始 mil 值另存 sourceUnits）` };
  if (!Array.isArray(raw.plug_envelopes)) return { exists: true, evidence: null, problem: 'mech-measurements.json 的 plug_envelopes 不是数组' };
  return { exists: true, evidence: raw, problem: null };
}

/** 本体矩形必须是四个有限数且非退化；缺一个都不许拿来算外伸量/板边间距。 */
function bodyRectOk(r) {
  return !!r && [r.x1, r.y1, r.x2, r.y2].every((n) => typeof n === 'number' && Number.isFinite(n)) && r.x2 > r.x1 && r.y2 > r.y1;
}

/** 证据 run 目录解析：与 aesthetics/electrical 同一套（--evidence 或 .wishpcb/current.json）。 */
function resolveRunDir(opts) {
  if (opts.evidence) {
    const p = path.resolve(opts.evidence);
    return fs.existsSync(path.join(p, 'exec')) ? p : path.dirname(p);
  }
  if (opts.project) {
    const project = path.resolve(opts.project);
    const cur = path.join(project, '.wishpcb', 'current.json');
    if (fs.existsSync(cur)) {
      try {
        const c = readJson(cur);
        if (c && c.runDir) return path.resolve(project, c.runDir);
      } catch (e) { /* 损坏的 current.json 当作没有证据 */ }
    }
  }
  return null;
}
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : null;
}
function has(name) { return process.argv.includes(`--${name}`); }
function empty(v) { return v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length); }
function round(v, n = 1) { const f = 10 ** n; return Math.round(v * f) / f; }
function mm(v) { return round(v * MIL, 3); }

function rotate(x, y, deg) {
  const a = ((deg || 0) % 360) * Math.PI / 180;
  const c = Math.cos(a); const s = Math.sin(a);
  return { x: x * c - y * s, y: x * s + y * c };
}
function bboxOfPoints(pts) {
  const xs = pts.map((p) => p.x); const ys = pts.map((p) => p.y);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}
function rectsOverlap(a, b) {
  return a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
}
function rectContainsRect(outer, inner, tol = 0.001) {
  return inner.x1 >= outer.x1 - tol && inner.x2 <= outer.x2 + tol
    && inner.y1 >= outer.y1 - tol && inner.y2 <= outer.y2 + tol;
}
function rectGap(a, b) {
  const dx = Math.max(0, Math.max(a.x1 - b.x2, b.x1 - a.x2));
  const dy = Math.max(0, Math.max(a.y1 - b.y2, b.y1 - a.y2));
  return Math.sqrt(dx * dx + dy * dy);
}
function rectCorners(r) {
  return [{ x: r.x1, y: r.y1 }, { x: r.x2, y: r.y1 }, { x: r.x2, y: r.y2 }, { x: r.x1, y: r.y2 }];
}
function expandRect(r, d) {
  return { x1: r.x1 - d, y1: r.y1 - d, x2: r.x2 + d, y2: r.y2 + d };
}

// ---------------------------------------------------------------- eprj3 解析
// 复用 easyeda-eprj3 的解析器与几何提取，不重写第三份几何代码。
// eprj3 的 pcbGeometry 已导出，但它只给 footprints{rect,layer}/pads/outline/copper，
// 缺三个机械维度需要的字段：通孔标记、原始 BBOX、焊盘是否通孔。
// 这里包一层补齐，不改 eprj3。
function loadEprj3() {
  const candidates = [
    process.env.EPRJ3_LIB,
    // 同级目录优先：easyeda-eprj3 与本 skill 装在同一个 skills 根下，
    // 无论这个根是 ~/.claude/skills 还是 ~/.workbuddy/skills 都成立。
    path.join(__dirname, '..', '..', 'easyeda-eprj3', 'scripts', 'lib'),
  ].filter(Boolean);
  // 兜底探测：只被单独拷走时，去各家 Agent 的用户级目录里找。
  const home = process.env.HOME || process.env.USERPROFILE || '';
  for (const d of AGENT_DIRS) {
    if (home) candidates.push(path.join(home, d, 'skills', 'easyeda-eprj3', 'scripts', 'lib'));
  }
  for (const p of candidates) {
    try {
      return {
        E: require(path.resolve(p, 'eprj3.js')),
        drc: require(path.resolve(p, 'drc.js')),
        libDir: path.resolve(p),
      };
    } catch (e) { /* 试下一个 */ }
  }
  return null;
}

let _lib = null;
function lib() {
  if (_lib === null) _lib = loadEprj3() || false;
  if (!_lib) {
    throw new Error('找不到 easyeda-eprj3 的 scripts/lib。设 EPRJ3_LIB 环境变量指向它。');
  }
  return _lib;
}

/**
 * 读取 PCB 几何。pcbFile 可以是 .epcb2（PCB 文档本体）或 .eprj3（工程清单，
 * 几何要从同目录的 pcb/*.epcb2 找）。
 */
function pcbGeometry(pcbFile) {
  const { E, drc } = lib();
  let target = pcbFile;
  if (/\.eprj3$/i.test(pcbFile)) {
    const dir = path.dirname(pcbFile);
    const pcbDir = path.join(dir, 'pcb');
    const cand = fs.existsSync(pcbDir)
      ? fs.readdirSync(pcbDir).filter((f) => /\.epcb2$/i.test(f)).map((f) => path.join(pcbDir, f))
      : [];
    if (!cand.length) {
      throw new Error(`${pcbFile} 是工程清单，但同目录 pcb/ 下没有 .epcb2。用 --pcb 直接指 PCB 文档。`);
    }
    target = cand[0];
  }

  const geo = drc.pcbGeometry(target);

  // ---- 补机械维度需要的字段 ----
  // eprj3 的 footprints[].layer 是 1/2 数字；pads[].layer 也是数字。
  // 机械检查要区分 front/back/thru（通孔件背面引脚 12-04 漏检过）。
  for (const fp of geo.footprints || []) {
    fp.layer = fp.layer === 2 ? 'back' : 'front';
    fp.hasThru = false;
    fp.padCount = 0;
  }
  const fpByRef = new Map((geo.footprints || []).map((f) => [f.ref, f]));
  for (const p of geo.pads || []) {
    p.layer = p.hole ? 'thru' : (p.layer === 2 ? 'back' : 'front');
    const fp = fpByRef.get(p.ref);
    if (fp) {
      fp.padCount += 1;
      if (p.hole) fp.hasThru = true;
    }
  }

  // 铜：eprj3 给 tracks/pours/regions/pads，统一成可判禁布区的形状
  const copper = [];
  for (const p of geo.pads || []) copper.push({ kind: 'pad', layer: p.layer, rect: padRect(p), ref: p.ref });
  for (const t of geo.tracks || []) {
    copper.push({
      kind: 'track',
      layer: t.layer === 2 ? 'back' : 'front',
      x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2,
      width: t.width || 0,
    });
  }
  for (const v of geo.vias || []) {
    const r = (v.size || v.diameter || 20) / 2;
    copper.push({
      kind: 'via', layer: 'thru',
      x1: v.x - r, y1: v.y - r, x2: v.x + r, y2: v.y + r,
    });
  }
  for (const rg of geo.regions || []) {
    if (rg.rect) copper.push({ kind: 'pour', layer: rg.layer === 2 ? 'back' : 'front', rect: rg.rect });
  }

  return { ...geo, copper, sourceFile: target };
}

function padRect(p) {
  return { x1: p.x - p.w / 2, y1: p.y - p.h / 2, x2: p.x + p.w / 2, y2: p.y + p.h / 2 };
}

// ---------------------------------------------------------------- 检查
function check(opts) {
  const { geo, lock, layout, native } = opts;
  const findings = [];
  const add = (code, msg, extra = {}) => findings.push({ code, level: RULES[code].level, constraint_level: RULES[code].constraint_level, msg, ...extra });

  const fpByRef = new Map(geo.footprints.map((f) => [f.ref, f]));
  const lockByRef = new Map((lock.items || []).map((i) => [i.ref, i]));
  const board = geo.outline;
  const lockMax = lock.max_size_mm || {};
  const maxH = lock.max_height_mm || {};
  const reflow = String(lock.reflow_sides || '');
  const singleSided = /单面|single/i.test(reflow);
  const thick = Number(lock.board_thickness_mm || 1.6);

  // ---- M001 板框上限（req 的硬上限）
  if (board && lockMax.w && lockMax.h) {
    const bw = mm(board.x2 - board.x1); const bh = mm(board.y2 - board.y1);
    if (bw > Number(lockMax.w) + 0.01 || bh > Number(lockMax.h) + 0.01) {
      add('M001', `板框 ${bw}×${bh}mm 超过上限 ${lockMax.w}×${lockMax.h}mm`, {
        fix: '缩板框。板框上限是 L0 冻结约束 —— 不许为了过门禁放宽；确实要改产品定义才回 S1 重走人确认',
      });
    }
  }

  // ---- M002 器件本体超板框
  if (board) {
    for (const fp of geo.footprints) {
      const lk = lockByRef.get(fp.ref);
      // 沉板连接器唇口本来就该伸出板边 → 交给 M007 判
      if (lk && /沉板|recessed/i.test(String(lk.mount || ''))) continue;
      if (!rectContainsRect(board, fp.rect)) {
        add('M002', `${fp.ref} 本体超出板框`, {
          ref: fp.ref,
          at: [round((fp.rect.x1 + fp.rect.x2) / 2), round((fp.rect.y1 + fp.rect.y2) / 2)],
          fix: `把 ${fp.ref} 移进板框，或改板框尺寸`,
        });
      }
    }
  }

  // ---- M003 焊盘板边间距（接口件不跳过 —— 12-04 的盲区）
  if (board) {
    for (const p of geo.pads) {
      const r = padRect(p);
      const clr = Math.min(
        r.x1 - board.x1, board.x2 - r.x2,
        r.y1 - board.y1, board.y2 - r.y2,
      );
      if (clr < PAD_EDGE_MIN_MIL - 0.001) {
        add('M003', `${p.ref}.${p.num} 焊盘距板边 ${round(clr)}mil（最小 ${PAD_EDGE_MIN_MIL}mil）`, {
          ref: p.ref,
          at: [round(p.x), round(p.y)],
          fix: clr < 0
            ? `焊盘已出板 ${round(-clr)}mil —— 必须内移，或换封装`
            : `内移 ${round(PAD_EDGE_MIN_MIL - clr)}mil 以上`,
        });
      }
    }
  }

  // ---- M004 Z 向干涉 / 限高
  for (const fp of geo.footprints) {
    const lk = lockByRef.get(fp.ref);
    if (!lk || empty(lk.height_mm)) continue;
    const h = Number(lk.height_mm);
    const lim = fp.layer === 'back' ? maxH.back : maxH.front;
    if (lim && h > Number(lim) + 0.001) {
      add('M004', `${fp.ref} 高度 ${h}mm 超过${fp.layer === 'back' ? '背' : '正'}面限高 ${lim}mm`, {
        ref: fp.ref, fix: '换矮封装或改限高（改限高要回需求阶段确认）',
      });
    }
  }
  // 同面叠放：XY 重叠 + 同面 = 物理干涉
  for (let i = 0; i < geo.footprints.length; i += 1) {
    for (let j = i + 1; j < geo.footprints.length; j += 1) {
      const a = geo.footprints[i]; const b = geo.footprints[j];
      if (!rectsOverlap(a.rect, b.rect)) continue;
      if (a.layer === b.layer) {
        add('M004', `${a.ref} 与 ${b.ref} 在${a.layer === 'back' ? '背' : '正'}面 XY 重叠`, {
          refs: [a.ref, b.ref], fix: '同面叠放是物理干涉，必须错开',
        });
      }
    }
  }

  // ---- M005 双面违规
  if (singleSided) {
    for (const fp of geo.footprints) {
      if (fp.layer === 'back') {
        add('M005', `${fp.ref} 在背面，但要求单面回流`, {
          ref: fp.ref, fix: '移到正面（回流面是 L0 冻结约束，不许为过门禁改双面回流；确实要改产品定义才回 S1）',
        });
      }
    }
  }
  // lock 声明的 side 与 PCB 实际 layer 不一致 —— 交接漂移，必须报
  for (const lk of (lock.items || [])) {
    const fp = fpByRef.get(lk.ref);
    if (!fp || empty(lk.side)) continue;
    if (lk.side !== fp.layer) {
      add('M005', `${lk.ref} 选型锁声明 side=${lk.side}，但 PCB 实际在${fp.layer === 'back' ? '背面' : '正面'}`, {
        ref: lk.ref,
        fix: '选型锁与实际布局不一致。确认哪个对，改 lock 或改布局',
      });
    }
  }
  // 插拔件投影区两面都不许有件
  for (const lk of (lock.items || [])) {
    if (!lk.pluggable) continue;
    const fp = fpByRef.get(lk.ref);
    if (!fp) continue;
    const zone = expandRect(fp.rect, 0);
    for (const other of geo.footprints) {
      if (other.ref === lk.ref) continue;
      if (!rectsOverlap(zone, other.rect)) continue;
      if (other.layer !== fp.layer) {
        add('M005', `插拔件 ${lk.ref} 的投影区在${other.layer === 'back' ? '背' : '正'}面被 ${other.ref} 占用`, {
          refs: [lk.ref, other.ref],
          fix: '插拔件投影区与其焊头区一律单面 —— 两面都不许有件',
        });
      }
    }
  }

  // ---- M006 插拔包络被占
  for (const lk of (lock.items || [])) {
    if (!lk.pluggable) continue;
    const fp = fpByRef.get(lk.ref);
    if (!fp || empty(lk.overhang_mm)) continue;
    const oh = Number(lk.overhang_mm) / MIL; // mm → mil
    const dir = String(lk.plug_direction || '').toLowerCase();
    let env = null;
    if (/right|右/.test(dir)) env = { x1: fp.rect.x2, y1: fp.rect.y1, x2: fp.rect.x2 + oh, y2: fp.rect.y2 };
    else if (/left|左/.test(dir)) env = { x1: fp.rect.x1 - oh, y1: fp.rect.y1, x2: fp.rect.x1, y2: fp.rect.y2 };
    else if (/top|up|上/.test(dir)) env = { x1: fp.rect.x1, y1: fp.rect.y2, x2: fp.rect.x2, y2: fp.rect.y2 + oh };
    else if (/bottom|down|下/.test(dir)) env = { x1: fp.rect.x1, y1: fp.rect.y1 - oh, x2: fp.rect.x2, y2: fp.rect.y1 };
    if (!env) continue;
    for (const other of geo.footprints) {
      if (other.ref === lk.ref) continue;
      if (rectsOverlap(env, other.rect)) {
        add('M006', `${lk.ref} 的插拔包络（${lk.overhang_mm}mm，${lk.plug_direction}）被 ${other.ref} 占用`, {
          refs: [lk.ref, other.ref],
          fix: '插拔后外伸长度、线缆出线方向、手指空间都要算进布局，包络区不许放件',
        });
      }
    }
  }
  // 手指空间
  for (const lk of (lock.items || [])) {
    if (empty(lk.finger_space_mm)) continue;
    const fp = fpByRef.get(lk.ref);
    if (!fp) continue;
    const fs2 = Number(lk.finger_space_mm) / MIL;
    const zone = expandRect(fp.rect, fs2);
    for (const other of geo.footprints) {
      if (other.ref === lk.ref) continue;
      const lk2 = lockByRef.get(other.ref);
      // 只跟"比它高"的件冲突
      if (lk2 && !empty(lk2.height_mm) && !empty(lk.height_mm)
        && Number(lk2.height_mm) <= Number(lk.height_mm)) continue;
      if (rectsOverlap(zone, other.rect)) {
        add('M006', `${lk.ref} 的手指空间（${lk.finger_space_mm}mm）被 ${other.ref} 占用`, {
          refs: [lk.ref, other.ref], fix: '手指捏取空间被挡，插拔时伸不进手',
        });
      }
    }
  }

  // ---- M007 沉板结构
  for (const lk of (lock.items || [])) {
    if (!/沉板|recessed/i.test(String(lk.mount || ''))) continue;
    const fp = fpByRef.get(lk.ref);
    if (!fp) continue;
    // ① 唇口前方不许有板料：连接器本体应跨板边（唇口外伸）
    if (board) {
      const spansRight = fp.rect.x2 > board.x2 + 0.5;
      const spansLeft = fp.rect.x1 < board.x1 - 0.5;
      const spansTop = fp.rect.y2 > board.y2 + 0.5;
      const spansBottom = fp.rect.y1 < board.y1 - 0.5;
      if (!spansRight && !spansLeft && !spansTop && !spansBottom) {
        add('M007', `沉板连接器 ${lk.ref} 完全在板内 —— 唇口没有伸出板边，插头插不进`, {
          ref: lk.ref,
          fix: '沉板 = 板子插进连接器卡槽，唇口必须伸出板边。按供应商图纸的 P.C.B. EDGE ↔ PRODUCT EDGE 定位',
        });
      }
      // ③ 连接器 XY 区域内两面都不许有件（壳体夹住板子两面）
      for (const other of geo.footprints) {
        if (other.ref === lk.ref) continue;
        if (rectsOverlap(fp.rect, other.rect)) {
          add('M007', `沉板连接器 ${lk.ref} 的 XY 区域内有 ${other.ref}（${other.layer === 'back' ? '背' : '正'}面）`, {
            refs: [lk.ref, other.ref],
            fix: '壳体夹住板子两面 → 连接器 XY 区域内两面都不许有件',
          });
        }
      }
    }
    // ② 焊盘必须全在板上 —— 已在 M003 覆盖
  }

  // ---- M008 / M015 禁布区（天线净空单独报 M015）
  const keepouts = (layout && layout.keepouts) || [];
  for (const ko of keepouts) {
    const kr = { x1: ko.x1, y1: ko.y1, x2: ko.x2, y2: ko.y2 };
    const koSide = ko.side || 'both';
    const antenna = String(ko.kind || '').toLowerCase() === 'antenna';
    const code = antenna ? 'M015' : 'M008';
    const label = ko.name || (antenna ? '天线净空区' : '未命名');
    for (const fp of geo.footprints) {
      if (koSide !== 'both' && fp.layer !== koSide) continue;
      if (rectsOverlap(kr, fp.rect)) {
        add(code, `${antenna ? '天线净空区' : '禁布区'}「${label}」被 ${fp.ref} 占用`, {
          ref: fp.ref, fix: `把 ${fp.ref} 移出${antenna ? '天线净空区' : '禁布区'}。这是 L0 冻结约束 —— 不许缩小区域来迁就布局；要改回 S1 重走人确认`,
        });
      }
    }
    for (const c of geo.copper) {
      if (koSide !== 'both' && c.layer !== koSide && c.layer !== 'thru') continue;
      let cr = null;
      if (c.rect) cr = c.rect;
      else if (c.kind === 'track') cr = { x1: Math.min(c.x1, c.x2), y1: Math.min(c.y1, c.y2), x2: Math.max(c.x1, c.x2), y2: Math.max(c.y1, c.y2) };
      if (!cr) continue;
      if (rectsOverlap(kr, cr)) {
        add(code, `${antenna ? '天线净空区' : '禁布区'}「${label}」内有${c.kind === 'pad' ? '焊盘' : c.kind === 'via' ? '过孔' : c.kind === 'pour' ? '铺铜' : '走铜'}`, {
          fix: antenna ? '天线净空区内不得有任何铜、器件或丝印' : '天线区/结构凸台内不许走铜',
        });
      }
    }
  }

  // ---- M009 板厚 vs 沉板型号
  for (const lk of (lock.items || [])) {
    if (!/沉板|recessed/i.test(String(lk.mount || ''))) continue;
    const mpn = String(lk.mpn || '');
    if (Math.abs(thick - 1.6) < 0.01 && /CB0\.8|0\.8mm?板/i.test(mpn)) {
      add('M009', `${lk.ref} 型号 ${mpn} 配 0.8mm 板，但板厚 ${thick}mm`, {
        ref: lk.ref, fix: '1.6mm 板插不进 0.8mm 卡槽。换 CB1.6 型号',
      });
    }
    if (Math.abs(thick - 0.8) < 0.01 && /CB1\.6/i.test(mpn)) {
      add('M009', `${lk.ref} 型号 ${mpn} 配 1.6mm 板，但板厚 ${thick}mm`, {
        ref: lk.ref, fix: '卡槽比板厚，插不紧。换 CB0.8 型号',
      });
    }
  }

  // ---- M010 关键件尺寸与选型锁不一致
  for (const lk of (lock.items || [])) {
    if (!lk.critical || empty(lk.body_mm)) continue;
    const fp = fpByRef.get(lk.ref);
    if (!fp) {
      add('M010', `关键件 ${lk.ref} 在选型锁里但 PCB 上找不到`, {
        ref: lk.ref, fix: '位号对不上，或器件被删了',
      });
      continue;
    }
    if (empty(lk.height_mm)) {
      add('M010', `关键件 ${lk.ref} 在选型锁里没有高度`, {
        ref: lk.ref, fix: '回 pcb-requirements 补 height_mm（图纸或 STEP）',
      });
    }
  }

  // ---- M011 装配顺序
  const order = (layout && layout.assembly_order) || [];
  const placed = new Set(geo.footprints.map((f) => f.ref));
  for (const step of order) {
    if (step.ref && !placed.has(step.ref)) {
      add('M011', `装配顺序里提到 ${step.ref}，但 PCB 上没有`, { ref: step.ref, fix: '位号对不上' });
    }
  }
  // 排针最后手焊 vs 背面有件 → 矛盾
  const lastHand = order.filter((s) => /最后|last/i.test(String(s.when || '')) && s.ref);
  for (const s of lastHand) {
    const fp = fpByRef.get(s.ref);
    if (!fp) continue;
    if (fp.hasThru && singleSided) {
      add('M011', `${s.ref} 标了最后手焊且是通孔件，但要求单面回流`, {
        ref: s.ref, fix: '通孔件无法过单面回流。改双面/全手焊，或换贴片排针',
      });
    }
  }

  // ---- M012 竖向长条板
  if (board) {
    const bw = board.x2 - board.x1; const bh = board.y2 - board.y1;
    const aspect = Math.max(bw, bh) / Math.min(bw, bh);
    if (aspect >= 1.5) {
      const longIsX = bw >= bh;
      for (const lk of (lock.items || [])) {
        if (lk.role !== 'connector') continue;
        const fp = fpByRef.get(lk.ref);
        if (!fp) continue;
        const cx = (fp.rect.x1 + fp.rect.x2) / 2 - board.x1;
        const cy = (fp.rect.y1 + fp.rect.y2) / 2 - board.y1;
        const onLongEdge = longIsX ? (cy < bh * 0.15 || cy > bh * 0.85) : (cx < bw * 0.15 || cx > bw * 0.85);
        if (!onLongEdge) {
          add('M012', `长条板（长宽比 ${round(aspect, 2)}）的连接器 ${lk.ref} 不在长边上`, {
            ref: lk.ref,
            fix: '竖向长条板：USB-C 放长边（宽边）居中，按键靠边角并保证插线时手指可及',
          });
        }
      }
    }
  }

  // ---- M013 插拔包络与板边实测间距
  const measurements = (layout && layout.measurements) || {};
  const plugMeasurements = measurements.plug_envelopes || measurements.plugEnvelopes || [];
  const mechEv = opts.mechEvidence || null;
  const mechProblem = opts.mechProblem || null;
  if (native && mechProblem) {
    add('M013', `机械实测证据不可用：${mechProblem}`, '重新运行 pcb.exportEvidence --groups boardOutline,mech 导出本体包络；不得用封装 Component bbox（含丝印）或 design 尺寸冒充', { problem: mechProblem });
  }
  for (const lk of (lock.items || [])) {
    if (!lk.pluggable) continue;
    let m = plugMeasurements.find((x) => x && x.ref === lk.ref);
    let fromNative = false;
    // native 证据只在 layout.measurements 没给该 ref 时接管（保留旧路径兼容，行为不变）
    if (!m && mechEv) {
      const e = (mechEv.plug_envelopes || []).find((x) => x && x.ref === lk.ref);
      if (e) { m = e; fromNative = true; }
    }
    if (!m) {
      if (native) add('M013', `${lk.ref} 是插拔件，但缺原生实测插拔包络数据`, { ref: lk.ref, fix: '用 pcb-exec 导出实测包络与板边间距；不得用封装 bbox 猜测' });
      continue;
    }
    if (fromNative) {
      // 守卫：只接受权威实测（元件外形层 COMPONENT_SHAPE=48 + 真实非退化 bbox）。
      // 上界 / 参考值 / 手工填写的数字一律不得冒充测量放行。
      const srcOk = /^findPrimitives:Polyline@48/.test(String(m.source || ''));
      if (m.semantics !== 'measured' || !srcOk || !bodyRectOk(m.bbox)) {
        add('M013', `${lk.ref} 的本体包络证据不合格（semantics=${JSON.stringify(m.semantics)}、source=${JSON.stringify(m.source)}、bbox ${bodyRectOk(m.bbox) ? '可用' : '缺失/退化'}），不得当实测放行`, {
          ref: lk.ref,
          fix: '重新导出元件外形层（COMPONENT_SHAPE=48）实测包络；不得用上界、参考值或手工数字冒充测量',
          semantics: m.semantics === undefined ? null : m.semantics,
          source: m.source === undefined ? null : m.source,
        });
        continue;
      }
    }
    if (empty(m.overhang_mm)) add('M013', `${lk.ref} 的实测外伸量未获取`, { ref: lk.ref, fix: '补齐 overhang_mm；尺寸不许猜' });
    else if (!empty(lk.overhang_mm) && Math.abs(Number(m.overhang_mm) - Number(lk.overhang_mm)) > 0.05) {
      add('M013', `${lk.ref} 实测外伸 ${m.overhang_mm}mm 与选型锁冻结值 ${lk.overhang_mm}mm 不一致`, { ref: lk.ref, fix: '按供应商图纸重新定位连接器，或回 S2 修正冻结数据' });
    }
    if (typeof m.board_edge_clearance_mm !== 'number') add('M013', `${lk.ref} 缺实测板边间距`, { ref: lk.ref, fix: '补齐 board_edge_clearance_mm' });
    else if (typeof lk.min_edge_clearance_mm === 'number' && m.board_edge_clearance_mm + 0.001 < lk.min_edge_clearance_mm) {
      add('M013', `${lk.ref} 实测板边间距 ${m.board_edge_clearance_mm}mm 小于要求 ${lk.min_edge_clearance_mm}mm`, { ref: lk.ref, fix: '内移连接器或改板框' });
    }
  }

  // ---- M014 时钟路径 / 参考层 / 参考地
  const clocks = (layout && layout.clocks) || [];
  const clockMeasurements = measurements.clock_paths || measurements.clockPaths || [];
  for (const c of clocks) {
    const key = c.net || c.name;
    const m = clockMeasurements.find((x) => x && (x.net || x.name) === key);
    if (!m) {
      // P3.11：native 证据里的时钟长度只有**上界**（getNetLength = net 全部铜段总长）。
      // 上界超上限可以阻断，上界达标**不得放行** —— 有分支时它比真实路径大得多。
      const ub = mechEv ? (mechEv.clock_paths || []).find((x) => x && (x.net || x.name) === key) : null;
      if (ub && ub.semantics === 'upper-bound' && typeof ub.length_mil === 'number') {
        const over = typeof c.max_length_mil === 'number' && ub.length_mil > c.max_length_mil + 1e-9;
        add('M014', `时钟 ${key} 只有上界证据（PCB_Net.getNetLength 铜段总长 ${ub.length_mil}mil${over ? `，已超上限 ${c.max_length_mil}mil` : ''}），不是源→汇实测路径长度，不得据此放行`, {
          fix: '需要源→汇权威长度（工程已配置焊盘对组后读 getPadPairGroupMinWireLength）或人工实测；上界达标不等于路径达标',
          net: key,
          upperBoundMil: ub.length_mil,
          semantics: 'upper-bound',
          maxLengthMil: typeof c.max_length_mil === 'number' ? c.max_length_mil : null,
          upperBoundExceedsMax: over,
        });
      } else {
        add('M014', `时钟约束 ${key || '未命名'} 缺实测路径数据`, { fix: '导出实际走线长度、参考层与参考地连接' });
      }
      continue;
    }
    if (typeof m.length_mil !== 'number') add('M014', `时钟 ${key} 路径长度未获取`, { fix: '补齐 length_mil' });
    else if (typeof c.max_length_mil === 'number' && m.length_mil > c.max_length_mil + 1e-9) add('M014', `时钟 ${key} 实测 ${m.length_mil}mil 超过上限 ${c.max_length_mil}mil`, { fix: '缩短时钟路径' });
    if (c.reference_layer && m.reference_layer !== c.reference_layer) add('M014', `时钟 ${key} 参考层为 ${m.reference_layer || '未获取'}，要求 ${c.reference_layer}`, { fix: '调整叠层或走线层' });
    for (const g of c.ground_pad_refs || []) {
      const refs = m.ground_pad_refs || m.groundPadRefs || [];
      if (!refs.includes(g)) add('M014', `时钟 ${key} 缺参考地连接 ${g}`, { fix: '补充参考地过孔/焊盘连接' });
    }
  }

  // ---- M016 电源回路 / 反馈 / 去耦
  const powerReqs = (layout && layout.power_requirements) || [];
  const powerMeasurements = measurements.power || [];
  for (const req of powerReqs) {
    const key = req.name || req.net;
    const m = powerMeasurements.find((x) => x && (x.name || x.net) === key);
    if (!m) { add('M016', `电源策略 ${key || '未命名'} 缺测量证据`, { fix: '导出回路面积、反馈路径与去耦距离；不得把未知当通过' }); continue; }
    if (typeof req.max_loop_area_mm2 === 'number') {
      if (typeof m.loop_area_mm2 !== 'number') add('M016', `电源回路 ${key} 面积未获取`, { fix: '补齐 loop_area_mm2' });
      else if (m.loop_area_mm2 > req.max_loop_area_mm2 + 1e-9) add('M016', `电源回路 ${key} 面积 ${m.loop_area_mm2}mm² 超过上限 ${req.max_loop_area_mm2}mm²`, { fix: '缩小功率回路' });
    }
    if (typeof req.max_feedback_length_mm === 'number') {
      if (typeof m.feedback_length_mm !== 'number') add('M016', `电源 ${key} 反馈路径长度未获取`, { fix: '补齐 feedback_length_mm' });
      else if (m.feedback_length_mm > req.max_feedback_length_mm + 1e-9) add('M016', `电源 ${key} 反馈路径 ${m.feedback_length_mm}mm 超过上限 ${req.max_feedback_length_mm}mm`, { fix: '缩短反馈布线' });
    }
    if (typeof req.decoupling_max_mm === 'number') {
      if (typeof m.decoupling_distance_mm !== 'number') add('M016', `电源 ${key} 去耦距离未获取`, { fix: '补齐 decoupling_distance_mm' });
      else if (m.decoupling_distance_mm > req.decoupling_max_mm + 1e-9) add('M016', `电源 ${key} 去耦距离 ${m.decoupling_distance_mm}mm 超过上限 ${req.decoupling_max_mm}mm`, { fix: '把去耦电容靠近电源引脚' });
    }
  }

  const errors = findings.filter((f) => f.level === 'error');
  const warns = findings.filter((f) => f.level === 'warn');
  return { ok: !errors.length, findings, errors, warns };
}

// ---------------------------------------------------------------- 渲染
function render(res, ctx) {
  const L = [];
  L.push('机械规则门禁（pcb-layout-rules）');
  L.push('='.repeat(64));
  L.push(`器件 ${ctx.geo.footprints.length} 个 | 焊盘 ${ctx.geo.pads.length} 个 | 板框 ${ctx.geo.outline ? `${mm(ctx.geo.outline.x2 - ctx.geo.outline.x1)}×${mm(ctx.geo.outline.y2 - ctx.geo.outline.y1)}mm` : '未读到'}`);
  L.push(`板厚 ${ctx.lock.board_thickness_mm || '?'}mm | 回流 ${ctx.lock.reflow_sides || '未指定'} | 上限 ${ctx.lock.max_size_mm ? `${ctx.lock.max_size_mm.w}×${ctx.lock.max_size_mm.h}` : '未指定'}mm`);
  L.push('');
  if (res.errors.length) {
    L.push(`■ 阻断 ${res.errors.length} 条：`);
    for (const f of res.errors) L.push(`  ✗ [${f.code}] ${f.msg}`);
    L.push('');
  }
  if (res.warns.length) {
    L.push(`■ 警告 ${res.warns.length} 条：`);
    for (const f of res.warns) L.push(`  ! [${f.code}] ${f.msg}`);
    L.push('');
  }
  if (res.findings.length) {
    L.push('■ 修复建议：');
    const seen = new Set();
    for (const f of res.findings) {
      if (!f.fix || seen.has(f.code + f.fix)) continue;
      seen.add(f.code + f.fix);
      L.push(`  [${f.code}] ${f.fix}`);
    }
    L.push('');
  }
  L.push(res.ok
    ? '→ 机械门禁通过。注意：这不能替代 1:1 纸样比对。'
    : '→ 机械门禁未过。不许交付。');
  return L.join('\n');
}

// ---------------------------------------------------------------- main
function main() {
  const cmd = process.argv[2];
  if (cmd === 'explain') {
    const code = process.argv[3];
    if (!RULES[code]) { console.error(`未知检查项 ${code}。可用：${Object.keys(RULES).join(' ')}`); return 2; }
    console.log(`${code} — ${RULES[code].text}（${RULES[code].level}，约束层级 ${RULES[code].constraint_level}）`);
    console.log('');
    console.log(EXPLAIN[code] || '');
    return 0;
  }
  if (cmd === 'rules') {
    console.log('code   level  约束层级  说明');
    console.log('-'.repeat(76));
    for (const [k, v] of Object.entries(RULES)) console.log(`${k}  ${v.level.padEnd(6)} ${String(v.constraint_level).padEnd(9)} ${v.text}`);
    return 0;
  }
  if (cmd === 'check') {
    const pcb = arg('pcb');
    const lockPath = arg('lock');
    if (!pcb || !lockPath) {
      console.error('用法: node mech.js check --pcb <file.eprj3> --lock selection.lock.json [--layout layout.json] [--evidence <runDir>] [--json]');
      return 2;
    }
    const lock = readJson(lockPath);
    if (!lock.frozen) {
      console.error('选型锁未冻结。先跑 pcb-requirements 的 select.js freeze。');
      return 1;
    }
    const layout = arg('layout') ? readJson(arg('layout')) : null;
    const native = has('native') || !!(layout && layout.native);
    const geo = pcbGeometry(pcb);
    // P3.11：native 下消费 exec/mech-measurements.json（元件外形层实测本体包络）。
    // legacy 模式不读该证据，行为一字未改。
    const runDir = resolveRunDir({ evidence: arg('evidence'), project: arg('project') || path.dirname(path.resolve(pcb)) });
    const mech = native ? loadMechEvidence(runDir ? path.join(runDir, 'exec') : null) : { exists: false, evidence: null, problem: null };
    const res = check({ geo, lock, layout, native, mechEvidence: mech.evidence, mechProblem: mech.exists ? mech.problem : null });
    if (has('json')) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    else console.log(render(res, { geo, lock }));
    return res.ok ? 0 : 1;
  }
  console.error('用法:\n  node mech.js check --pcb <file.eprj3> --lock selection.lock.json [--layout layout.json] [--evidence <runDir>] [--json]\n  node mech.js rules\n  node mech.js explain M007');
  return 2;
}

if (require.main === module) process.exit(main());

module.exports = { RULES, EXPLAIN, pcbGeometry, check, PAD_EDGE_MIN_MIL, loadMechEvidence, bodyRectOk, resolveRunDir };
