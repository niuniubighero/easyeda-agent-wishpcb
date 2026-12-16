'use strict';
/**
 * review.js — 交付前独立评审的确定性部分。
 *
 * 为什么需要这一层：12-04 的 ESP32-S3 项目里，机械门禁（pcb-layout-rules）跑绿了，
 * 交付包里却全是纠错前的旧版 —— deliver_v3/布局审查_v3_1to1.svg 比根目录那份旧 18 分钟，
 * README 还在写"沉板缺口 12.24×1.6mm 要在客户端手工画"，BOM.csv 是旧料号旧坐标。
 * 没有任何一层会跨文件比对，所以这些错误活到了交付。
 *
 * 本脚本只做三件事：
 *   1. collect  — 把散落的交付物收成一份自包含评审包（facts，不含结论）
 *   2. verify   — 跨交付物一致性检查（确定性，能算出 exit code 的那部分）
 *   3. 报告里强制列出"本地无证据、必须人工验证"的项
 *
 * 判定权不在这里。verify 只报"文件之间对不上"，"对不上意味着什么"由无继承上下文的
 * 评审者读评审包后给结论 —— 这是 easyeda-eprj3 audit.js 的范式，直接沿用。
 *
 * 只读。绝不写工程目录，绝不调用 EDA 的 create/modify/delete/save。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIL = 0.0254;
const SCHEMA = 'pcb-design-review/package/2';

/** 各家 Agent 的用户级配置目录名（HOME 下）。探测顺序即优先级。 */
const AGENT_DIRS = [
  '.claude', '.codex', '.cursor', '.agents', '.gemini',
  '.workbuddy', '.config/opencode', '.trae', '.windsurf', '.openclaw',
];
// ---------------------------------------------------------------- 规则表
const RULES = {
  R001: { level: 'error', text: '同名交付物存在内容不同的多个副本' },
  R002: { level: 'error', text: '交付包内文件比工程根目录的同名文件旧' },
  R003: { level: 'error', text: 'BOM 与 design.json 的位号集合不一致' },
  R004: { level: 'error', text: 'BOM 料号与 design.json / 选型锁不一致' },
  R005: { level: 'error', text: 'BOM 贴装面与 PCB 实际 layer 不一致' },
  R006: { level: 'error', text: 'BOM 坐标与 PCB 实际坐标不一致' },
  R007: { level: 'error', text: '文档仍描述已被推翻的机械方案' },
  R008: { level: 'error', text: '文档声称的板框尺寸与 design.json 不一致' },
  R009: { level: 'error', text: '评审图标签与 design.json / 选型锁的关键件不对应' },
  R010: { level: 'warn', text: '评审图缺少插拔包络标注' },
  R011: { level: 'error', text: '声明已布线但未布线网络占比过高' },
  R012: { level: 'error', text: '缺少 1:1 纸样' },
  R013: { level: 'warn', text: '选型锁的 frozenWarnings 未在评审包中展示' },
  R014: { level: 'error', text: '关键件高度无来源（source 缺失或为 estimated）' },
  R015: { level: 'warn', text: '机械门禁 findings 未清零即进入评审' },
  R016: { level: 'error', text: '交付包缺少上游交接工件' },
  R017: { level: 'error', text: 'DESIGN.md / BOM.csv / CHECKLIST.md 三文档不齐' },
  R018: { level: 'error', text: '三文档版本与 design.json / 交付包不一致' },
  R019: { level: 'error', text: 'CHECKLIST 必检项缺证据或人工签字' },
  R020: { level: 'error', text: 'P0 ledger 未关闭、verdict 过期或状态非法' },
  R021: { level: 'error', text: '原始执行证据缺失、不完整或哈希不匹配' },
  R022: { level: 'error', text: '必跑 fresh 评审缺失，或评审者与执行者相同' },
  R023: { level: 'error', text: '最终导出陈旧/损坏，或 P1 未修复且无用户书面接受' },
};

const EXPLAIN = {
  R001: '同一个文件名在工程里出现多份且内容不同（典型：根目录已改对、deliver_v3 还是旧的）。评审对象必须是唯一版本，否则评的是错版。',
  R002: '交付包里的文件 mtime 早于工程根目录同名文件 —— 说明纠错之后没有重新同步交付包。12-04 就是这样把错图交付出去的。',
  R003: 'BOM 的位号集合必须等于 design.json 的 parts 位号集合。多出来的可能是删件没清 BOM，少的可能是加了件没进 BOM。',
  R004: 'BOM 的 LCSC 必须是 design.json 里该位号的 lcsc，且关键件必须等于 selection.lock.json 冻结的 lcsc。料号不一致 = 采购买错料。',
  R005: 'BOM 的"贴装面"列必须等于 PCB 上该器件的实际 layer（Top=front / Bottom=back）。不一致说明 BOM 是旧版或布局改过没重出 BOM。',
  R006: 'BOM 的 X/Y/旋转 必须等于 PCB 实际坐标（容差 1mil）。不一致说明 BOM 是旧版。',
  R007: '文档里出现已被推翻的机械方案描述。12-04/12-05 的教训：沉板不是"在板边开槽"，README 却写"沉板缺口 12.24×1.6mm 要在客户端手工画"。',
  R008: '文档写的板框尺寸（如 45.0 × 38.0 mm）必须等于 design.json 的 board.width/height 换算值。',
  R009: '评审图上标注的关键件位号必须能在 design.json / 选型锁里找到，且选型锁里的关键件必须都在图上有标注。',
  R010: '插拔件的包络（卡体外伸、线缆出线方向、手指空间、外壳开孔）必须画进评审图。12-04 的图没画，所以没人发现插头插不进。',
  R011: 'design.json 声明 mode=routed，但实际未布线网络占比过高。12-04 的 design.json 是 routed 却只有 5 段铜、41 个网络未布线。',
  R012: '没有 1:1 纸样。纸样是唯一真正独立于执行者的验证，不许省。',
  R013: 'pcb-requirements 带病冻结时的 frozenWarnings 必须原样展示在评审包里，不许吞掉。',
  R014: '关键件 height_mm 必须有来源（datasheet / 3d-step / measured）。EDA API 和 lcsc-mcp 都拿不到 3D 几何，猜的高度等于没有 Z 向检查。',
  R015: 'pcb-layout-rules 的 mech.js findings 未清零就进入评审 —— 评审是在给已知错误背书。',
  R016: '交付包必须包含 req.json、selection.lock.json、design.json。缺任何一份，评审没有基准。',
  R017: '原生模式下 DESIGN.md、BOM.csv、CHECKLIST.md 是三份同步交付物，缺一份就不能证明交付口径一致。',
  R018: '文档版本必须跟当前 design.json / 交付包一致；版本漂移意味着纠错后没有重新同步文档。',
  R019: 'CHECKLIST 的每个已勾选必检项都必须引用 .wishpcb/runs 证据、pkg 哈希或人工签字。',
  R020: 'P0 必须 verified；fixed 不等于通过。设计/证据变化后旧 verdict 自动失效。',
  R021: '评审必须能追溯到 pcb-exec 原始证据；manifest/current 哈希不匹配按证据损坏处理。',
  R022: 'S3 原理图盲审和 S5 最终盲审必须由无继承上下文的 fresh reviewer 执行，且不得与执行者相同。',
  R023: '最终导出必须对应当前工程状态；P1 可以不修复，但必须有影响说明和用户书面接受。',
};

