'use strict';
/**
 * flow.js — PCB 流程薄编排层。
 *
 * 只做两件事：
 *   1. 阶段判断：现在停在哪一阶段，下一步该谁上。
 *   2. 交接物完整性：进下一阶段需要的产物在不在、是不是比上游旧、有没有跳阶段。
 *
 * 明确不做：
 *   - 不含任何领域规则。需求必填、选型阻断、机械干涉、跨交付物一致性，全部由
 *     pcb-requirements / pcb-layout-rules / pcb-design-review 判定。
 *     本脚本只读它们的 exit code 和 --json 输出，不复制一行判据。
 *   - 不写工程目录。不 freeze、不改坐标、不出图。
 *   - 不给"可以打样"的结论。
 *
 * 为什么需要：三层 skill 各自都合格，但没有任何一层负责"顺序"。
 * 12-04 的项目是直接跳到布局的 —— 没有冻结的选型锁就开始排件，
 * 尺寸基准是空的，机械门禁跑出来的"通过"没有任何意义。
 */

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

// ---------------------------------------------------------------- 阶段定义
const STAGES = [
  {
    id: 'S1',
    name: '需求采集',
    owner: 'pcb-requirements',
    entry: '无（项目起点）',
    exit: 'req.json 存在且 req.js check exit 0；启用布局层时 constraints.json 通过 check',
    handoff: ['req.json', 'constraints.json（L0 冻结约束，人确认）'],
    confirm: '需求摘要 + L0 冻结约束清单必须由用户回"可以"才能进 S2。不许 Agent 自己确认 —— 人只在这里参与',
  },
  {
    id: 'S2',
    name: '选型冻结',
    owner: 'pcb-requirements',
    entry: 'S1 通过',
    exit: 'selection.lock.json 存在、select.js check exit 0 且 frozen=true',
    handoff: ['selection.lock.json'],
    confirm: '无人工确认点。库存/价格/尺寸来源由 select.js 门禁自动判；关键件尺寸必须来自图纸/STEP，缺了直接报阻断',
  },
  {
    id: 'S3',
    name: '原理图与布局',
    owner: 'easyeda-eprj3',
    entry: 'S2 通过（锁已冻结）',
    exit: 'design.json 与 pcb/*.epcb2 存在',
    handoff: ['design.json', 'pcb/*.epcb2'],
    confirm: '本层不判电气与几何质量，交给 easyeda-eprj3 自己的门禁',
  },
  {
    id: 'S3.5',
    name: '布局候选与评分',
    owner: 'pcb-placement',
    entry: 'S3 产物齐 + constraints.json 通过',
    exit: 'placement.js score exit 0 且 ranking 非空（至少一个 L0 全过的候选）',
    handoff: ['constraints.json', 'pcb-dump.json', 'layout/score.json'],
    confirm: '无人工确认点。L0 违反的候选由 placement.js 直接作废并报告，不许为过门禁放宽 L0',
  },
  {
    id: 'S4',
    name: '机械门禁',
    owner: 'pcb-layout-rules',
    entry: 'S3.5 通过（布局候选已评分）+ 锁已冻结',
    exit: 'mech.js check exit 0（阻断项清零）',
    handoff: ['mech findings = 0 error'],
    confirm: '无人工确认点。放宽 L0 约束不再问人 —— 违反就判候选作废并报告；确实要改产品定义才回 S1',
  },
  {
    id: 'S5',
    name: '交付评审',
    owner: 'pcb-design-review',
    entry: 'S4 通过',
    exit: 'review.js verify exit 0，且 report.md / pkg.json 已产出',
    handoff: ['review.md', 'pkg.json'],
    confirm: '评审者必须无继承上下文（fresh sub-agent 读 pkg.json）。自己评自己 = 假绿',
  },
  {
    id: 'S6',
    name: '纸样与打样决定',
    owner: '人工',
    entry: 'S5 通过',
    exit: '1:1 纸样真打印并贴实物比划；"本地无证据"清单逐项签字',
    handoff: ['1:1 纸样', '人工签字'],
    confirm: '打样决定权在用户。本脚本永远不说"可以打样"',
  },
];

