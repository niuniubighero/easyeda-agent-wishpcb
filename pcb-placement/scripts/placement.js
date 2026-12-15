'use strict';
/**
 * placement.js — pcb-placement 的命令行入口。
 *
 *   constraints derive   从 req.json 派生约束草案（L0 一律待人确认）
 *   constraints check    校验四级约束（L0 必须有 source + confirmed_by）
 *   candidates           在 L0 允许的范围内生成 N 个布局候选
 *   score                给候选打分并字典序排序（秒级代理指标）
 *   propose              把布线失败翻译成布局修改提案
 *   verify               候选落板后，用客户端重新 dump 的铜皮复核预测
 *   rules / explain      查检查项
 *
 * exit 0 = 通过；1 = 有 error 级问题；2 = 参数或文件错。
 * 与 pcb-flow 的约定一致：`--json` 只输出 JSON，findings 带 code/level/msg/fix。
 */

const fs = require('fs');
const path = require('path');
const G = require('./lib/geom');
const M = require('./lib/model');
const C = require('./lib/constraints');
const S = require('./lib/score');
const K = require('./lib/candidates');
const P = require('./lib/propose');
const R = require('./lib/routecheck');

function arg(name, dflt = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : dflt;
}
function has(name) { return process.argv.includes(`--${name}`); }

function emit(obj, render) {
  if (has('json')) { process.stdout.write(`${JSON.stringify(obj, null, 1)}\n`); return; }
  process.stdout.write(`${render(obj)}\n`);
}

function exitFor(findings) {
  return findings.some((f) => f.level === 'error') ? 1 : 0;
}