// 已知的被推翻方案关键词。命中即报 R007。
// 这份清单是 12-04/12-05 真实踩过的坑，不是通用词表。
const STALE_MECH_PATTERNS = [
  { re: /沉板缺口|沉板开槽|板边开槽|开槽深度/, why: '沉板 = 板子插进连接器卡槽，不是"在板边开个槽把连接器塞进去"（12-05 用户当场抓错）' },
  { re: /沉板要?底面开窗|底面开窗/, why: '沉板不需要底面开窗；板边插进卡槽，唇口外伸（12-04 概念错）' },
  { re: /缺口\s*[\d.]+\s*[×x*]\s*[\d.]+\s*mm?\s*要?在客户端手工画|缺口.*手工画/, why: '板框不需要开缺口；沉板件唇口本来就该伸出板边' },
];

// 位号前缀白名单。不能用宽松正则 —— "ESP32"、"TYPE-C"、"SOT-23" 都会被误判成位号。
const REF_PREFIX = /^(U|C|R|L|D|Q|J|SW|S|Y|X|TP|H|F|K|B|E|P|M|T|V|W|Z|LED|CN|CON|ANT|BTN|KEY|IND)\d{1,3}$/;

// ---------------------------------------------------------------- 工具
function readJson(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  return JSON.parse(s);
}
function readText(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  return s;
}
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : null;
}
function has(name) { return process.argv.includes(`--${name}`); }
function empty(v) { return v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length); }
function round(v, n = 1) { const f = 10 ** n; return Math.round(v * f) / f; }
function mm(v) { return round(v * MIL, 3); }
function sha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16);
}
function shaFull(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function mtime(p) { return fs.statSync(p).mtimeMs; }
function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 找出工程里的 PCB 几何文件。.eprj3 只是清单，几何在 pcb/*.epcb2。 */
function findPcbFile(target) {
  if (!fs.existsSync(target)) return null;
  const st = fs.statSync(target);
  if (st.isFile()) {
    if (/\.epcb2$/i.test(target)) return target;
    if (/\.eprj3$/i.test(target)) {
      const dir = path.dirname(target);
      for (const cand of [path.join(dir, 'pcb'), dir]) {
        if (!fs.existsSync(cand) || !fs.statSync(cand).isDirectory()) continue;
        const hit = fs.readdirSync(cand).filter((f) => /\.epcb2$/i.test(f)).sort()[0];
        if (hit) return path.join(cand, hit);
      }
    }
    return null;
  }
  const walk = (d, depth) => {
    if (depth > 3) return null;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return null; }
    for (const e of ents) {
      if (e.isFile() && /\.epcb2$/i.test(e.name)) return path.join(d, e.name);
    }
    for (const e of ents) {
      if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') {
        const r = walk(path.join(d, e.name), depth + 1);
        if (r) return r;
      }
    }
    return null;
  };
  return walk(target, 0);
}

function loadMech() {
  // 显式指定即独占：env 指向的路径不存在就是不可用，不许静默回退到别的实现。
  // （静默回退会让"评审用的不是你想的那份 mech.js"这件事永远发现不了。）
  if (process.env.PCB_LAYOUT_RULES_SCRIPTS) {
    const f = path.join(process.env.PCB_LAYOUT_RULES_SCRIPTS, 'mech.js');
    return fs.existsSync(f) ? require(f) : null;
  }
  // 未指定时：同仓库/同安装目录的同级副本优先于全局安装。
  // 仓库内自测必须跑自己这份 mech.js，否则改坏了也测不出来。
  // 同级目录对任何宿主都成立：装在 ~/.claude/skills 下兄弟也在那儿。
  const candidates = [
    path.join(__dirname, '..', '..', 'pcb-layout-rules', 'scripts'),
  ].filter(Boolean);
  const home = process.env.HOME || process.env.USERPROFILE || '';
  for (const d of AGENT_DIRS) {
    if (home) candidates.push(path.join(home, d, 'skills', 'pcb-layout-rules', 'scripts'));
  }
  for (const c of candidates) {
    const f = path.join(c, 'mech.js');
    if (fs.existsSync(f)) return require(f);
  }
  return null;
}

// ---------------------------------------------------------------- BOM 解析
function parseBom(file) {
  const text = readText(file);
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { header: [], rows: [] };
  const split = (l) => {
    const out = []; let cur = ''; let q = false;
    for (const ch of l) {
      if (ch === '"') { q = !q; continue; }
      if (ch === ',' && !q) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim());
  };
  const header = split(lines[0]);
  const idx = (names) => {
    for (const n of names) {
      const i = header.findIndex((h) => h === n || h.toLowerCase() === n.toLowerCase());
      if (i > -1) return i;
    }
    return -1;
  };
  const cRef = idx(['位号', 'ref', 'designator', 'RefDes']);
  const cLcsc = idx(['LCSC', 'lcsc', '立创编号', '供应商编号']);
  const cName = idx(['名称', 'name']);
  const cValue = idx(['值', 'value']);
  const cPkg = idx(['封装', 'package', 'footprint']);
  const cSide = idx(['贴装面', 'side', 'layer']);
  const cX = idx(['X(mm)', 'x(mm)', 'X', 'x']);
  const cY = idx(['Y(mm)', 'y(mm)', 'Y', 'y']);
  const cRot = idx(['旋转', 'rotation', 'rot']);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const c = split(lines[i]);
    const ref = cRef > -1 ? c[cRef] : '';
    if (!ref) continue;
    rows.push({
      ref,
      lcsc: cLcsc > -1 ? (c[cLcsc] || null) : null,
      name: cName > -1 ? (c[cName] || null) : null,
      value: cValue > -1 ? (c[cValue] || null) : null,
      package: cPkg > -1 ? (c[cPkg] || null) : null,
      side: cSide > -1 ? (c[cSide] || null) : null,
      x: cX > -1 && c[cX] !== '' ? Number(c[cX]) : null,
      y: cY > -1 && c[cY] !== '' ? Number(c[cY]) : null,
      rot: cRot > -1 && c[cRot] !== '' ? Number(c[cRot]) : null,
      raw: lines[i],
    });
  }
  return { header, rows, cols: { cRef, cLcsc, cName, cValue, cPkg, cSide, cX, cY, cRot } };
}