// ---------------------------------------------------------------- 规则表（只管交接与顺序）
const RULES = {
  F001: { level: 'error', stage: 'S1', text: '缺 req.json —— 需求从未采集' },
  F002: { level: 'error', stage: 'S1', text: 'req.js check 未通过（必填缺失）' },
  F003: { level: 'error', stage: 'S2', text: '缺 selection.lock.json —— 选型未做' },
  F004: { level: 'error', stage: 'S2', text: 'select.js check 未通过，或选型锁未冻结' },
  F005: { level: 'error', stage: 'S2', text: 'req.json 比选型锁新 —— 需求在冻结之后被改过' },
  F006: { level: 'error', stage: 'S3', text: '缺 design.json' },
  F007: { level: 'error', stage: 'S3', text: '缺 PCB 几何（pcb/*.epcb2）' },
  F008: { level: 'error', stage: 'S3', text: 'design.json 比 PCB 新 —— 设计改了没重建 PCB' },
  F009: { level: 'warn', stage: 'S3', text: '选型锁比 PCB 新 —— 布局可能基于旧尺寸（--strict 升为阻断）' },
  F010: { level: 'error', stage: 'S4', text: 'mech.js check 未通过（机械阻断项未清零）' },
  F011: { level: 'error', stage: 'S5', text: 'review.js verify 未通过（跨交付物不一致）' },
  F012: { level: 'error', stage: 'S2', text: '跳阶段：已有布局产物，但上游门禁从未通过' },
  F013: { level: 'error', stage: '-', text: '上游 skill 脚本不可用 —— 无法判定，按未通过处理' },
  F014: { level: 'warn', stage: 'S5', text: '缺评审报告 / 评审包 / 1:1 纸样（人工项，本层只能看文件在不在）' },
  F015: { level: 'warn', stage: 'S6', text: '未指定交付包目录（--deliver），交付包完整性未检查' },
  F016: { level: 'warn', stage: '-', text: '同名交接物有多份 —— 本层取最浅一份，版本一致性由 pcb-design-review 的 R001 判定' },
  F017: { level: 'error', stage: 'S1', text: '缺 constraints.json 或 constraints check 未通过（L0 冻结约束未定义/未人确认）' },
  F018: { level: 'error', stage: 'S3.5', text: '缺布局候选评分产物（pcb-dump.json / layout/score.json）或 score 未通过' },
  F019: { level: 'warn', stage: 'S3.5', text: '有布线失败记录但没有 proposals.json —— 布线反馈没有回流到布局' },
  F020: { level: 'error', stage: 'S3.5', text: 'constraints.json 比 layout/score.json 新 —— 约束改了没重算候选' },
};

const EXPLAIN = {
  F001: '没有 req.json 说明非电气需求（怎么用/装不装壳/谁焊/回流几面/插拔方向与外伸）从未被采集。12-04 返工 8 轮的根因就在这。回 pcb-requirements 跑 req.js template + check。',
  F002: 'req.js check exit 1 = 必填缺失。把追问清单一次性全发给用户，不要串行追问。',
  F003: '没有选型锁就没有尺寸基准。机械门禁的 Z 向、插拔包络、沉板结构全部依赖锁里的 body_mm/height_mm/overhang_mm。',
  F004: 'check 未过（阻断项）或 frozen=false 都不许进布局。选型错误的成本不能在布局阶段转嫁。',
  F005: '需求文件比锁新，说明需求在选型冻结之后被改过 —— 锁里的尺寸/板厚/回流面可能已经失效。重跑 select.js check + freeze。',
  F006: 'design.json 是 easyeda-eprj3 的产物，评审层的 BOM/料号/坐标比对都以它为基准。',
  F007: '.eprj3 只是清单，几何在 pcb/*.epcb2。没有几何，机械门禁和评审都是空转。',
  F008: 'design.json 比 PCB 新 = 设计改了没重建 PCB。回 easyeda-eprj3 重建。',
  F009: '锁比 PCB 新 = 选型在布局之后动过。时序上不能证明布局用了新尺寸。权威判定是 mech.js 的 M010（锁与 PCB 一致性）；本条只提示时序，--strict 下升为阻断。',
  F010: '机械阻断项未清零就不许进评审 —— 带错评审等于给错误背书。逐条按 finding 的 fix 修：改布局回 easyeda-eprj3，改约束回 pcb-requirements。',
  F011: '跨交付物对不上（BOM/料号/贴装面/坐标/文档残留/版本漂移）。不许改文档口径去凑 PCB，按当前 design.json 重新导出。',
  F012: '下游产物已经存在，但上游门禁从未通过 —— 这是跳阶段，不是"已经做完了"。先补上游再继续，否则后面的"通过"没有意义。',
  F013: '找不到上游 skill 的脚本时，本层一律按未通过处理，绝不当成通过。设 PCB_REQUIREMENTS_SCRIPTS / PCB_LAYOUT_RULES_SCRIPTS / PCB_DESIGN_REVIEW_SCRIPTS。',
  F014: '评审报告、评审包、1:1 纸样是 S5/S6 的产物。文件存在不等于做过 —— 纸样必须真打印贴实物比划，这项只能人工签字。',
  F015: '没给 --deliver 就不检查交付包。12-04 的错图就是活在交付包里的。',
  F016: '同一份交接物有多个副本时，本层按最浅路径取一份。内容是否一致由 pcb-design-review 的 R001 判，本层不重复这条规则。',
  F017: '没有 constraints.json 就没有"哪些器件不能动"的定义 —— 屏接口必须在正面、气体传感器必须在背面、按键在板边、Type-C 开口对外这类约束如果只是需求里的自然语言，布局阶段根本判不了。跑 pcb-placement 的 constraints derive 生成草案，逐条结构化，再由人确认（confirmed_by）。启用方式：加 --placement，或工程里已经存在 constraints.json。',
  F018: '布局只有一份坐标集时，没有候选也没有择优，布线失败就只能死磕布线器参数。12-10 那块板七轮全量重布、布局零次调整就是这么来的。需要 pcb-dump.json（客户端读出的权威铜皮）与 layout/score.json（候选评分排名）。',
  F019: '布线失败后必须先跑 pcb-placement 的 propose，把失败翻译成布局修改提案，再考虑调布线器参数。没有 proposals.json 说明这一步被跳过了 —— 但也要注意 propose 可能给出"失败归因不在布局"（P000/P002/P003），那也是结论。',
  F020: '约束比候选新 = 改过 L0 却没重新生成与评分候选。回 pcb-placement 重跑 candidates + score。',
};