function die(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

function loadConstraints(file) {
  if (!file) die('缺 --constraints <constraints.json>');
  if (!fs.existsSync(file)) die(`constraints 文件不存在：${file}`);
  return M.readJson(file);
}

function loadHeights(lockFile) {
  if (!lockFile || !fs.existsSync(lockFile)) return null;
  const lock = M.readJson(lockFile);
  const m = new Map();
  for (const it of lock.items || []) {
    if (it && it.ref && it.height_mm !== undefined && it.height_mm !== null) m.set(it.ref, Number(it.height_mm));
  }
  return m;
}

function defaultUnit(placeFile) {
  return path.basename(placeFile).toLowerCase() === 'design.json' ? 'mil' : 'mm';
}

// ---------------------------------------------------------------- constraints
function cmdConstraints() {
  const sub = process.argv[3];
  if (sub === 'derive') {
    const reqFile = arg('req');
    if (!reqFile || !fs.existsSync(reqFile)) die('缺 --req <req.json>');
    const c = C.derive(M.readJson(reqFile), {
      reqFile,
      edgeClearMm: Number(arg('edge-clear', 0.3)),
      clearMm: Number(arg('clear', 0.16)),
      probeMm: Number(arg('probe', 1.0)),
      longNetMm: Number(arg('long-net', 40)),
      densityCellMm: Number(arg('density-cell', 5)),
      gridMm: Number(arg('grid', 0.5)),
      alignTolMm: Number(arg('align-tol', 0.1)),
    });
    const out = arg('out');
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(c, null, 1)}\n`);
    }
    const findings = C.validate(c);
    emit({ schema: 'pcb-placement/constraints-draft/1', ok: !findings.some((f) => f.level === 'error'), out, constraints: c, findings },
      (o) => [
        `约束草案已生成${o.out ? ` → ${o.out}` : ''}`,
        `L0 ${o.constraints.levels.L0.length} 条（全部待人确认）/ L1 ${o.constraints.levels.L1.length} / L2 ${o.constraints.levels.L2.length} / L3 ${o.constraints.levels.L3.length}`,
        `未结构化文本约束 ${o.constraints.unparsed.length} 条 —— 必须改写成机器可判的条目`,
        ...o.findings.map((f) => `  [${f.level}] ${f.code} ${f.msg}`),
      ].join('\n'));
    return 0;
  }
  if (sub === 'check') {
    const c = loadConstraints(arg('constraints'));
    const findings = C.validate(c);
    emit({ schema: 'pcb-placement/constraints-check/1', ok: !findings.some((f) => f.level === 'error'), findings },
      (o) => (o.findings.length
        ? o.findings.map((f) => `[${f.level}] ${f.code} ${f.msg}${f.fix ? `\n      修法：${f.fix}` : ''}`).join('\n')
        : '约束校验通过'));
    return exitFor(findings);
  }
  die('constraints 子命令：derive | check');
  return 2;
}

// ---------------------------------------------------------------- candidates
function cmdCandidates() {
  const placeFile = arg('place');
  const dumpFile = arg('dump');
  if (!placeFile || !fs.existsSync(placeFile)) die('缺 --place <pcb-place.json | design.json>');
  if (!dumpFile || !fs.existsSync(dumpFile)) die('缺 --dump <pcb-dump.json>（客户端读出的权威铜皮）');
  const c = loadConstraints(arg('constraints'));
  const unit = arg('place-unit', defaultUnit(placeFile));
  const model = M.loadModel(dumpFile);
  const place = M.loadPlace(placeFile, unit);
  const res = K.generate({
    place,
    model,
    c,
    n: Number(arg('n', 8)),
    seed: Number(arg('seed', 1)),
    stepMm: Number(arg('step', 0.5)),
    outDir: arg('out', 'layout'),
    unit,
    basePlaceFile: placeFile,
    evalOpts: { heights: loadHeights(arg('lock')) },
  });
  const findings = [];
  if (!res.written.length) {
    findings.push({ code: 'C040', level: 'error', msg: '一个候选都没生成出来', detail: res.rejected, fix: '检查 L0 是否把全部器件冻住了，或放宽 --step / 加大 --n' });
  }
  emit({ ...res, ok: !findings.some((f) => f.level === 'error'), findings },
    (o) => [
      `seed=${o.seed}  目标 ${o.requested} 个  写出 ${o.written.length} 个  丢弃 L0违规 ${o.rejected.l0} / 重复 ${o.rejected.duplicate}`,
      `可动器件 ${o.movable ? o.movable.length : 0} 个`,
      ...o.written.map((w) => `  ${w.id}  ${w.deltas.map((d) => `${d.ref}:${d.kind}${d.drot ? `+${d.drot}°` : ''}${d.dx || d.dy ? `(${d.dx},${d.dy})` : ''}`).join(' ')}`),
      ...o.findings.map((f) => `  [${f.level}] ${f.code} ${f.msg}`),
    ].join('\n'));
  return exitFor(findings);
}

// ---------------------------------------------------------------- score
function cmdScore() {
  const dir = arg('dir', 'layout');
  const dumpFile = arg('dump');
  if (!dumpFile || !fs.existsSync(dumpFile)) die('缺 --dump <pcb-dump.json>');
  if (!fs.existsSync(dir)) die(`候选目录不存在：${dir}`);
  const c = loadConstraints(arg('constraints'));
  const model = M.loadModel(dumpFile);
  const heights = loadHeights(arg('lock'));

  const metas = fs.readdirSync(dir)
    .filter((d) => /^layout_v\d+$/.test(d) && fs.existsSync(path.join(dir, d, 'meta.json')))
    .sort();
  if (!metas.length) die(`${dir} 下没有 layout_vNN/meta.json —— 先跑 candidates`);

  const scored = metas.map((id) => {
    const meta = M.readJson(path.join(dir, id, 'meta.json'));
    const score = S.scoreCandidate(model, meta.deltas || [], c, { heights });
    return { id, deltas: meta.deltas || [], score };
  });

  // Top-K 真布线验证：几何分只是代理指标，12-10 的教训是代理分看不出
  // 0.4mm 连接器实际布不通。给了 --route-py/--drc-py 就对几何排名 Top-K
  // 各跑一遍真布线 + 真 DRC，三指标字典序前置于几何 key。
  const findings = [];
  const routePy = arg('route-py');
  const drcPy = arg('drc-py');
  const python = arg('python');
  const topk = Number(arg('topk', 3));
  let routed = false;
  if (routePy && drcPy && python) {
    for (const [k, f] of [['--route-py', routePy], ['--drc-py', drcPy], ['--python', python]]) {
      if (!fs.existsSync(f)) die(`${k} 文件不存在：${f}`);
    }
    routed = true;
    const geoRank = S.rank(scored);
    const picks = geoRank.filter((r) => scored.find((x) => x.id === r.id).score.l0.violations === 0)
      .slice(0, topk).map((r) => r.id);
    const workRoot = arg('route-dir') || path.join(dir, 'routecheck');
    process.stderr.write(`Top-${picks.length} 真布线验证（${picks.join(', ')}）→ ${workRoot}\n`);
    for (const id of picks) {
      const x = scored.find((s) => s.id === id);
      x.route = R.checkCandidate({
        baseModel: model,
        deltas: x.deltas,
        workDir: path.join(workRoot, id),
        routePy: path.resolve(routePy),
        drcPy: path.resolve(drcPy),
        python,
        routeTimeoutMs: Number(arg('route-timeout', 900000)),
      });
      if (!x.route.ok) {
        findings.push({
          code: 'C060',
          level: 'warn',
          msg: `${id} 真布线验证失败：${x.route.error}`,
          fix: '检查 python/route.py/drc_full.py 依赖（numpy）。失败的候选排在验证过的候选之后，不会冒充结果',
        });
      } else {
        process.stderr.write(`  ${id}: violations=${x.route.violations} openNets=${x.route.openNets} islands=${x.route.islands} verdict=${x.route.verdict} (${x.route.seconds}s)\n`);
      }
    }
    const okCount = picks.filter((id) => scored.find((x) => x.id === id).route.ok).length;
    if (!okCount) {
      findings.push({ code: 'C061', level: 'error', msg: `Top-${picks.length} 真布线验证全部失败，无法用硬指标复核候选`, fix: '先修 route.py/drc_full.py 环境，再跑 score；不许拿纯几何分当验证结论' });
    }
  }

  const ranking = routed ? S.rankWithRoute(scored) : S.rank(scored);
  const valid = scored.filter((x) => x.score.l0.violations === 0);
  if (!valid.length) {
    findings.push({ code: 'C041', level: 'error', msg: '所有候选都违反 L0，没有可用的布局', fix: '回 constraints 核对 L0，或回 candidates 加大 --n / --seed' });
  }
  const out = {
    schema: 'pcb-placement/score/1',
    ok: !findings.some((f) => f.level === 'error'),
    dir,
    routed,
    candidates: scored.map((x) => ({
      id: x.id,
      deltas: x.deltas,
      l0: x.score.l0,
      l1: x.score.l1,
      l2: {
        blockedPads: x.score.l2.escape.blockedCount,
        meanFree: x.score.l2.escape.meanFree,
        hpwl: x.score.l2.hpwl.total,
        longNets: x.score.l2.hpwl.longCount,
        densityMax: x.score.l2.density.max,
      },
      l3: x.score.l3,
      key: x.score.key,
      route: x.route || null,
    })),
    ranking,
    findings,
  };
  // --no-write：给只读的编排层（pcb-flow）用，评分但不落盘
  if (!has('no-write')) fs.writeFileSync(path.join(dir, 'score.json'), `${JSON.stringify(out, null, 1)}\n`);
  emit(out, (o) => [
    `候选 ${o.candidates.length} 个，L0 全过 ${valid.length} 个${o.routed ? `，Top-K 真布线验证 ${o.candidates.filter((x) => x.route && x.route.ok).length} 个` : ''} → ${path.join(dir, 'score.json')}`,
    o.routed
      ? '排名（字典序：真布线[违规→开路→平面岛] → L0 → L1 → blocked → 出口数 → HPWL → 密度 → 长网络 → 美观）：'
      : '排名（字典序：L0 → L1 → blocked → 出口数 → HPWL → 密度 → 长网络 → 美观）：',
    ...o.ranking.map((r) => {
      const cnd = o.candidates.find((x) => x.id === r.id);
      const rt = cnd.route && cnd.route.ok
        ? `viol=${cnd.route.violations} open=${cnd.route.openNets} isl=${cnd.route.islands} `
        : (cnd.route ? 'route=FAIL ' : '');
      return `  #${r.rank} ${r.id}  ${rt}L0=${r.l0} L1=${r.l1} blocked=${cnd.l2.blockedPads} free=${cnd.l2.meanFree} hpwl=${cnd.l2.hpwl} den=${cnd.l2.densityMax} long=${cnd.l2.longNets} l3=${cnd.l3.composite}`;
    }),
    ...o.findings.map((f) => `  [${f.level}] ${f.code} ${f.msg}`),
  ].join('\n'));
  return exitFor(findings);
}