function normSide(s) {
  if (!s) return null;
  const t = String(s).toLowerCase();
  if (/top|front|正面|顶/.test(t)) return 'front';
  if (/bottom|back|背面|底/.test(t)) return 'back';
  return null;
}

// ---------------------------------------------------------------- SVG 解析
function parseSvgLabels(file) {
  const s = readText(file);
  const labels = [];
  const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = re.exec(s))) {
    const attrs = m[1];
    const body = m[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
    if (!body) continue;
    const gx = /x="([-0-9.]+)"/.exec(attrs);
    const gy = /y="([-0-9.]+)"/.exec(attrs);
    labels.push({
      text: body,
      x: gx ? Number(gx[1]) : null,
      y: gy ? Number(gy[1]) : null,
    });
  }
  const vb = /viewBox="([-0-9.\s]+)"/.exec(s);
  return {
    labels,
    viewBox: vb ? vb[1].trim().split(/\s+/).map(Number) : null,
    size: s.length,
  };
}

// ---------------------------------------------------------------- collect
function collect(opts) {
  const { project, deliver } = opts;
  const root = path.resolve(project);
  const deliverDir = deliver ? path.resolve(deliver) : null;

  const find = (dir, re, maxDepth = 3) => {
    const out = [];
    const walk = (d, depth) => {
      if (depth > maxDepth) return;
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        const p = path.join(d, e.name);
        if (e.isFile() && re.test(e.name)) out.push(p);
        else if (e.isDirectory()) walk(p, depth + 1);
      }
    };
    walk(dir, 0);
    return out.sort();
  };

  const files = {
    design: find(root, /^design\.json$/i),
    req: find(root, /^req\.json$/i),
    lock: find(root, /^selection\.lock\.json$/i),
    bom: find(root, /^BOM\.csv$/i),
    readme: find(root, /^README\.md$/i),
    svg: find(root, /审查.*\.svg$|review.*\.svg$/i),
    paper: find(root, /纸样|paper|1to1.*\.(svg|pdf|png)$/i),
  };

  const stat = (p) => ({
    path: p,
    rel: path.relative(root, p).replace(/\\/g, '/'),
    size: fs.statSync(p).size,
    mtime: mtime(p),
    mtimeStr: fmtTime(mtime(p)),
    sha: sha(p),
  });

  const inventory = {};
  for (const [k, list] of Object.entries(files)) inventory[k] = list.map(stat);

  // 交付包内同名文件（用于 R001/R002）
  let deliverInventory = [];
  if (deliverDir && fs.existsSync(deliverDir)) {
    deliverInventory = find(deliverDir, /./, 4).map(stat);
  }

  const pcbFile = findPcbFile(deliverDir && fs.existsSync(deliverDir) ? deliverDir : root);
  const mech = loadMech();
  let geo = null;
  if (pcbFile && mech) {
    try { geo = mech.pcbGeometry(pcbFile); } catch (e) { geo = null; }
  }

  const design = inventory.design[0] ? readJson(inventory.design[0].path) : null;
  const lock = inventory.lock[0] ? readJson(inventory.lock[0].path) : null;
  const req = inventory.req[0] ? readJson(inventory.req[0].path) : null;
  const bom = inventory.bom[0] ? parseBom(inventory.bom[0].path) : null;
  const readme = inventory.readme[0] ? readText(inventory.readme[0].path) : null;
  const svgs = inventory.svg.map((f) => ({ ...f, parsed: parseSvgLabels(f.path) }));

  const currentPath = path.join(root, '.wishpcb', 'current.json');
  const hasNative = opts.native === true || fs.existsSync(currentPath);
  let native = null;
  if (hasNative) {
    let current = null;
    try { current = fs.existsSync(currentPath) ? readJson(currentPath) : null; } catch (e) { current = null; }
    const runDir = current && current.runDir ? path.resolve(path.dirname(currentPath), current.runDir) : null;
    const manifestPath = current && current.manifestPath ? path.resolve(path.dirname(currentPath), current.manifestPath) : null;
    let manifest = null;
    try { manifest = manifestPath && fs.existsSync(manifestPath) ? readJson(manifestPath) : null; } catch (e) { manifest = null; }
    const ledgerPath = runDir ? path.join(runDir, 'review', 'ledger.json') : null;
    let ledger = null;
    try { ledger = ledgerPath && fs.existsSync(ledgerPath) ? readJson(ledgerPath) : null; } catch (e) { ledger = null; }
    const p1Issues = ((ledger && ledger.issues) || []).filter((i) => i.priority === 'P1' && i.status !== 'verified');
    const docsSync = require('./docs-sync').verify({ project: root, deliver: deliverDir, version: design ? design.version : null, p1Issues });
    native = { current, runDir, manifestPath, manifest, ledgerPath, ledger, docsSync };
  }

  return {
    schema: SCHEMA,
    generatedAt: fmtTime(Date.now()),
    root,
    deliverDir,
    pcbFile,
    geoAvailable: !!geo,
    inventory,
    deliverInventory,
    geo,
    design,
    lock,
    req,
    bom,
    readme,
    svgs,
    native,
  };
}