// ---------------------------------------------------------------- 工具
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : null;
}
function has(name) { return process.argv.includes(`--${name}`); }
function readJson(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  return JSON.parse(s);
}
function mtime(p) { return fs.statSync(p).mtimeMs; }
function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 归档/临时目录：一律不参与产物探测。
 * 12-08 实测：本工程有 27 份 .epcb2，同深度时字母序把 _archive_2layer 排在 deliver_v3 前面，
 * 于是 F008 拿归档件跟 design.json 比时间，报出"设计改了没重建 PCB"的假阳性。
 */
const SKIP_DIR = /^(\.git|\.claude|\.codex|\.cursor|\.agents|\.gemini|\.trae|\.windsurf|\.roo|\.cline|\.continue|\.kiro|\.goose|\.openclaw|node_modules|\.workbuddy|_?archive.*|_?trash|backup.*|old.*|tmp|temp)$/i;

/** 各家 Agent 的用户级配置目录名（HOME 下）。探测顺序即优先级。 */
const AGENT_DIRS = [
  '.claude', '.codex', '.cursor', '.agents', '.gemini',
  '.workbuddy', '.config/opencode', '.trae', '.windsurf', '.openclaw',
];

/** 浅层扫描工程目录里的产物。跳过 .git / node_modules / 归档与临时目录。 */
function scan(root, re, maxDepth = 3) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > maxDepth) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isFile() && re.test(e.name)) out.push(p);
      else if (e.isDirectory() && !SKIP_DIR.test(e.name)) walk(p, depth + 1);
    }
  };
  walk(root, 0);
  const depthOf = (p) => path.relative(root, p).split(/[\\/]/).length;
  return out.sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
}

/**
 * 选权威一份。优先级：
 *   1) 落在 --deliver 里的（用户显式指定的交付包，最权威）
 *   2) 路径最浅的（根目录 > 交付包 > work/ 试验目录）
 *   3) 同深度取 mtime 最新
 * 归档目录已在 scan 层排除，不会进候选。
 */
function pickBest(list, { root, deliver } = {}) {
  if (!list || !list.length) return null;
  const inDeliver = (p) => !!deliver && (p === deliver || p.startsWith(deliver + path.sep));
  const depthOf = (p) => path.relative(root, p).split(/[\\/]/).length;
  const t = (p) => { try { return fs.statSync(p).mtimeMs; } catch (e) { return 0; } };
  return [...list].sort((a, b) =>
    (inDeliver(b) ? 1 : 0) - (inDeliver(a) ? 1 : 0) ||
    depthOf(a) - depthOf(b) ||
    t(b) - t(a) ||
    a.localeCompare(b)
  )[0];
}
function pick(list) { return list.length ? list[0] : null; }

// ---------------------------------------------------------------- 上游脚本调用
/**
 * 定位上游脚本。
 * 显式给了环境变量就只用它，不回退 —— 否则用户指定的实现会被静默换成默认的，
 * 而且 F013「脚本不可用按未通过处理」永远触发不了（12-08 实测：设了不存在的路径仍跑默认脚本）。
 */
function scriptPath(envName, skill, file) {
  if (process.env[envName]) {
    const p = path.join(process.env[envName], file);
    try { if (fs.existsSync(p)) return path.resolve(p); } catch (e) { /* 落到下面 */ }
    return null;
  }
  const cands = [];
  // 同级目录优先：四个 pcb-* skill 在任何 Agent 的 skills 根下都是兄弟。
  // 自己旁边找得到就用自己这份 —— 装在 ~/.claude/skills 也成立，不写死单一宿主。
  cands.push(path.join(__dirname, '..', '..', skill, 'scripts', file));
  const home = process.env.HOME || process.env.USERPROFILE || '';
  // 兜底探测：只被单独拷走、或想复用别的 Agent 目录里那份时用。
  for (const d of AGENT_DIRS) {
    if (home) cands.push(path.join(home, d, 'skills', skill, 'scripts', file));
  }
  for (const c of cands) {
    try { if (fs.existsSync(c)) return path.resolve(c); } catch (e) { /* 试下一个 */ }
  }
  return null;
}

/** 跑上游门禁，只取 exit code 与 --json 输出。不解释、不改写判据。 */
function runGate(script, args) {
  if (!script) return { available: false, code: null, json: null, stderr: '脚本不可用' };
  let r;
  try {
    r = cp.spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    return { available: false, code: null, json: null, stderr: e.message };
  }
  let json = null;
  try { json = JSON.parse(r.stdout || ''); } catch (e) { json = null; }
  return {
    available: true,
    code: r.status,
    json,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    script,
    args,
  };
}