// ---------------------------------------------------------------- propose
function cmdPropose() {
  const dumpFile = arg('dump');
  if (!dumpFile || !fs.existsSync(dumpFile)) die('缺 --dump <pcb-dump.json>');
  const c = loadConstraints(arg('constraints'));
  const model = M.loadModel(dumpFile);
  const read = (f) => (f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  const res = P.propose(model, c, {
    failsText: read(arg('fails')),
    drcText: read(arg('drc')),
    stepMm: Number(arg('step', 0.5)),
  });
  const out = arg('out');
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(res, null, 1)}\n`);
  }
  const findings = res.findings.map((f) => ({ ...f, level: f.level === 'info' ? 'warn' : f.level }));
  emit({ ...res, ok: true, findings },
    (o) => [
      `基准：blocked ${o.base.blockedPads} 个焊盘 / 平均出口 ${o.base.meanFree} / L0 ${o.base.l0} / L1 ${o.base.l1}`,
      `布线器记录 ${o.router.records} 条（对回焊盘 ${o.router.mapped}，对不回 ${o.router.unmapped}）`,
      `布局提案 ${o.proposals.filter((p) => p.placement && p.l0_safe).length} 条：`,
      ...o.proposals.map((p) => (p.kind === 'rejected'
        ? `  ✗ ${p.id}  ${p.reason}`
        : `  • ${p.id}  ${p.kind} cost=${p.cost}  ${p.rationale}${p.predicted ? `  [blocked ${p.predicted.blockedBefore}→${p.predicted.blockedAfter}]` : ''}`)),
      ...o.findings.map((f) => `  [${f.level}] ${f.code} ${f.msg}`),
    ].join('\n'));
  return 0;
}

// ---------------------------------------------------------------- verify
function cmdVerify() {
  const metaFile = arg('meta');
  const baseDump = arg('dump');
  const newDump = arg('new-dump');
  if (!metaFile || !fs.existsSync(metaFile)) die('缺 --meta <layout_vNN/meta.json>');
  if (!baseDump || !fs.existsSync(baseDump)) die('缺 --dump <基准 pcb-dump.json>');
  if (!newDump || !fs.existsSync(newDump)) die('缺 --new-dump <落板后重新 dump 的 pcb-dump.json>');
  const meta = M.readJson(metaFile);
  const base = M.loadModel(baseDump);
  const actual = M.loadModel(newDump);
  const predicted = M.applyDeltas(base, meta.deltas || []);
  const cmp = M.comparePads(predicted, actual, Number(arg('tol', 0.05)));
  const findings = [];
  if (cmp.mismatches.length) {
    findings.push({
      code: 'C050',
      level: 'error',
      msg: `预测与实际铜皮不一致：${cmp.mismatches.length} 个焊盘，最大偏差 ${cmp.maxDev}mm（容差 ${cmp.tol}mm）`,
      fix: '以实际 dump 为准。底面器件旋转、镜像约定差异都会走到这里 —— 先在客户端改一次再重新 dump',
      items: cmp.mismatches.slice(0, 20),
    });
  }
  emit({ schema: 'pcb-placement/verify/1', ok: !findings.length, meta: metaFile, compare: cmp, findings },
    (o) => (o.findings.length
      ? o.findings.map((f) => `[${f.level}] ${f.code} ${f.msg}`).join('\n')
      : `预测与实际一致（最大偏差 ${o.compare.maxDev}mm ≤ ${o.compare.tol}mm）`));
  return exitFor(findings);
}

// ---------------------------------------------------------------- rules / explain
const RULE_DOC = {
  C001: 'constraints 结构/字段非法（schema、unit、levels、board）',
  C002: 'kind 不在该级别允许表内',
  C003: 'L0 条目缺 confirmed_by —— L0 必须由人确认，Agent 不许自己确认',
  C004: 'L0 条目缺 source —— 必须能追到需求条目/图纸/实测',
  C005: '存在未结构化的自然语言约束，机器判不了',
  C006: 'L0 内部冲突（同一器件被锁到两个面 / 两个互斥位置）',
  C007: 'L0 指向的器件在布局里不存在',
  C008: '限高无法判定（没给选型锁）',
  C010: '板框缺失或非法',
  C011: '板框是假定值，需人确认',
  C013: '常见硬约束类别一条都没有，点名问人',
  C020: '焊盘铜皮出板或离板边不足',
  C021: '焊盘落在禁布区',
  C022: '焊盘侵入安装孔禁件圈',
  C023: '器件超限高',
  C024: '器件所在面与 L0 冻结面不符',
  C025: '器件偏离 L0 冻结位置',
  C026: '器件朝向与 L0 冻结朝向不符',
  C027: '必须在板边的器件离板边太远',
  C028: '开口方向不在允许集合内（开口必须对外）',
  C030: 'L1 指向的器件不存在',
  C031: 'L1 贴近要求未满足（罚分）',
  C032: 'L1 隔离距离不足（罚分）',
  C033: 'electrical.viaAnnularMin 缺 confirmed_by —— 显式阈值必须由人确认，Agent 不许自己确认',
  C034: 'electrical.viaAnnularMin 的 value/unit/source/evidence 非法（null、0、非 user|frozen 来源都算）',
  C035: 'electrical.padAnnularMin 缺 confirmed_by —— 通孔焊盘环距阈值必须由人确认，Agent 不许自己确认',
  C036: 'electrical.padAnnularMin 的 value/unit/source/evidence 非法（null、0、非 user|frozen 来源都算）',
  C040: '一个候选都没生成出来',
  C041: '所有候选都违反 L0',
  C050: '候选落板后预测与实际铜皮不一致',
  C060: '某候选的真布线验证执行失败（环境/脚本报错），该候选排在验证过的候选之后',
  C061: 'Top-K 真布线验证全部失败，不许拿纯几何分当验证结论',
  P000: '没有任何可执行的布局提案 —— 失败归因不在布局',
  P001: '某器件有失败记录但没有任何布局动作能改善',
  P002: 'VIA-CROWD 属于布线器参数，不是布局问题',
  P003: '平面被切出孤岛，先看层分配再谈布局',
  P004: 'drc_full 报的开路网络清单',
  P005: '失败记录无法对回焊盘，不能作为布局依据',
};

function cmdRules() {
  const lines = Object.entries(RULE_DOC).map(([k, v]) => `${k}  ${v}`);
  emit({ schema: 'pcb-placement/rules/1', rules: RULE_DOC }, () => lines.join('\n'));
  return 0;
}

function cmdExplain(code) {
  if (!RULE_DOC[code]) {
    process.stderr.write(`未知检查项 ${code}。可用：${Object.keys(RULE_DOC).join(' ')}\n`);
    return 2;
  }
  emit({ code, text: RULE_DOC[code] }, () => `${code} — ${RULE_DOC[code]}`);
  return 0;
}

// ---------------------------------------------------------------- main
function main() {
  const cmd = process.argv[2];
  switch (cmd) {
    case 'constraints': return cmdConstraints();
    case 'candidates': return cmdCandidates();
    case 'score': return cmdScore();
    case 'propose': return cmdPropose();
    case 'verify': return cmdVerify();
    case 'rules': return cmdRules();
    case 'explain': return cmdExplain(process.argv[3]);
    default:
      process.stderr.write('用法：placement.js <constraints derive|constraints check|candidates|score|propose|verify|rules|explain> [选项]\n');
      return 2;
  }
}

if (require.main === module) process.exit(main());

module.exports = { main, RULE_DOC };