// ---------------------------------------------------------------- verify
function verify(pkg) {
  const findings = [];
  const add = (code, msg, extra = {}) => findings.push({ code, level: RULES[code].level, msg, ...extra });
  const { design, lock, req, bom, readme, svgs, geo, inventory, deliverInventory, deliverDir } = pkg;

  // ---- R016 上游交接工件
  const missing = [];
  if (!design) missing.push('design.json');
  if (!lock) missing.push('selection.lock.json');
  if (!req) missing.push('req.json');
  if (missing.length) {
    add('R016', `交付包缺少上游交接工件：${missing.join('、')}`, {
      fix: '缺 design.json 回 easyeda-eprj3；缺 req.json / selection.lock.json 回 pcb-requirements 补齐',
    });
  }

  // ---- R001 / R002 同名副本与交付包新旧
  // 按绝对路径去重：deliver 在 project 内时，同一文件会被两边各扫一次
  const seenPath = new Set();
  const allFiles = [];
  for (const f of [...Object.values(inventory).flat(), ...deliverInventory]) {
    const key = path.resolve(f.path);
    if (seenPath.has(key)) continue;
    seenPath.add(key);
    allFiles.push(f);
  }
  const byName = new Map();
  for (const f of allFiles) {
    const base = path.basename(f.path);
    if (!byName.has(base)) byName.set(base, []);
    byName.get(base).push(f);
  }
  for (const [base, list] of byName) {
    if (list.length < 2) continue;
    const shas = new Set(list.map((f) => f.sha));
    if (shas.size > 1) {
      const desc = list.map((f) => `${f.rel}(${f.mtimeStr}, ${f.sha})`).join(' / ');
      add('R001', `${base} 有 ${list.length} 份内容不同的副本：${desc}`, {
        files: list.map((f) => f.rel),
        fix: '确定唯一权威版本，删掉或同步其余副本。评审对象必须是唯一版本',
      });
    }
  }
  if (deliverDir) {
    for (const df of deliverInventory) {
      const base = path.basename(df.path);
      const rootHit = [...Object.values(inventory).flat()].find((f) => path.basename(f.path) === base);
      if (rootHit && df.mtime < rootHit.mtime - 1000 && df.sha !== rootHit.sha) {
        add('R002', `交付包 ${df.rel}(${df.mtimeStr}) 比工程根目录 ${rootHit.rel}(${rootHit.mtimeStr}) 旧且内容不同`, {
          files: [df.rel, rootHit.rel],
          fix: '把根目录已改对的版本同步进交付包，重新出图',
        });
      }
    }
  }

  // ---- R003 / R004 / R005 / R006 BOM 一致性
  if (bom && design) {
    const designRefs = new Map();
    for (const p of design.parts || []) {
      const base = String(p.id).replace(/[A-Z]$/, (m) => (design.multiUnits && design.multiUnits[p.id] ? '' : m));
      designRefs.set(base, p);
    }
    const bomRefs = new Map(bom.rows.map((r) => [r.ref, r]));

    const onlyBom = [...bomRefs.keys()].filter((r) => !designRefs.has(r));
    const onlyDesign = [...designRefs.keys()].filter((r) => !bomRefs.has(r));
    if (onlyBom.length || onlyDesign.length) {
      add('R003', `BOM 与 design.json 位号不一致。仅 BOM 有：${onlyBom.join(',') || '无'}；仅 design 有：${onlyDesign.join(',') || '无'}`, {
        onlyBom, onlyDesign,
        fix: '删件要清 BOM，加件要进 BOM。重新导出 BOM',
      });
    }

    const lockByRef = new Map((lock && lock.items || []).map((i) => [i.ref, i]));
    const lcscMismatch = [];
    for (const [ref, row] of bomRefs) {
      const dp = designRefs.get(ref);
      if (!dp) continue;
      const dl = dp.lcsc || null;
      const lk = lockByRef.get(ref);
      const lkl = lk && lk.lcsc ? lk.lcsc : null;
      const bomL = row.lcsc ? String(row.lcsc).toUpperCase() : null;
      if (!bomL) continue;
      const vsDesign = dl && String(dl).toUpperCase() !== bomL;
      const vsLock = lkl && String(lkl).toUpperCase() !== bomL;
      if (vsDesign || vsLock) {
        lcscMismatch.push({ ref, bom: row.lcsc, design: dl, lock: lkl });
      }
    }
    if (lcscMismatch.length) {
      add('R004', `${lcscMismatch.length} 个器件料号与设计文件/选型锁不一致：${lcscMismatch.map((x) => `${x.ref}(BOM=${x.bom}${x.design ? `/design=${x.design}` : ''}${x.lock ? `/lock=${x.lock}` : ''})`).join(' ')}`, {
        items: lcscMismatch,
        fix: '以选型锁为准重新出 BOM。料号不一致 = 采购买错料。改了料号要回 pcb-requirements 重跑选型并重新冻结',
      });
    }

    // R005 / R006 需要 PCB 几何
    if (geo) {
      const fpByRef = new Map(geo.footprints.map((f) => [f.ref, f]));
      const sideMismatch = [];
      const coordMismatch = [];
      const dxs = [];
      const dys = [];
      const ox = geo.outline ? geo.outline.x1 : 0;
      const oy = geo.outline ? geo.outline.y1 : 0;
      let compared = 0;
      for (const [ref, row] of bomRefs) {
        const fp = fpByRef.get(ref);
        if (!fp) continue;
        const bs = normSide(row.side);
        if (bs && bs !== fp.layer) {
          sideMismatch.push({ ref, bom: row.side, pcb: fp.layer });
        }
        if (row.x !== null && row.y !== null && fp.rect) {
          compared++;
          // footprint 只有 rect，没有 x/y。用 rect 中心当器件原点。
          const cx = (fp.rect.x1 + fp.rect.x2) / 2;
          const cy = (fp.rect.y1 + fp.rect.y2) / 2;
          const px = mm(cx - ox);
          const py = mm(cy - oy);
          const dx = row.x - px;
          const dy = row.y - py;
          dxs.push(dx);
          dys.push(dy);
          // 逐轴判：只报单轴偏移会漏掉"整轴系统性偏移"这类整体错误
          if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
            coordMismatch.push({ ref, bom: { x: row.x, y: row.y }, pcb: { x: px, y: py }, dx: round(dx, 2), dy: round(dy, 2) });
          }
        }
      }
      // 聚合成一条，避免同类问题刷屏淹没其他 findings
      if (sideMismatch.length) {
        add('R005', `${sideMismatch.length} 个器件贴装面与 PCB 实际不符：${sideMismatch.map((s) => `${s.ref}(BOM=${s.bom}/PCB=${s.pcb})`).join(' ')}`, {
          items: sideMismatch,
          fix: '重新导出 BOM。BOM 是旧版或布局改过没重出',
        });
      }
      if (coordMismatch.length) {
        const med = (a) => {
          if (!a.length) return 0;
          const s = [...a].sort((x, y) => x - y);
          return s[Math.floor(s.length / 2)];
        };
        const mdx = med(dxs);
        const mdy = med(dys);
        // 中位数接近 0 但离散大 = 零星错件；中位数明显偏离 = 整轴系统性偏移
        const axisShift = Math.abs(mdx) > 0.5 || Math.abs(mdy) > 0.5;
        const bx = bom.rows.map((r) => r.x).filter((v) => v !== null);
        const by = bom.rows.map((r) => r.y).filter((v) => v !== null);
        const bomSpan = bx.length && by.length
          ? `BOM 坐标跨度 ${Math.min(...bx).toFixed(1)}~${Math.max(...bx).toFixed(1)} × ${Math.min(...by).toFixed(1)}~${Math.max(...by).toFixed(1)}mm`
          : '';
        const pcbSpan = geo.outline
          ? `PCB 板框 ${mm(geo.outline.x2 - geo.outline.x1)}×${mm(geo.outline.y2 - geo.outline.y1)}mm`
          : '';
        let msg;
        if (axisShift) {
          const axes = [];
          if (Math.abs(mdx) > 0.5) axes.push(`X 轴整体偏移 ${mdx.toFixed(2)}mm`);
          if (Math.abs(mdy) > 0.5) axes.push(`Y 轴整体偏移 ${mdy.toFixed(2)}mm`);
          msg = `${coordMismatch.length}/${compared} 个器件坐标对不上，${axes.join('、')} —— 整轴系统性偏移，不是零星错件。${bomSpan}；${pcbSpan}`;
        } else {
          msg = `${coordMismatch.length}/${compared} 个器件坐标与 PCB 实际不符：${coordMismatch.slice(0, 6).map((c) => `${c.ref}(dx=${c.dx},dy=${c.dy})`).join(' ')}${coordMismatch.length > 6 ? ' …' : ''}`;
        }
        add('R006', msg, {
          items: coordMismatch,
          axisShift,
          medianDx: round(mdx, 3),
          medianDy: round(mdy, 3),
          fix: axisShift
            ? '整轴偏移说明 BOM 是旧版板框的产物（或导出坐标系口径变了）。按当前 design.json 重新导出 BOM，逐个改坐标没有意义'
            : '重新导出 BOM。若 BOM 用绝对坐标而 PCB 用相对板框原点，核对导出设置',
        });
      }
    }
  }

  // ---- R007 文档残留被推翻的机械方案
  if (readme) {
    const lines = readme.split(/\r?\n/);
    lines.forEach((l, i) => {
      for (const p of STALE_MECH_PATTERNS) {
        if (p.re.test(l)) {
          add('R007', `README.md L${i + 1} 仍描述已被推翻的方案：「${l.trim().slice(0, 90)}」`, {
            file: 'README.md', line: i + 1, why: p.why,
            fix: '按当前实际方案重写这句。照旧文档干会重犯概念错',
          });
          break;
        }
      }
    });
  }

  // ---- R008 文档板框尺寸
  if (readme && design && design.board) {
    const bw = mm(design.board.width);
    const bh = mm(design.board.height);
    const re = /(\d+(?:\.\d+)?)\s*[×xX*]\s*(\d+(?:\.\d+)?)\s*mm/g;
    let m;
    const seen = new Set();
    while ((m = re.exec(readme))) {
      const a = Number(m[1]); const b = Number(m[2]);
      const match = (Math.abs(a - bw) < 0.06 && Math.abs(b - bh) < 0.06)
        || (Math.abs(a - bh) < 0.06 && Math.abs(b - bw) < 0.06);
      if (!match && a > 20 && b > 15 && !seen.has(m[0])) {
        seen.add(m[0]);
        add('R008', `README 写板框 ${a}×${b}mm，design.json 是 ${bw}×${bh}mm`, {
          doc: m[0], design: `${bw}×${bh}`,
          fix: '统一口径。文档尺寸与设计文件不一致会让评审和打样看错',
        });
      }
    }
  }

  // ---- R009 / R010 评审图标注
  if (svgs.length) {
    const designRefs = new Set((design && design.parts || []).map((p) => p.id));
    const lockRefs = new Set((lock && lock.items || []).map((i) => i.ref));
    for (const f of svgs) {
      const texts = f.parsed.labels.map((l) => l.text);
      const joined = texts.join(' | ');
      // 图上的位号：按 token 切，只认白名单前缀，避免把 ESP32 / TYPE-C / SOT-23 当位号
      const refsOnSvg = new Set();
      for (const t of texts) {
        for (const tok of t.split(/[\s,;:()（）【】|/]+/)) {
          if (REF_PREFIX.test(tok)) refsOnSvg.add(tok);
        }
      }
      const unknown = [...refsOnSvg].filter((r) => !designRefs.has(r) && !lockRefs.has(r));
      if (unknown.length) {
        add('R009', `${f.rel} 上标注了 design.json/选型锁里不存在的位号：${unknown.join(',')}`, {
          file: f.rel, refs: unknown,
          fix: '图与设计文件不同步。重出评审图',
        });
      }
      const lockMissing = [...lockRefs].filter((r) => !refsOnSvg.has(r));
      if (lockMissing.length) {
        add('R009', `${f.rel} 缺少选型锁里关键件的标注：${lockMissing.join(',')}`, {
          file: f.rel, refs: lockMissing,
          fix: '关键件必须全部在评审图上可辨认',
        });
      }
      // R010 插拔包络标注
      const hasEnvelope = /外伸|包络|插入|出线|手指|开孔/.test(joined);
      if (!hasEnvelope) {
        add('R010', `${f.rel} 没有插拔包络标注（外伸/出线方向/手指空间/外壳开孔）`, {
          file: f.rel,
          fix: '把卡体外伸、线缆出线方向、手指捏取空间、外壳开孔画进评审图。12-04 的图没画，所以没人发现插头插不进',
        });
      }
    }
  }

  // ---- R011 布线完成度
  if (design && design.pcb) {
    const pcb = design.pcb;
    const mode = String(pcb.mode || '');
    const nets = Array.isArray(pcb.nets) ? pcb.nets.length : 0;
    const tracks = Array.isArray(pcb.tracks) ? pcb.tracks.length : 0;
    if (/routed/i.test(mode) && nets > 0) {
      // 粗判：轨道数远小于网络数 = 大面积未布线
      if (tracks < nets * 0.5) {
        add('R011', `design.json 声明 mode=${mode}，但只有 ${tracks} 段铜 / ${nets} 个网络`, {
          tracks, nets,
          fix: '要么补布线，要么把 mode 改成实际状态。不许声明已布线却没布',
        });
      }
    }
  }

  // ---- R012 1:1 纸样
  if (!inventory.paper.length) {
    add('R012', '没有 1:1 纸样文件', {
      fix: '打印 1:1 纸样贴实物/3D 模型比划。这是唯一真正独立于执行者的验证，不许省',
    });
  }

  // ---- R013 frozenWarnings 展示
  if (lock && Array.isArray(lock.frozenWarnings) && lock.frozenWarnings.length) {
    add('R013', `选型锁带 ${lock.frozenWarnings.length} 条冻结警告，必须在评审报告中原样展示`, {
      warnings: lock.frozenWarnings,
      fix: '评审报告必须列出这些警告，不许吞掉',
    });
  }

  // ---- R014 关键件高度来源
  if (lock) {
    for (const it of lock.items || []) {
      if (!it.critical) continue;
      const src = String(it.source || '');
      if (empty(it.height_mm)) {
        add('R014', `${it.ref} 关键件没有 height_mm`, {
          ref: it.ref,
          fix: '从供应商图纸或 3D STEP 取高度。EDA API 和 lcsc-mcp 都拿不到 3D 几何',
        });
      } else if (/estimat|guess|猜|估计/i.test(src) || empty(src)) {
        add('R014', `${it.ref} 高度 ${it.height_mm}mm 的来源是「${src || '未填'}」，不可信`, {
          ref: it.ref, source: src,
          fix: 'source 必须是 datasheet / 3d-step / measured。猜的高度等于没有 Z 向检查',
        });
      }
    }
  }

  // ---- R015 机械门禁未清零 / 未跑过
  if (pkg.mechFindings === null || pkg.mechFindings === undefined) {
    // null ≠ 没问题。可能是没 lock、没几何、或 mech.js 不可用 —— 评审者必须知道
    add('R015', '机械门禁结果缺失：本次评审没有 pcb-layout-rules 的 findings（缺选型锁 / 缺 PCB 几何 / mech.js 不可用）', {
      fix: '先跑 pcb-layout-rules 的 mech.js check 并清零阻断项。没有机械门禁结果就评审，等于只查了文件一致性',
    });
  } else {
    // mech.check() 返回的是对象 {ok, findings, errors, warns}，不是数组。
    // 早期这里写 pkg.mechFindings.length → undefined → falsy，于是"机械门禁有阻断未清零"
    // 这条永远不报，等于带错评审被放行（2026-12-08 测试抓出）。数组形式仍兼容。
    const all = Array.isArray(pkg.mechFindings) ? pkg.mechFindings : (pkg.mechFindings.findings || []);
    const errs = all.filter((f) => f && f.level === 'error');
    if (errs.length) {
      add('R015', `pcb-layout-rules 还有 ${errs.length} 条阻断项未清零：${[...new Set(errs.map((f) => f.code))].join(',')}`, {
        codes: [...new Set(errs.map((f) => f.code))],
        fix: '先回 pcb-layout-rules 修完再评审。带错评审等于给错误背书',
      });
    }
  }

  // ---- R017–R023 原生证据、评审状态机与三文档同步
  if (pkg.native) {
    const n = pkg.native;
    if (!n.current || !n.runDir || !n.manifest) {
      add('R021', '原生执行证据缺失：current.json / runDir / manifest 不完整', { fix: '重新运行 pcb-exec run，并确认 .wishpcb/current.json 指向有效 run' });
    } else {
      const inputHashes = {
        design: pkg.inventory.design[0] ? shaFull(pkg.inventory.design[0].path) : null,
        lock: pkg.inventory.lock[0] ? shaFull(pkg.inventory.lock[0].path) : null,
        bom: pkg.inventory.bom[0] ? shaFull(pkg.inventory.bom[0].path) : null,
        pcbFile: pkg.pcbFile ? shaFull(pkg.pcbFile) : null,
        manifest: n.manifest.evidence ? n.manifest.evidence.sha256 : null,
      };
      const reviewState = require('./review-state');
      for (const stage of ['S3', 'S5']) {
        const rs = reviewState.verify({ project: pkg.root, stage, inputHashes });
        for (const f of rs.findings) findings.push({ ...f, stage });
      }
      for (const f of (n.docsSync && n.docsSync.findings) || []) findings.push(f);

      const exportFile = path.join(n.runDir, 'exec', 'project-export.json');
      if (!fs.existsSync(exportFile)) {
        add('R023', '缺最终工程导出证据 exec/project-export.json', { fix: '运行 pcb-exec 的 project.export 后再交付评审' });
      } else {
        const ex = readJson(exportFile);
        let currentHash = null;
        try { currentHash = require('../../pcb-exec/scripts/lib/evidence').hashTree(pkg.root).sha256; } catch (e) { currentHash = null; }
        if (currentHash && ex.sourceSha256 && ex.sourceSha256 !== currentHash) {
          add('R023', '最终导出哈希与当前工程不一致，交付包已陈旧', { fix: '重新导出工程并同步交付包' });
        }
      }
    }
  }

  return findings;
}