// ---------------------------------------------------------------- 状态评估
function status(opts) {
  const root = path.resolve(opts.project || '.');
  const deliver = opts.deliver ? path.resolve(opts.deliver) : null;
  const strict = !!opts.strict;
  const rel = (p) => (p ? path.relative(root, p).replace(/\\/g, '/') : '<无>');

  const findings = [];
  const add = (code, msg, extra = {}) => {
    let level = RULES[code].level;
    if (strict && code === 'F009') level = 'error';
    findings.push({ code, level, stage: RULES[code].stage, msg, ...extra });
  };

  if (!fs.existsSync(root)) {
    return { root, ok: false, stage: 'S1', findings: [{ code: 'F001', level: 'error', stage: 'S1', msg: `工程目录不存在：${root}` }], artifacts: {}, gates: {} };
  }

  const scripts = {
    req: scriptPath('PCB_REQUIREMENTS_SCRIPTS', 'pcb-requirements', 'req.js'),
    select: scriptPath('PCB_REQUIREMENTS_SCRIPTS', 'pcb-requirements', 'select.js'),
    mech: scriptPath('PCB_LAYOUT_RULES_SCRIPTS', 'pcb-layout-rules', 'mech.js'),
    review: scriptPath('PCB_DESIGN_REVIEW_SCRIPTS', 'pcb-design-review', 'review.js'),
    // 布局候选层。可用性只在启用时检查，避免给老工程添噪音。
    placement: scriptPath('PCB_PLACEMENT_SCRIPTS', 'pcb-placement', 'placement.js'),
  };

  // ---- 产物探测
  const pickOpts = { root, deliver };
  const art = {
    req: pickBest(scan(root, /^req\.json$/i), pickOpts),
    lock: pickBest(scan(root, /^selection\.lock\.json$/i), pickOpts),
    design: pickBest(scan(root, /^design\.json$/i), pickOpts),
    pcb: pickBest(scan(root, /\.epcb2$/i), pickOpts),
    bom: pickBest(scan(root, /^BOM\.csv$/i), pickOpts),
    report: pickBest(scan(root, /^(review|评审).*\.md$/i), pickOpts),
    pkg: pickBest(scan(root, /^pkg\.json$/i), pickOpts),
    paper: pickBest(scan(root, /纸样|paper|1to1.*\.(svg|pdf|png)$/i), pickOpts),
    constraints: pickBest(scan(root, /^constraints\.json$/i), pickOpts),
    dump: pickBest(scan(root, /^pcb-dump.*\.json$/i), pickOpts),
    score: pickBest(scan(root, /^score\.json$/i), pickOpts),
    proposals: pickBest(scan(root, /^proposals\.json$/i), pickOpts),
    fails: pickBest(scan(root, /^(route-)?fails.*\.(txt|log)$/i), pickOpts),
  };
  const dupes = {};
  for (const [k, re] of Object.entries({
    req: /^req\.json$/i, lock: /^selection\.lock\.json$/i, design: /^design\.json$/i,
    pcb: /\.epcb2$/i,
  })) {
    const all = scan(root, re);
    if (all.length > 1) dupes[k] = all.map((p) => path.relative(root, p).replace(/\\/g, '/'));
  }
  for (const [k, list] of Object.entries(dupes)) {
    const chosen = path.relative(root, art[k]).replace(/\\/g, '/');
    const shown = list.length > 6 ? `${list.slice(0, 6).join(' / ')} / …等共 ${list.length} 份` : list.join(' / ');
    add('F016', `${k} 有 ${list.length} 份副本，本层取 ${chosen}：${shown}`, { files: list, chosen });
  }

  // ---- 门禁（只在入口条件满足时才跑，避免下游噪音）
  const gates = {};
  if (art.req) gates.req = runGate(scripts.req, ['check', '--req', art.req, '--json']);
  if (art.lock) gates.select = runGate(scripts.select, ['check', '--lock', art.lock, '--json']);

  let lockObj = null;
  if (art.lock) { try { lockObj = readJson(art.lock); } catch (e) { lockObj = null; } }
  const frozen = !!(lockObj && lockObj.frozen === true);

  const pcb = art.pcb;
  // S4 的入口条件必须包含 S1/S2 真的通过。
  // 12-08 实测：假锁 {"frozen":true,"items":[]} 能过 frozen 判定，于是 S4/S5 被放行，
  // 一边报 F012"上游从未通过、后面的通过没有基准"，一边自己给出了 F011 评审结论 —— 自相矛盾。
  const upstreamOk =
    !!(gates.req && gates.req.available && gates.req.code === 0) &&
    !!(gates.select && gates.select.available && gates.select.code === 0) &&
    frozen;

  // ---- 布局候选层（S3.5）
  // 启用判据：显式 --placement，或工程里已经有 constraints.json / score.json。
  // 没启用时只给一条 warn，不给老工程添阻断 —— 但一旦启用就必须是阻断。
  const placementOn = !!opts.placement || !!art.constraints || !!art.score;
  let constraintsOk = false;
  let scoreOk = false;
  if (placementOn) {
    if (art.constraints && scripts.placement) {
      gates.constraints = runGate(scripts.placement, ['constraints', 'check', '--constraints', art.constraints, '--json']);
      constraintsOk = !!(gates.constraints.available && gates.constraints.code === 0);
    }
    if (art.score && art.dump && art.constraints && scripts.placement) {
      gates.score = runGate(scripts.placement, [
        'score', '--dir', path.dirname(art.score), '--dump', art.dump,
        '--constraints', art.constraints, '--no-write', '--json',
      ]);
      scoreOk = !!(gates.score.available && gates.score.code === 0);
    }
  }
  const placementOk = !placementOn || (constraintsOk && scoreOk);

  if (pcb && art.lock && upstreamOk && placementOk) {
    gates.mech = runGate(scripts.mech, ['check', '--pcb', pcb, '--lock', art.lock, '--json']);
  }
  const mechOk = !!(gates.mech && gates.mech.available && gates.mech.code === 0);
  if (mechOk) {
    const args = ['verify', '--project', root, '--json'];
    if (deliver) args.splice(3, 0, '--deliver', deliver);
    gates.review = runGate(scripts.review, args);
  }

  // ---- 脚本可用性（布局层只在启用时才查，避免给老工程添噪音）
  for (const [k, s] of Object.entries(scripts)) {
    if (k === 'placement') continue;
    if (!s) add('F013', `上游脚本 ${k}.js 不可用，相关阶段无法判定（按未通过处理）`, { script: k });
  }

  // ---- S1
  const reqOk = !!(gates.req && gates.req.available && gates.req.code === 0);
  if (!art.req) add('F001', '工程里没有 req.json', { fix: 'node req.js template --out req.json，填完跑 check' });
  else if (!reqOk) {
    const miss = gates.req && gates.req.json && Array.isArray(gates.req.json.missing)
      ? gates.req.json.missing.map((m) => m.key).join(', ')
      : '';
    add('F002', `req.js check 未通过${miss ? `，必填缺失：${miss}` : ''}`, {
      fix: '把追问清单一次性发给用户，补齐后重跑 check',
    });
  }

  // ---- S2
  const selectOk = !!(gates.select && gates.select.available && gates.select.code === 0);
  if (!art.lock) add('F003', '工程里没有 selection.lock.json', { fix: 'node select.js init --req req.json --out selection.lock.json' });
  else if (!selectOk || !frozen) {
    const errs = gates.select && gates.select.json && Array.isArray(gates.select.json.errs) ? gates.select.json.errs : [];
    add('F004', !selectOk
      ? `select.js check 未通过（${errs.length} 条阻断）${errs.length ? `：${errs.slice(0, 3).join('；')}` : ''}`
      : '选型锁检查通过但未冻结（frozen=false）', {
      fix: '阻断项清零后跑 node select.js freeze --lock selection.lock.json',
    });
  }
  if (art.req && art.lock && mtime(art.req) > mtime(art.lock) + 1000) {
    add('F005', `req.json(${fmtTime(mtime(art.req))}) 比 selection.lock.json(${fmtTime(mtime(art.lock))}) 新`, {
      fix: '需求在冻结后被改过。重跑 select.js check + freeze 确认锁仍成立',
    });
  }

  // ---- S1 约束（布局层的地基）
  if (!placementOn) {
    add('F017', '布局候选层未启用：工程里没有 constraints.json，也没加 --placement', {
      level: 'warn',
      fix: '新工程应该启用：node placement.js constraints derive --req req.json --out constraints.json，逐条结构化并由人确认',
    });
  } else if (!art.constraints) {
    add('F017', '启用布局层但工程里没有 constraints.json —— 哪些器件不能动没有定义', {
      fix: 'node placement.js constraints derive --req req.json --out constraints.json',
    });
  } else if (!scripts.placement) {
    add('F013', 'pcb-placement 的 placement.js 不可用，约束无法判定（按未通过处理）', { script: 'placement' });
  } else if (!gates.constraints || !gates.constraints.available) {
    add('F013', 'placement.js constraints check 运行失败（按未通过处理）', { script: 'placement', stderr: gates.constraints ? gates.constraints.stderr : null });
  } else if (!constraintsOk) {
    const fs_ = gates.constraints.json && Array.isArray(gates.constraints.json.findings) ? gates.constraints.json.findings : [];
    const errs = fs_.filter((f) => f.level === 'error');
    const codes = [...new Set(errs.map((f) => f.code))];
    add('F017', `约束校验 ${errs.length} 条阻断未清零${codes.length ? `：${codes.join(',')}` : ''}`, {
      codes,
      fix: 'C003 = L0 没有人确认；C005 = 还有自然语言约束没结构化。逐条修，不许为过门禁放宽 L0',
    });
  }

  // ---- S3
  if (!art.design) add('F006', '工程里没有 design.json', { fix: '回 easyeda-eprj3 产出 design.json' });
  if (!pcb) add('F007', '找不到 pcb/*.epcb2 —— 没有任何几何证据', { fix: '回 easyeda-eprj3 产出 PCB 文档；.eprj3 只是清单' });
  if (art.design && pcb && mtime(art.design) > mtime(pcb) + 1000) {
    add('F008', `design(${rel(art.design)} ${fmtTime(mtime(art.design))}) 比 PCB(${rel(pcb)} ${fmtTime(mtime(pcb))}) 新`, {
      design: rel(art.design), pcb: rel(pcb),
      fix: '设计改了没重建 PCB。回 easyeda-eprj3 重建',
    });
  }
  if (art.lock && pcb && mtime(art.lock) > mtime(pcb) + 1000) {
    add('F009', `选型锁(${rel(art.lock)} ${fmtTime(mtime(art.lock))}) 比 PCB(${rel(pcb)} ${fmtTime(mtime(pcb))}) 新`, {
      lock: rel(art.lock), pcb: rel(pcb),
      fix: '时序上不能证明布局用了最新尺寸。权威判定是 mech.js 的 M010；重跑 mech.js check 确认',
    });
  }

  // ---- S3.5 布局候选与评分
  if (placementOn) {
    const miss = [];
    if (!art.dump) miss.push('pcb-dump.json（客户端读出的权威铜皮）');
    if (!art.score) miss.push('layout/score.json（候选评分排名）');
    if (miss.length) {
      add('F018', `缺：${miss.join('、')}`, {
        fix: 'node placement.js candidates --place pcb-place.json --dump pcb-dump.json --constraints constraints.json --n 8 --out layout && node placement.js score --dir layout --dump pcb-dump.json --constraints constraints.json',
      });
    } else if (!gates.score || !gates.score.available) {
      add('F013', 'placement.js score 运行失败，布局候选无法判定（按未通过处理）', {
        script: 'placement', stderr: gates.score ? gates.score.stderr : null,
      });
    } else if (!scoreOk) {
      const fs_ = gates.score.json && Array.isArray(gates.score.json.findings) ? gates.score.json.findings : [];
      const codes = [...new Set(fs_.filter((f) => f.level === 'error').map((f) => f.code))];
      add('F018', `布局候选评分未通过${codes.length ? `：${codes.join(',')}` : ''}`, {
        codes,
        fix: 'C041 = 所有候选都违反 L0。回 constraints 核对 L0 范围，或加大 --n / --seed 重跑 candidates',
      });
    }
    if (art.fails && !art.proposals) {
      add('F019', `有布线失败记录（${rel(art.fails)}）但没有 proposals.json`, {
        fix: 'node placement.js propose --dump pcb-dump.json --constraints constraints.json --fails <失败日志> --out proposals.json —— 先出布局提案，再考虑调布线器参数',
      });
    }
    if (art.constraints && art.score && mtime(art.constraints) > mtime(art.score) + 1000) {
      add('F020', `constraints.json(${fmtTime(mtime(art.constraints))}) 比 ${rel(art.score)}(${fmtTime(mtime(art.score))}) 新`, {
        fix: '约束改了没重算候选。回 pcb-placement 重跑 candidates + score',
      });
    }
  }

  // ---- S4
  if (pcb && art.lock && upstreamOk && scripts.mech) {
    if (!gates.mech || !gates.mech.available) {
      add('F013', 'mech.js 运行失败，机械门禁无法判定（按未通过处理）', { script: 'mech', stderr: gates.mech ? gates.mech.stderr : null });
    } else if (!mechOk) {
      const errs = gates.mech.json && Array.isArray(gates.mech.json.errors) ? gates.mech.json.errors : [];
      const codes = [...new Set(errs.map((f) => f.code))];
      add('F010', `机械门禁 ${errs.length} 条阻断未清零${codes.length ? `：${codes.join(',')}` : ''}`, {
        codes,
        fix: '改布局回 easyeda-eprj3；改约束回 pcb-requirements 并经用户确认',
      });
    }
  }

  // ---- S5
  if (mechOk && scripts.review) {
    if (!gates.review || !gates.review.available) {
      add('F013', 'review.js 运行失败，交付评审无法判定（按未通过处理）', { script: 'review', stderr: gates.review ? gates.review.stderr : null });
    } else if (gates.review.code !== 0) {
      const fs_ = gates.review.json && Array.isArray(gates.review.json.findings) ? gates.review.json.findings : [];
      const errs = fs_.filter((f) => f.level === 'error');
      const codes = [...new Set(errs.map((f) => f.code))];
      add('F011', `交付评审 ${errs.length} 条阻断未清零${codes.length ? `：${codes.join(',')}` : ''}`, {
        codes,
        fix: '不许改文档口径凑 PCB。按当前 design.json 重新导出 BOM / 评审图 / 交付包',
      });
    }
  }
  if (mechOk) {
    const miss = [];
    if (!art.report) miss.push('评审报告 review.md');
    if (!art.pkg) miss.push('评审包 pkg.json');
    if (!art.paper) miss.push('1:1 纸样');
    if (miss.length) {
      add('F014', `缺：${miss.join('、')}`, {
        fix: 'review.js report / collect 产出前两项；纸样必须真打印贴实物比划，文件存在不等于做过',
      });
    }
  }
  if (!deliver) add('F015', '未给 --deliver，交付包完整性未检查', { fix: '评审和交付前都带上 --deliver <交付包目录>' });

  // ---- 跳阶段
  const downstream = [];
  if (pcb) downstream.push('pcb/*.epcb2');
  if (art.design) downstream.push('design.json');
  if (downstream.length && (!reqOk || !art.lock || !selectOk || !frozen)) {
    const lack = [];
    if (!reqOk) lack.push('S1 需求门禁');
    if (!art.lock) lack.push('S2 选型锁');
    else if (!selectOk || !frozen) lack.push('S2 选型冻结');
    add('F012', `已有 ${downstream.join('、')}，但 ${lack.join('、')} 从未通过`, {
      fix: '这是跳阶段，不是做完了。补齐上游再继续，否则后面的"通过"没有基准',
    });
  }

  // ---- 阶段判定
  let stage = 'S6';
  if (!art.req || !reqOk) stage = 'S1';
  else if (!art.lock || !selectOk || !frozen) stage = 'S2';
  else if (placementOn && !constraintsOk) stage = 'S1';
  else if (!art.design || !pcb) stage = 'S3';
  else if (placementOn && !scoreOk) stage = 'S3.5';
  else if (!mechOk) stage = 'S4';
  else if (!gates.review || !gates.review.available || gates.review.code !== 0) stage = 'S5';

  const errors = findings.filter((f) => f.level === 'error');
  return {
    schema: 'pcb-flow/status/1',
    generatedAt: fmtTime(Date.now()),
    root,
    deliver,
    strict,
    ok: !errors.length,
    stage,
    upstreamOk,
    placement: { on: placementOn, constraintsOk, scoreOk, ok: placementOk },
    artifacts: Object.fromEntries(Object.entries(art).map(([k, v]) => [k, v ? path.relative(root, v).replace(/\\/g, '/') : null])),
    gates: Object.fromEntries(Object.entries(gates).map(([k, g]) => [k, {
      available: g.available, exit: g.code, script: g.script ? path.basename(g.script) : null,
    }])),
    findings,
    scripts: Object.fromEntries(Object.entries(scripts).map(([k, v]) => [k, v ? path.relative(path.join(__dirname, '..', '..'), v).replace(/\\/g, '/') : null])),
  };
}

// ---------------------------------------------------------------- 下一步
function nextCommands(st) {
  const S = st.scripts || {};
  const A = st.artifacts || {};
  const rel = (p) => (p ? p : '<path>');
  switch (st.stage) {
    case 'S1':
      return [
        `node ${S.req || 'req.js'} template --out ${rel(A.req) === '<path>' ? 'req.json' : rel(A.req)}`,
        `node ${S.req || 'req.js'} check --req ${rel(A.req) === '<path>' ? 'req.json' : rel(A.req)}`,
        `node ${S.placement || 'placement.js'} constraints derive --req ${rel(A.req)} --out constraints.json`,
        `node ${S.placement || 'placement.js'} constraints check --constraints constraints.json`,
        '把必填 + 建议问、以及 L0 冻结约束清单一次性发给用户，等用户回"可以"再进 S2',
      ];
    case 'S2':
      return [
        `node ${S.select || 'select.js'} init --req ${rel(A.req)} --out ${rel(A.lock) === '<path>' ? 'selection.lock.json' : rel(A.lock)}`,
        `node ${S.select || 'select.js'} add --lock <lock> --lcsc Cxxxxxx --role connector --ref J1 --set body_mm='{"l":..,"w":..}' --set height_mm=.. --set source=datasheet`,
        `node ${S.select || 'select.js'} check --lock <lock>`,
        `node ${S.select || 'select.js'} freeze --lock <lock>`,
        '无人工确认点：库存/价格/尺寸来源由门禁自动判；关键件尺寸从供应商图纸或 3D STEP 取，API 给不了 3D 几何',
      ];
    case 'S3':
      return [
        '交给 easyeda-eprj3：产出 design.json 与 pcb/*.epcb2',
        '本层不判电气与几何质量 —— 那是 easyeda-eprj3 自己的门禁',
      ];
    case 'S3.5':
      return [
        `node ${S.placement || 'placement.js'} candidates --place pcb-place.json --dump ${rel(A.dump)} --constraints ${rel(A.constraints)} --n 8 --out layout`,
        `node ${S.placement || 'placement.js'} score --dir layout --dump ${rel(A.dump)} --constraints ${rel(A.constraints)} --lock ${rel(A.lock)}`,
        '取排名最前的候选落板（easyeda-eprj3 的 pcb.place），再重新 dump 跑 verify',
        '布线失败时先跑 propose 出布局提案，再考虑调布线器参数',
      ];
    case 'S4':
      return [
        `node ${S.mech || 'mech.js'} check --pcb ${rel(A.pcb)} --lock ${rel(A.lock)}`,
        '逐条按 finding 的 fix 修：改布局回 easyeda-eprj3；改约束回 pcb-requirements（改的是产品定义，不是为过门禁放宽）',
      ];
    case 'S5':
      return [
        `node ${S.review || 'review.js'} verify --project ${st.root}${st.deliver ? ` --deliver ${st.deliver}` : ''}`,
        `node ${S.review || 'review.js'} report --project ${st.root}${st.deliver ? ` --deliver ${st.deliver}` : ''} --out review.md`,
        `node ${S.review || 'review.js'} collect --project ${st.root}${st.deliver ? ` --deliver ${st.deliver}` : ''} --out pkg.json`,
        '把 pkg.json 交给无继承上下文的评审者（fresh sub-agent），按 review-rubric 逐条判',
      ];
    case 'S6':
      return [
        '打印 1:1 纸样，贴实物 / 3D 模型比划',
        '"本地无证据"清单逐项人工签字',
        '打样决定由用户做。本层不给这个结论',
      ];
    default:
      return [];
  }
}