// ---------------------------------------------------------------- 无证据清单
/**
 * 本地拿不到证据、必须人工或客户端验证的项。
 * 这份清单是评审层的核心产出之一 —— 12-04 最大的问题不是检查器报错，
 * 是检查器"没报错"被当成了"没问题"。
 */
function noLocalEvidence(pkg) {
  const items = [
    {
      topic: '真实 courtyard / 本体高度',
      why: 'XY 本体轮廓自 P3.11 起可权威取得（元件外形层 COMPONENT_SHAPE=48，见 exec/mech-measurements.json）；但系统库 courtyardBBox 仍返回 null，且 Z 向本体高度无接口（IPCB_PrimitiveComponent 无尺寸 getter，ILIB_3DModelItem 零几何字段）',
      verify: '在客户端打开封装属性看 courtyard / 用 3D 模型核对高度；Z 向限高仍以供应商图纸为准',
    },
    {
      topic: '时钟源→汇路径长度与参考平面完整性',
      why: 'PCB_Net.getNetLength 只是该 net 全部铜段总长（实测 CLK 220.68mil，而实际路径 70.68mil），是上界不是实测；源→汇权威长度需工程已配置焊盘对组（getAllPadPairGroups 实测为空，建组是写操作）；叠层可权威读，但走线正下方是否被地平面完整覆盖需几何求交，未实现',
      verify: '在客户端配置焊盘对组后读最短导线长度，或人工实测时钟路径；叠层 + 覆铜视图人工核对参考平面完整性',
    },
    {
      topic: '电源回路面积 / 反馈路径 / 去耦走线距离',
      why: '客户端没有回路面积接口（doc api --search 回路 total 0），回路面积需要真实电流回路拓扑（去/回路径配对）；反馈长度同样只有铜段总长上界；焊盘中心距 ≤ 实际走线长度、也 ≠ 边缘距，接受它当达标就是放宽',
      verify: '人工按功率回路拓扑核算回路面积与反馈路径，实测去耦电容到电源引脚的走线距离',
    },
    {
      topic: '3D 干涉与器件高度',
      why: 'lib_3DModel.get() 只返回 libraryType/uuid/name/classification，零几何字段；lcsc-mcp 也没有 3D 尺寸',
      verify: '供应商 3D STEP 导入客户端做干涉检查，或 1:1 纸样贴实物比划',
    },
    {
      topic: '外壳开孔与手指空间',
      why: '外壳图不在工程里，本地无法判断接口能否露出、手指能否伸进',
      verify: '拿外壳 3D/开孔图与 1:1 纸样叠合比对',
    },
    {
      topic: '沉板连接器卡槽深度',
      why: 'C2906290 的 P.C.B. EDGE ↔ PRODUCT EDGE 两条线只能从供应商图纸读，API 不给',
      verify: '看供应商机械图，确认信号焊盘排→板边 5.70mm、唇口外伸 0.80mm',
    },
    {
      topic: '焊接与装配顺序',
      why: '本地无法验证"先装 A 才能焊 B"在实际产线上是否可行',
      verify: '写出装配步骤，让焊接师傅或 SMT 工程师过一遍',
    },
    {
      topic: '电气 DRC（铜间距/线宽/未布线）',
      why: '本 skill 只读文件，不跑 EDA 的 DRC；且叠层配置缺失时铺铜和阻抗都算不了',
      verify: '在客户端跑 DRC 并保存叠层配置',
    },
    {
      topic: '天线净空与射频性能',
      why: '净空区是否够只能靠实测驻波/吞吐，本地几何检查只能保证没放件',
      verify: '整机射频测试',
    },
  ];
  if (!pkg.geoAvailable) {
    items.unshift({
      topic: 'PCB 几何完全没读到',
      why: '找不到 .epcb2 或 pcb-layout-rules 的 mech.js 不可用 —— 本次评审没有任何几何证据',
      verify: '先确认 --project 指向含 pcb/*.epcb2 的目录，或设 PCB_LAYOUT_RULES_SCRIPTS',
    });
  }
  return items;
}