// ---------------------------------------------------------------- 渲染
function renderStages() {
  const L = ['阶段  名称            负责                入口', '-'.repeat(78)];
  for (const s of STAGES) L.push(`${s.id.padEnd(6)}${s.name.padEnd(14)}${s.owner.padEnd(20)}${s.entry}`);
  L.push('');
  for (const s of STAGES) {
    L.push(`${s.id} ${s.name}`);
    L.push(`  出口：${s.exit}`);
    L.push(`  交接物：${s.handoff.join(' + ')}`);
    L.push(`  人工确认点：${s.confirm}`);
  }
  return L.join('\n');
}

function renderRules() {
  const L = ['代码   级别   阶段  检查项', '-'.repeat(80)];
  for (const [c, r] of Object.entries(RULES)) L.push(`${c}  ${r.level.padEnd(6)} ${r.stage.padEnd(5)} ${r.text}`);
  return L.join('\n');
}

function render(st) {
  const L = [];
  L.push('PCB 流程状态');
  L.push('='.repeat(72));
  L.push(`工程：${st.root}`);
  if (st.deliver) L.push(`交付包：${st.deliver}`);
  L.push('');

  L.push('产物：');
  const keys = [['req', 'req.json'], ['lock', 'selection.lock.json'], ['design', 'design.json'], ['pcb', 'PCB 几何'], ['constraints', 'constraints.json'], ['dump', 'pcb-dump.json'], ['score', '布局评分'], ['proposals', '布局提案'], ['bom', 'BOM.csv'], ['report', '评审报告'], ['pkg', '评审包'], ['paper', '1:1 纸样']];
  for (const [k, label] of keys) L.push(`  ${label.padEnd(22)} ${st.artifacts[k] || '—'}`);
  L.push('');

  L.push('门禁（上游 skill 的 exit code，本层不重判）：');
  const gk = [['req', 'S1 req.js check'], ['select', 'S2 select.js check'], ['constraints', 'S1 约束 check'], ['score', 'S3.5 布局评分'], ['mech', 'S4 mech.js check'], ['review', 'S5 review.js verify']];
  for (const [k, label] of gk) {
    const g = st.gates[k];
    let txt;
    if (g) txt = !g.available ? '脚本不可用' : `exit ${g.exit}`;
    else if ((k === 'mech' || k === 'review') && st.upstreamOk === false) txt = '未运行（上游 S1/S2 未通过，不放行）';
    else if ((k === 'constraints' || k === 'score') && st.placement && !st.placement.on) txt = '未启用（无 constraints.json，未加 --placement）';
    else if (k === 'mech' && st.placement && st.placement.on && !st.placement.ok) txt = '未运行（布局候选层未通过，不放行）';
    else txt = '未运行';
    L.push(`  ${label.padEnd(24)} ${txt}`);
  }
  L.push('');

  const errs = st.findings.filter((f) => f.level === 'error');
  const warns = st.findings.filter((f) => f.level === 'warn');
  if (errs.length) {
    L.push(`■ 阻断 ${errs.length} 条：`);
    for (const f of errs) {
      L.push(`  ✗ ${f.code} [${f.stage}] ${f.msg}`);
      if (f.fix) L.push(`      修法：${f.fix}`);
    }
    L.push('');
  }
  if (warns.length) {
    L.push(`■ 警告 ${warns.length} 条：`);
    for (const f of warns) {
      L.push(`  ! ${f.code} [${f.stage}] ${f.msg}`);
      if (f.fix) L.push(`      处置：${f.fix}`);
    }
    L.push('');
  }
  if (!st.findings.length) L.push('无阻断、无警告。');
  L.push('');

  const cur = STAGES.find((s) => s.id === st.stage);
  L.push(`→ 当前阶段：${cur.id} ${cur.name}（负责：${cur.owner}）`);
  L.push(`  出口判据：${cur.exit}`);
  L.push(`  人工确认点：${cur.confirm}`);
  L.push('');
  L.push('下一步：');
  for (const c of nextCommands(st)) L.push(`  $ ${c}`);
  L.push('');
  L.push('注意：本层只管阶段与交接物。领域规则由上游 skill 判；');
  L.push('      任何情况下都不代表"可以打样"—— 纸样与人工签字在 S6。');
  return L.join('\n');
}