// ---------------------------------------------------------------- 报告
function renderMarkdown(pkg, findings, noEv) {
  const L = [];
  const errs = findings.filter((f) => f.level === 'error');
  const warns = findings.filter((f) => f.level === 'warn');
  L.push('# PCB 交付评审报告');
  L.push('');
  L.push(`- 生成时间：${pkg.generatedAt}`);
  L.push(`- 工程根目录：\`${pkg.root}\``);
  if (pkg.deliverDir) L.push(`- 交付包：\`${pkg.deliverDir}\``);
  L.push(`- PCB 几何：${pkg.geoAvailable ? `\`${pkg.pcbFile}\`（${pkg.geo.footprints.length} 器件 / ${pkg.geo.pads.length} 焊盘）` : '**未读到**'}`);
  L.push('');
  L.push(`## 结论：${errs.length ? `**不可交付**（${errs.length} 条阻断 / ${warns.length} 条警告）` : `可进入人工复核（${warns.length} 条警告）`}`);
  L.push('');
  L.push('> 确定性检查只报"文件之间对不上"。判定权在无继承上下文的评审者，');
  L.push('> 本报告的 findings 是给评审者的证据，不是最终结论。');
  L.push('');

  if (errs.length) {
    L.push('## 阻断项');
    L.push('');
    for (const f of errs) {
      L.push(`### ${f.code} — ${RULES[f.code].text}`);
      L.push('');
      L.push(f.msg);
      if (f.why) L.push('');
      if (f.why) L.push(`**为什么这是错的**：${f.why}`);
      if (f.fix) { L.push(''); L.push(`**修法**：${f.fix}`); }
      L.push('');
    }
  }
  if (warns.length) {
    L.push('## 警告');
    L.push('');
    for (const f of warns) {
      L.push(`### ${f.code} — ${RULES[f.code].text}`);
      L.push('');
      L.push(f.msg);
      if (f.fix) { L.push(''); L.push(`**修法**：${f.fix}`); }
      L.push('');
    }
  }
  if (!findings.length) {
    L.push('## 确定性检查');
    L.push('');
    L.push('跨交付物一致性检查全部通过。**这不等于可以打样** —— 见下方"本地无证据"清单。');
    L.push('');
  }

  L.push('## 本地无证据、必须人工验证');
  L.push('');
  L.push('**这一节不许跳过。** 12-04 的教训不是检查器报错，是检查器"没报错"被当成了"没问题"。');
  L.push('');
  for (const it of noEv) {
    L.push(`### ${it.topic}`);
    L.push('');
    L.push(`- **为什么本地判不了**：${it.why}`);
    L.push(`- **怎么验**：${it.verify}`);
    L.push('');
  }

  if (pkg.lock && Array.isArray(pkg.lock.frozenWarnings) && pkg.lock.frozenWarnings.length) {
    L.push('## 选型锁冻结警告（原样展示）');
    L.push('');
    for (const w of pkg.lock.frozenWarnings) L.push(`- ${typeof w === 'string' ? w : JSON.stringify(w)}`);
    L.push('');
  }
  if (pkg.lock && Array.isArray(pkg.lock.openQuestions) && pkg.lock.openQuestions.length) {
    L.push('## 选型未决问题（原样展示）');
    L.push('');
    for (const q of pkg.lock.openQuestions) L.push(`- ${typeof q === 'string' ? q : JSON.stringify(q)}`);
    L.push('');
  }

  L.push('## 交付物清单');
  L.push('');
  L.push('| 类别 | 文件 | 大小 | 修改时间 | 指纹 |');
  L.push('|---|---|---|---|---|');
  for (const [k, list] of Object.entries(pkg.inventory)) {
    for (const f of list) L.push(`| ${k} | \`${f.rel}\` | ${f.size} | ${f.mtimeStr} | ${f.sha} |`);
  }
  L.push('');

  L.push('## 硬规则');
  L.push('');
  L.push('1. **阻断项清零之前不许打样。**');
  L.push('2. **1:1 纸样必须真打印出来比划。** SVG 给了不算数。');
  L.push('3. **"本地无证据"清单里的每一项都要有人签字确认。**');
  L.push('4. **评审者必须无继承上下文。** 自己写的设计自己评审 = 假绿，这正是 12-04 错 8 轮的机制。');
  L.push('');
  return L.join('\n');
}

// ---------------------------------------------------------------- CLI
function main() {
  const cmd = process.argv[2];

  if (cmd === 'rules') {
    console.log('代码  级别    检查项');
    for (const [c, r] of Object.entries(RULES)) console.log(`${c}  ${r.level.padEnd(7)} ${r.text}`);
    return 0;
  }
  if (cmd === 'explain') {
    const code = process.argv[3];
    if (!RULES[code]) { console.error(`未知检查项 ${code}。可用：${Object.keys(RULES).join(' ')}`); return 2; }
    console.log(`${code} — ${RULES[code].text}（${RULES[code].level}）`);
    console.log('');
    console.log(EXPLAIN[code] || '');
    return 0;
  }

  if (cmd === 'collect' || cmd === 'verify' || cmd === 'report') {
    const project = arg('project');
    if (!project) { console.error('需要 --project <工程目录>'); return 2; }
    const deliver = arg('deliver');
    const out = arg('out');

    const pkg = collect({ project, deliver, native: has('native') });

    // 机械门禁结果（可选）。字段恒定存在，缺证据时为 null —— 评审者要能看出"没跑过"
    const mech = loadMech();
    pkg.mechFindings = null;
    if (mech && pkg.geo && pkg.lock) {
      try { pkg.mechFindings = mech.check({ geo: pkg.geo, lock: pkg.lock, layout: null }); } catch (e) { pkg.mechFindings = null; }
    }

    const findings = verify(pkg);
    const noEv = noLocalEvidence(pkg);

    if (cmd === 'collect') {
      const payload = {
        schema: SCHEMA,
        generatedAt: pkg.generatedAt,
        root: pkg.root,
        deliverDir: pkg.deliverDir,
        pcbFile: pkg.pcbFile,
        geoAvailable: pkg.geoAvailable,
        inventory: pkg.inventory,
        deliverInventory: pkg.deliverInventory,
        geometry: pkg.geo ? {
          outline: pkg.geo.outline,
          footprints: pkg.geo.footprints.map((f) => ({ ref: f.ref, layer: f.layer, rect: f.rect, padCount: f.padCount, hasThru: f.hasThru })),
          padCount: pkg.geo.pads.length,
        } : null,
        design: pkg.design ? {
          name: pkg.design.name,
          board: pkg.design.board,
          parts: (pkg.design.parts || []).map((p) => ({ id: p.id, lcsc: p.lcsc, value: p.value, ic: p.ic })),
          pcbMode: pkg.design.pcb && pkg.design.pcb.mode,
          trackCount: pkg.design.pcb && Array.isArray(pkg.design.pcb.tracks) ? pkg.design.pcb.tracks.length : 0,
          netCount: pkg.design.pcb && Array.isArray(pkg.design.pcb.nets) ? pkg.design.pcb.nets.length : 0,
        } : null,
        lock: pkg.lock,
        req: pkg.req,
        bom: pkg.bom,
        readme: pkg.readme,
        svgLabels: pkg.svgs.map((f) => ({ rel: f.rel, viewBox: f.parsed.viewBox, labels: f.parsed.labels })),
        mechFindings: pkg.mechFindings,
        native: pkg.native ? {
          current: pkg.native.current,
          runDir: pkg.native.runDir,
          manifestPath: pkg.native.manifestPath,
          manifestStatus: pkg.native.manifest ? pkg.native.manifest.status : null,
          docsSync: pkg.native.docsSync,
        } : null,
        deterministicFindings: findings,
        noLocalEvidence: noEv,
      };
      const s = JSON.stringify(payload, null, 1);
      if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, `${s}\n`, 'utf8'); console.log(`评审包已写入 ${out}`); }
      else console.log(s);
      return 0;
    }

    if (cmd === 'verify') {
      const errs = findings.filter((f) => f.level === 'error');
      const warns = findings.filter((f) => f.level === 'warn');
      if (has('json')) { console.log(JSON.stringify({ findings, noLocalEvidence: noEv }, null, 1)); return errs.length ? 1 : 0; }
      console.log(`跨交付物一致性：${errs.length} 阻断 / ${warns.length} 警告`);
      console.log('');
      for (const f of findings) {
        console.log(`${f.level === 'error' ? '✗' : '!'} ${f.code}  ${f.msg}`);
        if (f.fix) console.log(`    修法：${f.fix}`);
      }
      if (!findings.length) console.log('全部通过。注意：这不等于可以打样 —— 还有本地无证据清单。');
      console.log('');
      console.log(`本地无证据、必须人工验证：${noEv.length} 项（report 命令会展开）`);
      return errs.length ? 1 : 0;
    }

    if (cmd === 'report') {
      if (!out) { console.error('需要 --out <报告.md>'); return 2; }
      const md = renderMarkdown(pkg, findings, noEv);
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, md, 'utf8');
      const errs = findings.filter((f) => f.level === 'error');
      console.log(`报告已写入 ${out}`);
      console.log(`${errs.length} 阻断 / ${findings.length - errs.length} 警告 / ${noEv.length} 项待人工验证`);
      return errs.length ? 1 : 0;
    }
  }

  console.error('用法：');
  console.error('  node review.js rules');
  console.error('  node review.js explain R007');
  console.error('  node review.js collect --project <dir> [--deliver <dir>] [--out pkg.json]');
  console.error('  node review.js verify  --project <dir> [--deliver <dir>] [--json]');
  console.error('  node review.js report  --project <dir> [--deliver <dir>] --out <report.md>');
  return 2;
}

module.exports = { RULES, EXPLAIN, SCHEMA, collect, verify, noLocalEvidence, parseBom, parseSvgLabels, findPcbFile };

if (require.main === module) process.exit(main());