// ---------------------------------------------------------------- CLI
function main() {
  const cmd = process.argv[2];

  if (cmd === 'stages') { console.log(renderStages()); return 0; }
  if (cmd === 'rules') { console.log(renderRules()); return 0; }
  if (cmd === 'explain') {
    const code = process.argv[3];
    if (!RULES[code]) { console.error(`未知检查项 ${code}。可用：${Object.keys(RULES).join(' ')}`); return 2; }
    console.log(`${code} — ${RULES[code].text}（${RULES[code].level}，${RULES[code].stage}）`);
    console.log('');
    console.log(EXPLAIN[code] || '');
    return 0;
  }

  if (cmd === 'status' || cmd === 'next') {
    const project = arg('project');
    if (!project) { console.error('用法: node flow.js status --project <工程目录> [--deliver <交付包目录>] [--strict] [--placement] [--json]'); return 2; }
    const st = status({ project, deliver: arg('deliver'), strict: has('strict'), placement: has('placement') });
    if (has('json')) { process.stdout.write(JSON.stringify(st, null, 2) + '\n'); return st.ok ? 0 : 1; }
    if (cmd === 'next') {
      console.log(`当前阶段：${st.stage}`);
      for (const c of nextCommands(st)) console.log(`  $ ${c}`);
      return st.ok ? 0 : 1;
    }
    console.log(render(st));
    return st.ok ? 0 : 1;
  }

  console.error('用法：');
  console.error('  node flow.js stages');
  console.error('  node flow.js rules');
  console.error('  node flow.js explain F012');
  console.error('  node flow.js status --project <dir> [--deliver <dir>] [--strict] [--placement] [--json]');
  console.error('  node flow.js next   --project <dir> [--deliver <dir>] [--strict] [--placement]');
  console.error('');
  console.error('  --placement  强制启用布局候选层（constraints.json + 候选评分必须是阻断项）。');
  console.error('               不给这个开关时：工程里有 constraints.json 就自动启用，没有就只给一条 warn。');
  return 2;
}

if (require.main === module) process.exit(main());

module.exports = { STAGES, RULES, EXPLAIN, status, nextCommands, scriptPath, runGate, scan };
