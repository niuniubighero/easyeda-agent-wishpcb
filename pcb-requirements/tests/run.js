'use strict';
/**
 * pcb-requirements 回归测试（req.js / select.js / fetch-price.js）。
 *
 * 这一层的价值全在"该拦的拦住"：需求必填没齐不许开工、选型尺寸没落实不许冻结。
 * 所以每个用例都在断言具体的缺失项 / 阻断文案，而不是"能跑通"。
 */
const path = require('path');
const H = require('../../pcb-flow/tests/lib/harness');
const F = require('../../pcb-flow/tests/lib/fixtures');

const S = (f) => H.skillScript('pcb-requirements', f);
const s = new H.Suite('pcb-requirements');

function tmp() { return H.mkTmp('req'); }

// ---------------------------------------------------------------- req.js
s.test('req：空模板 → exit 1，必填全部列出（含对象型 max_size_mm）', () => {
  const d = tmp();
  try {
    const tpl = path.join(d, 'req.json');
    H.code(H.run(S('req.js'), ['template', '--out', tpl]), 0, 'template 应成功');
    const r = H.run(S('req.js'), ['check', '--req', tpl, '--json']);
    H.code(r, 1, '空模板必须非零退出');
    H.ok(r.json && r.json.ready === false, 'ready 必须为 false');
    const keys = r.json.missing.map((m) => m.key);
    for (const k of ['function', 'power.input', 'usage.scenario', 'enclosure.has_enclosure',
      'assembly.who', 'assembly.reflow_sides', 'mechanical.max_size_mm']) {
      H.ok(keys.includes(k), `必填缺失清单里应有 ${k}，实际: ${keys.join(',')}`);
    }
    // 模板自带一条示例接口，所以报的是子字段而不是数组本身
    H.ok(keys.includes('interfaces_detail[0].overhang_mm'),
      `插拔接口缺外伸量应报，实际: ${keys.join(',')}`);
  } finally { H.rmrf(d); }
});

s.test('req：板框上限 {w:null,h:null} 必须算缺失（M001 依赖它）', () => {
  const d = tmp();
  try {
    const req = F.goodReq();
    req.mechanical.max_size_mm = { w: null, h: null };
    const f = path.join(d, 'req.json');
    H.write(f, req);
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '板框上限没定必须拦');
    H.ok(r.json.missing.some((m) => m.key === 'mechanical.max_size_mm'), '应报 max_size_mm');
  } finally { H.rmrf(d); }
});

s.test('req：板框上限只给一半（w 有 h 无）也算缺失', () => {
  const d = tmp();
  try {
    const req = F.goodReq();
    req.mechanical.max_size_mm = { w: 45, h: null };
    const f = path.join(d, 'req.json');
    H.write(f, req);
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '半个板框上限等于没定，必须拦');
  } finally { H.rmrf(d); }
});

s.test('req：interfaces_detail 为空数组 → 报缺失', () => {
  const d = tmp();
  try {
    const req = F.goodReq();
    req.interfaces_detail = [];
    const f = path.join(d, 'req.json');
    H.write(f, req);
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '没有任何接口机械属性必须拦');
    H.ok(r.json.missing.some((m) => m.key === 'interfaces_detail'), '应报 interfaces_detail 缺失');
  } finally { H.rmrf(d); }
});

s.test('req：必填齐全 → exit 0', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq());
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, '必填齐全应通过');
    H.eq(r.json.ready, true, 'ready 应为 true');
    H.eq(r.json.missing.length, 0, '不应有必填缺失');
  } finally { H.rmrf(d); }
});

s.test('req：placement 条目缺 level/kind → exit 1 点名', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    const req = F.goodReq({ placement: [{ id: 'bad-1', kind: 'side_fixed', ref: 'U2', side: 'bottom' }] });
    H.write(f, req);
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '缺 level 必须拦');
    const keys = r.json.missing.map((m) => m.key);
    H.ok(keys.includes('placement[0].level'), `应报 placement[0].level，实际: ${keys.join(',')}`);
  } finally { H.rmrf(d); }
});

s.test('req：placement level 非法 → exit 1', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    const req = F.goodReq({ placement: [{ id: 'bad-2', level: 'L9', kind: 'side_fixed', ref: 'U2', side: 'bottom' }] });
    H.write(f, req);
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, 'level 非法必须拦');
    H.ok(r.json.missing.some((m) => m.key === 'placement[0].level'), '应报 level 非法');
  } finally { H.rmrf(d); }
});

s.test('req：L0 未确认 → 不阻断，但 notes 提示待人确认', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    const req = F.goodReq({
      placement: [{
        id: 'sensor-back', level: 'L0', kind: 'side_fixed', ref: 'U2', side: 'bottom',
        category: 'sensor', source: '用户确认', confirmed_by: null, why: '采样口朝背面',
      }],
    });
    H.write(f, req);
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, 'L0 未确认在 S1 不阻断（拦截在 constraints check 的 C003）');
    H.ok(r.json.notes.some((n) => /confirmed_by/.test(n)), 'notes 应提示 L0 待确认');
  } finally { H.rmrf(d); }
});

s.test('req：缺单项（mechanical.max_size_mm）→ exit 1 且只报这一项', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.reqMissing(['mechanical.max_size_mm']));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '缺必填必须非零退出');
    const keys = r.json.missing.map((m) => m.key);
    H.ok(keys.includes('mechanical.max_size_mm'), '应报 max_size_mm 缺失');
    H.ok(!keys.includes('function'), '其他项齐全，不该误报');
  } finally { H.rmrf(d); }
});

s.test('req：缺 usage.scenario（使用场景）→ exit 1', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.reqMissing(['usage.scenario']));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '使用场景是必填，缺了必须拦');
    H.ok(r.json.missing.some((m) => m.key === 'usage.scenario'), '应报 usage.scenario');
  } finally { H.rmrf(d); }
});

s.test('req：模板 electrical_rules 全 null → 不产生任何缺失项（P3.3）', () => {
  const d = tmp();
  try {
    const tpl = path.join(d, 'req.json');
    H.code(H.run(S('req.js'), ['template', '--out', tpl]), 0, 'template 应成功');
    const obj = JSON.parse(require('fs').readFileSync(tpl, 'utf8'));
    H.ok(obj.electrical_rules, '模板必须带 electrical_rules');
    H.eq(obj.electrical_rules.via_annular_min_mil, null, '阈值默认 null');
    H.eq(obj.electrical_rules.via_annular_source, null, 'source 默认 null');
    H.eq(obj.electrical_rules.via_annular_evidence, null, 'evidence 默认 null');
    H.eq(obj.electrical_rules.confirmed_by, null, 'confirmed_by 默认 null');
    const r = H.run(S('req.js'), ['check', '--req', tpl, '--json']);
    H.ok(!r.json.missing.some((m) => /electrical_rules/.test(m.key)),
      `全 null 不该新增缺失项，实际: ${r.json.missing.map((m) => m.key).join(',')}`);
  } finally { H.rmrf(d); }
});

s.test('req：electrical_rules 全 null（显式写在 goodReq 上）→ exit 0，不阻断（P3.3）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: { via_annular_min_mil: null, via_annular_source: null, via_annular_evidence: null, confirmed_by: null },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, `null 阈值是可选项，不该阻断：${JSON.stringify(r.json.missing)}`);
    H.ok(!r.json.missing.some((m) => /electrical_rules/.test(m.key)), '不该报 electrical_rules 缺失');
  } finally { H.rmrf(d); }
});

s.test('req：填了 via_annular_min_mil 但缺三件套 → exit 1，逐项点名（P3.3）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: { via_annular_min_mil: 5, via_annular_source: null, via_annular_evidence: null, confirmed_by: null },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '只给阈值不给来源/证据/确认必须拦');
    const keys = r.json.missing.map((m) => m.key);
    for (const k of ['electrical_rules.via_annular_source', 'electrical_rules.via_annular_evidence', 'electrical_rules.confirmed_by']) {
      H.ok(keys.includes(k), `应点名 ${k}，实际: ${keys.join(',')}`);
    }
    H.ok(!keys.includes('electrical_rules.via_annular_min_mil'), '阈值本身合法，不该误报');
  } finally { H.rmrf(d); }
});

s.test('req：electrical_rules 三件套齐 → exit 0（P3.3）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: {
        via_annular_min_mil: 5,
        via_annular_source: 'frozen',
        via_annular_evidence: '用户 2026-12-15 冻结：制造厂规格最小环距 5mil',
        confirmed_by: 'user@2026-12-15',
      },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, `三件套齐就该通过：${JSON.stringify(r.json.missing)}`);
  } finally { H.rmrf(d); }
});

s.test('req：via_annular_min_mil=0 → exit 1（null ≠ 0，不许用 0 冒充"未提供"）（P3.3）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: {
        via_annular_min_mil: 0,
        via_annular_source: 'user',
        via_annular_evidence: '用户口述',
        confirmed_by: 'user@2026-12-15',
      },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '0mil 环距没有物理意义，必须拦');
    H.ok(r.json.missing.some((m) => m.key === 'electrical_rules.via_annular_min_mil'), '应点名阈值本身');
  } finally { H.rmrf(d); }
});

s.test('req：via_annular_source 非法值 → exit 1（只允许 user|frozen）（P3.3）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: {
        via_annular_min_mil: 5,
        via_annular_source: 'agent-guess',
        via_annular_evidence: '模型推测',
        confirmed_by: 'user@2026-12-15',
      },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, 'Agent 推测的来源必须拦');
    H.ok(r.json.missing.some((m) => m.key === 'electrical_rules.via_annular_source'), '应点名 source');
  } finally { H.rmrf(d); }
});

// ---- P3.8c：pad_annular_* 三件套（与 via_annular_* 完全同构，供 E010 消费）
s.test('req：模板含 pad_annular_* 三件套且默认全 null → 不阻断（P3.8c）', () => {
  const d = tmp();
  try {
    const tpl = path.join(d, 'req.json');
    H.code(H.run(S('req.js'), ['template', '--out', tpl]), 0, 'template 应成功');
    const obj = JSON.parse(require('fs').readFileSync(tpl, 'utf8'));
    H.eq(obj.electrical_rules.pad_annular_min_mil, null, '阈值默认 null');
    H.eq(obj.electrical_rules.pad_annular_source, null, 'source 默认 null');
    H.eq(obj.electrical_rules.pad_annular_evidence, null, 'evidence 默认 null');
    const r = H.run(S('req.js'), ['check', '--req', tpl, '--json']);
    H.ok(!r.json.missing.some((m) => /pad_annular/.test(m.key)),
      `全 null 不该新增缺失项，实际: ${r.json.missing.map((m) => m.key).join(',')}`);
  } finally { H.rmrf(d); }
});

s.test('req：pad_annular 全 null → exit 0，不阻断（P3.8c）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: {
        via_annular_min_mil: null, via_annular_source: null, via_annular_evidence: null,
        pad_annular_min_mil: null, pad_annular_source: null, pad_annular_evidence: null,
        confirmed_by: null,
      },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, `null 阈值是可选项，不该阻断：${JSON.stringify(r.json.missing)}`);
  } finally { H.rmrf(d); }
});

s.test('req：填了 pad_annular_min_mil 但缺 source/evidence/confirmed_by → exit 1 逐项点名（P3.8c）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: { pad_annular_min_mil: 6, pad_annular_source: null, pad_annular_evidence: null, confirmed_by: null },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '只给阈值不给三件套必须拦');
    const keys = r.json.missing.map((m) => m.key);
    for (const k of ['electrical_rules.pad_annular_source', 'electrical_rules.pad_annular_evidence', 'electrical_rules.confirmed_by']) {
      H.ok(keys.includes(k), `应点名 ${k}，实际: ${keys.join(',')}`);
    }
    H.ok(!keys.includes('electrical_rules.pad_annular_min_mil'), '阈值本身合法，不该误报');
    H.ok(!keys.some((k) => /via_annular/.test(k)), '不该牵连 via 三件套');
  } finally { H.rmrf(d); }
});

s.test('req：pad_annular 三件套齐 → exit 0（P3.8c）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: {
        pad_annular_min_mil: 6,
        pad_annular_source: 'frozen',
        pad_annular_evidence: '用户 2026-12-16 冻结：制造厂规格通孔焊盘最小环距 6mil',
        confirmed_by: 'user@2026-12-16',
      },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, `三件套齐就该通过：${JSON.stringify(r.json.missing)}`);
  } finally { H.rmrf(d); }
});

s.test('req：pad_annular_min_mil=0 → exit 1（null ≠ 0）（P3.8c）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: {
        pad_annular_min_mil: 0, pad_annular_source: 'user',
        pad_annular_evidence: '用户口述', confirmed_by: 'user@2026-12-16',
      },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, '0mil 环距没有物理意义，必须拦');
    H.ok(r.json.missing.some((m) => m.key === 'electrical_rules.pad_annular_min_mil'), '应点名阈值本身');
  } finally { H.rmrf(d); }
});

s.test('req：pad_annular_source 非法值 → exit 1（只允许 user|frozen）（P3.8c）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: {
        pad_annular_min_mil: 6, pad_annular_source: 'agent-guess',
        pad_annular_evidence: '模型推测', confirmed_by: 'user@2026-12-16',
      },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 1, 'Agent 推测的来源必须拦');
    H.ok(r.json.missing.some((m) => m.key === 'electrical_rules.pad_annular_source'), '应点名 source');
  } finally { H.rmrf(d); }
});

s.test('req：via 与 pad 阈值同时给且共用 confirmed_by → 两条都通过（P3.8c）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: {
        via_annular_min_mil: 5, via_annular_source: 'frozen', via_annular_evidence: '制造厂规格 5mil',
        pad_annular_min_mil: 6, pad_annular_source: 'frozen', pad_annular_evidence: '制造厂规格 6mil',
        confirmed_by: 'user@2026-12-16',
      },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, `共用 confirmed_by 时两条阈值都该通过：${JSON.stringify(r.json.missing)}`);
  } finally { H.rmrf(d); }
});

s.test('req：只填 pad_annular_source 不填阈值 → 不阻断，notes 提示清理（P3.8c）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: { pad_annular_min_mil: null, pad_annular_source: 'user', pad_annular_evidence: null, confirmed_by: null },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, '没有阈值就不该阻断');
    H.ok(r.json.notes.some((n) => /pad_annular_min_mil/.test(n)), 'notes 应点名 pad_annular_min_mil');
  } finally { H.rmrf(d); }
});

s.test('req：只填 source/evidence 不填阈值 → 不阻断，但 notes 提示清理（P3.3）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'req.json');
    H.write(f, F.goodReq({
      electrical_rules: { via_annular_min_mil: null, via_annular_source: 'user', via_annular_evidence: null, confirmed_by: null },
    }));
    const r = H.run(S('req.js'), ['check', '--req', f, '--json']);
    H.code(r, 0, '没有阈值就不该阻断');
    H.ok(r.json.notes.some((n) => /electrical_rules/.test(n)), 'notes 应提示字段不一致');
  } finally { H.rmrf(d); }
});

s.test('req：查不到文件 → exit 2（用法错，不是"未通过"）', () => {
  const d = tmp();
  try {
    const r = H.run(S('req.js'), ['check', '--req', path.join(d, 'nope.json')]);
    H.code(r, 2, '文件不存在应是用法错误');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- select.js
function initLock(d, lockOver = {}) {
  const req = path.join(d, 'req.json');
  H.write(req, F.goodReq());
  const lock = path.join(d, 'selection.lock.json');
  H.write(lock, F.goodLock(lockOver));
  return lock;
}

/** 用 add 命令造锁（走真实 CLI，而不是手写 JSON）。 */
function addItem(d, args) {
  return H.run(S('select.js'), ['add', '--lock', path.join(d, 'selection.lock.json'), ...args]);
}

s.test('select：手写合规锁 → check exit 0', () => {
  const d = tmp();
  try {
    const lock = initLock(d);
    const r = H.run(S('select.js'), ['check', '--lock', lock, '--json']);
    H.code(r, 0, '合规锁应通过');
  } finally { H.rmrf(d); }
});

s.test('select：空锁（无器件）→ exit 1', () => {
  const d = tmp();
  try {
    const lock = path.join(d, 'selection.lock.json');
    H.write(lock, { ...F.goodLock(), items: [] });
    const r = H.run(S('select.js'), ['check', '--lock', lock, '--json']);
    H.code(r, 1, '空锁必须拦');
    H.ok(/没有任何器件/.test(r.stdout), '应说明没有任何器件');
  } finally { H.rmrf(d); }
});

s.test('select：关键件缺 height_mm → 阻断', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    delete lock.items[0].height_mm;
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json']);
    H.code(r, 1, '关键件缺高度必须拦');
    H.ok(/height_mm/.test(r.stdout), '应点名缺 height_mm');
  } finally { H.rmrf(d); }
});

s.test('select：关键件缺 source（尺寸来源）→ 阻断', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    delete lock.items[0].source;
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json']);
    H.code(r, 1, '尺寸来源不明必须拦');
    H.ok(/source/.test(r.stdout), '应点名缺 source');
  } finally { H.rmrf(d); }
});

s.test('select：插拔件缺 overhang_mm → 阻断', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    delete lock.items[0].overhang_mm;
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json']);
    H.code(r, 1, '插拔件缺外伸量必须拦');
    H.ok(/overhang_mm/.test(r.stdout), '应点名缺 overhang_mm');
  } finally { H.rmrf(d); }
});

s.test('select：1.6mm 板配 CB0.8 沉板型号 → 阻断（选型报废级错误）', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    lock.items[0].mpn = 'TYPE-C 16P CB0.8 073';
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json']);
    H.code(r, 1, '板厚与沉板型号不匹配必须拦');
    H.ok(/CB0\.8/.test(r.stdout), '应点名 CB0.8');
  } finally { H.rmrf(d); }
});

s.test('select：单面回流但标 side=back → 阻断', () => {
  const d = tmp();
  try {
    const lock = F.goodLock({ reflow_sides: '单面' });
    lock.items[0].side = 'back';
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json']);
    H.code(r, 1, '单面回流背面放件必须拦');
    H.ok(/单面回流/.test(r.stdout), '应说明单面回流冲突');
  } finally { H.rmrf(d); }
});

s.test('select：高度超限高 → 阻断', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    lock.items[0].height_mm = 5; // 正面限高 3mm
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json']);
    H.code(r, 1, '超限高必须拦');
    H.ok(/限高/.test(r.stdout), '应说明超限高');
  } finally { H.rmrf(d); }
});

s.test('select：本体比整板还大 → 阻断', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    lock.items[0].body_mm = { l: 60, w: 40 }; // 板框上限 45×30
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json']);
    H.code(r, 1, '器件比板大必须拦');
    H.ok(/板框上限/.test(r.stdout), '应说明超板框上限');
  } finally { H.rmrf(d); }
});

s.test('select：位号重复 → 阻断', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    lock.items.push({ ...lock.items[0] });
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json']);
    H.code(r, 1, '位号重复必须拦');
    H.ok(/位号重复/.test(r.stdout), '应报位号重复');
  } finally { H.rmrf(d); }
});

s.test('select：未冻结的锁 → mech 层拒绝（跨层契约）', () => {
  const d = tmp();
  try {
    const lock = F.goodLock({ frozen: false });
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const pcb = F.writePcb(d, 'x.epcb2', { outline: F.board(45, 30), comps: [] });
    const r = H.run(H.skillScript('pcb-layout-rules', 'mech.js'), ['check', '--pcb', pcb, '--lock', f]);
    H.code(r, 1, '未冻结的锁不许进布局层');
    H.ok(/未冻结/.test(r.stdout + r.stderr), '应说明锁未冻结');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- fetch-price.js
/** 一份真实形状的 lcsc-mcp get_component_detail 返回（2026-12-08 实测裁剪后的）。 */
const RAW = {
  code: 200, msg: null,
  result: {
    productRecord: {
      productId: '3179000', productCode: 'C2906290', productName: 'Type-C 母 沉板',
      productType: 'USB连接器', productUnit: '个', productModel: 'TYPE-C 16P CB1.6 073',
      productGradePlateName: 'SHOU HAN(首韩)', encapsulationModel: 'SMD', productArrange: '编带',
      minBuyNumber: 1, minOrderQuantity: 5, minWholeNumber: 1000, lowestPrice: 0.2641,
      productPriceList: [{
        startPurchasedNumber: 5000, endPurchasedNumber: -1, productPrice: 0.2641,
        spNumber: 5000, epNumber: -1, thePrice: 0.2641,
      }],
      productMinEncapsulationUnit: '圆盘', productMinEncapsulationNumber: 1000, encaptionPrice: 264.1,
      smtLabel: 'SMT扩展库',
    },
    pdfFileDetailVO: { fileName: 'wj1837448.PDF', fileUrl: '/upload/public/pdf/source/20260121/9E52.pdf', urlSign: '?Expires=4070880000&Signature=abc%3D' },
    brandVO: { brandId: 11955, brandName: 'SHOU HAN(首韩)' },
    paramList: [
      { parameterName: '连接器类型', parameterValue: 'Type-C' },
      { parameterName: '安装方式', parameterValue: '沉板' },
    ],
    productUrl: 'https://item.szlcsc.com/3179000.html',
    stockStatus: '充足',
  },
};

s.test('fetch-price：--show 空锁不崩', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'selection.lock.json');
    H.write(f, { ...F.goodLock(), items: [] });
    const r = H.run(S('fetch-price.js'), ['--lock', f, '--show']);
    H.code(r, 0, '空锁 show 应正常退出');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：老格式 price（无 tiers 字段）--show 不崩', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    lock.items[0].price = { lowest: 0.99, snapshot: '2026-01-01 00:00:00 +08:00' }; // 无 tiers
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const r = H.run(S('fetch-price.js'), ['--lock', f, '--show']);
    H.code(r, 0, '老格式 price 不该让 show 崩溃（这是 12-08 修过的 bug）');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：写入价格 → 自动把锁退回未冻结', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    delete lock.items[0].price;
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const raw = path.join(d, 'raw.json');
    H.write(raw, RAW);
    const r = H.run(S('fetch-price.js'), ['--lock', f, '--from-json', raw, '--ref', 'J1']);
    H.code(r, 0, '写入应成功');
    const after = JSON.parse(require('fs').readFileSync(f, 'utf8'));
    H.eq(after.frozen, false, '价格变了锁就变了，必须重跑 check+freeze');
    H.ok(after.items[0].price, 'price 应已写入');
    H.ok(after.items[0].price.snapshot, 'price 必须带快照时间');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：料号不符 → exit 2，--force 也拦', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    lock.items.push({
      ref: 'SW1', lcsc: 'C2681476', role: 'switch', critical: false,
      mpn: 'TS3425BA', package: 'SMD', snapshot: '2026-01-01 00:00:00 +08:00',
    });
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const raw = path.join(d, 'raw.json');
    H.write(raw, RAW); // C2906290 的返回
    const r = H.run(S('fetch-price.js'), ['--lock', f, '--from-json', raw, '--ref', 'SW1']);
    H.code(r, 2, '把 A 的返回写给 B 必须拒绝');
    const forced = H.run(S('fetch-price.js'), ['--lock', f, '--from-json', raw, '--ref', 'SW1', '--force']);
    H.code(forced, 2, '--force 不许绕过料号校验');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：price 已存在 → 跳过，不静默覆盖', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    lock.items[0].price = { lowest: 9.99, snapshot: '2020-01-01 00:00:00 +08:00', tiers: [] };
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const raw = path.join(d, 'raw.json');
    H.write(raw, RAW);
    H.run(S('fetch-price.js'), ['--lock', f, '--from-json', raw, '--ref', 'J1']);
    const after = JSON.parse(require('fs').readFileSync(f, 'utf8'));
    H.eq(after.items[0].price.lowest, 9.99, '已存在的 price 不该被静默覆盖（要刷新得显式 --force）');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：--force 才覆盖', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    lock.items[0].price = { lowest: 9.99, snapshot: '2020-01-01 00:00:00 +08:00', tiers: [] };
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const raw = path.join(d, 'raw.json');
    H.write(raw, RAW);
    const r = H.run(S('fetch-price.js'), ['--lock', f, '--from-json', raw, '--ref', 'J1', '--force']);
    H.code(r, 0, '--force 应成功写入');
    const after = JSON.parse(require('fs').readFileSync(f, 'utf8'));
    H.eq(after.items[0].price.lowest, 0.2641, '--force 应覆盖为新价格');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：绝不改尺寸字段（body_mm/height_mm/overhang_mm）', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    delete lock.items[0].price;
    const before = JSON.parse(JSON.stringify(lock.items[0]));
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const raw = path.join(d, 'raw.json');
    H.write(raw, RAW);
    H.run(S('fetch-price.js'), ['--lock', f, '--from-json', raw, '--ref', 'J1', '--fill-mount']);
    const after = JSON.parse(require('fs').readFileSync(f, 'utf8')).items[0];
    for (const k of ['body_mm', 'height_mm', 'overhang_mm']) {
      H.eq(JSON.stringify(after[k]), JSON.stringify(before[k]), `${k} 只能来自图纸/STEP，联网取数不许改它`);
    }
  } finally { H.rmrf(d); }
});

s.test('fetch-price：官方 MCP 已裁剪库存与阶梯价 → 必须如实标注', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    delete lock.items[0].price;
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const raw = path.join(d, 'raw.json');
    H.write(raw, RAW);
    H.run(S('fetch-price.js'), ['--lock', f, '--from-json', raw, '--ref', 'J1']);
    const p = JSON.parse(require('fs').readFileSync(f, 'utf8')).items[0].price;
    H.eq(p.tiersComplete, false, '只有最大区间一档，必须标注阶梯不完整');
    H.eq(p.stockQty, null, '库存数量已被服务端裁剪，不许编造');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：--live 无凭证 → exit 1，提示改用 --from-json', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'selection.lock.json');
    H.write(f, F.goodLock());
    const r = H.run(S('fetch-price.js'), ['--lock', f, '--lcsc', 'C2906290', '--live'], {
      env: { LCSC_API_KEY: '', LCSC_AUTH_HEADER: '', LCSC_KEY_FILE: '' },
    });
    H.code(r, 1, '无凭证必须失败而不是假装成功');
    H.ok(/from-json/.test(r.stdout + r.stderr), '应提示改用 --from-json');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：select.js check/freeze 保持离线（不联网）', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'selection.lock.json');
    H.write(f, F.goodLock());
    // 清掉所有可能的凭证，check 仍必须通过 —— 门禁不能依赖网络
    const r = H.run(S('select.js'), ['check', '--lock', f, '--json'], {
      env: { LCSC_API_KEY: '', LCSC_AUTH_HEADER: '', LCSC_KEY_FILE: '' },
    });
    H.code(r, 0, '门禁必须离线可复现');
  } finally { H.rmrf(d); }
});

// ---------------------------------------------------------------- 鉴权头
// 2026-12-08 修的 bug：默认头写成 `apikey: <key>`，端点契约是 `Authorization: Bearer <key>`。
// 带着完全正确的 key 也 401，而且错误信息只说 invalid_token，看着像 key 有问题 —— 最难查的那类。
const { authHeaders } = require('../scripts/fetch-price');

s.test('fetch-price：鉴权头必须是 Authorization: Bearer', () => {
  H.eq(JSON.stringify(authHeaders({ LCSC_API_KEY: 'k1' })),
    JSON.stringify({ Authorization: 'Bearer k1' }), '没带前缀应自动补 Bearer');
  H.eq(authHeaders({ LCSC_API_KEY: 'Bearer k2' }).Authorization, 'Bearer k2',
    '用户已经带了 Bearer 前缀，不许拼成 "Bearer Bearer k2"');
  H.eq(JSON.stringify(authHeaders({ LCSC_API_KEY: 'k3', LCSC_AUTH_HEADER: 'apikey' })),
    JSON.stringify({ apikey: 'k3' }), '换头名是给别的部署形态留的，换名时不加 Bearer');
});

s.test('fetch-price：LCSC_KEY_FILE 指到文件时可用；不指就用环境变量，不自己翻目录', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'k');
    H.write(f, 'from-file\n');
    H.eq(authHeaders({ LCSC_KEY_FILE: f }).Authorization, 'Bearer from-file',
      '显式指定的凭据文件应当生效（bootstrap 就是这么落盘的）');
    let msg = '';
    try { authHeaders({ LCSC_KEY_FILE: path.join(d, 'nope') }); } catch (e) { msg = e.message; }
    H.ok(/LCSC_API_KEY/.test(msg), '文件读不到就回到报错路径，不许静默当成匿名请求');
  } finally { H.rmrf(d); }
});

s.test('fetch-price：无 key 时立刻报错，不发匿名请求', () => {
  let msg = '';
  try { authHeaders({}); } catch (e) { msg = e.message; }
  H.ok(/LCSC_API_KEY/.test(msg), `应点名 LCSC_API_KEY 并指向 --from-json，实际：${msg}`);
});

// ---------------------------------------------------------------- --live 端到端
// 用本机 mock 服务跑完整三步握手：401 → initialize → initialized → tools/call（SSE）。
// 这是唯一能验证 --live 的办法 —— 真 key 不该为了跑测试到处塞。
const MOCK_MCP = String.raw`
const http = require('http');
const { spawn } = require('child_process');
const [,, cli, lockPath, code] = process.argv;
const RAW = ${JSON.stringify(RAW)};
let sawAuth = false, sawSessionOnCall = false;
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    // 只认 Bearer。发 apikey 头或裸 key 一律 401 —— 跟真端点行为一致。
    if (req.headers.authorization !== 'Bearer test-key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ code: -32001, message: 'invalid_token' }));
    }
    sawAuth = true;
    let msg = {};
    try { msg = JSON.parse(body); } catch (e) { /* 下面按 method 兜底 */ }
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} },
                  serverInfo: { name: 'mock-lcsc', version: '1' } } }));
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
    if (msg.method === 'tools/call') {
      if (req.headers['mcp-session-id'] === 'sess-1') sawSessionOnCall = true;
      const payload = { jsonrpc: '2.0', id: msg.id,
        result: { content: [{ type: 'text', text: JSON.stringify(RAW) }] } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('event: message\ndata: ' + JSON.stringify(payload) + '\n\n');
    }
    res.writeHead(400); res.end('{}');
  });
});
srv.listen(0, '127.0.0.1', () => {
  const port = srv.address().port;
  const child = spawn(process.execPath, [cli, '--lock', lockPath, '--lcsc', code, '--live'], {
    env: { ...process.env, LCSC_MCP_URL: 'http://127.0.0.1:' + port + '/mcp',
           LCSC_API_KEY: 'test-key', LCSC_AUTH_HEADER: '' },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (status) => {
    srv.close();
    process.stdout.write(JSON.stringify({ status, stdout, stderr, sawAuth, sawSessionOnCall }) + '\n');
  });
});
`;

const cp = require('child_process');
const nodeFs = require('fs');

s.test('fetch-price --live：走完真 MCP 三步握手，价格落进锁', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    delete lock.items[0].price;
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const mock = path.join(d, 'mock-mcp.js');
    H.write(mock, MOCK_MCP);
    const r = cp.spawnSync(process.execPath, [mock, S('fetch-price.js'), f, 'C2906290'],
      { encoding: 'utf8', timeout: 90000 });
    const line = (r.stdout || '').trim().split('\n').pop();
    let out = null;
    try { out = JSON.parse(line); } catch (e) { /* 下面断言 */ }
    H.ok(!!out, `mock 应输出结果行，实际 stdout：${(r.stdout || '').slice(0, 300)} ${(r.stderr || '').slice(0, 200)}`);
    H.eq(out.status, 0, `CLI 应成功。stderr：${(out.stderr || '').slice(0, 300)}`);
    H.eq(out.sawAuth, true, '服务端必须收到 Authorization: Bearer ...（发 apikey 头会 401）');
    H.eq(out.sawSessionOnCall, true, 'tools/call 必须回带 Mcp-Session-Id，否则是三个独立请求');
    H.ok(/数据表 2 项/.test(out.stdout), `--live 的日志应与 --from-json 对齐（参数条数），实际：${(out.stdout || '').slice(0, 300)}`);
    const after = JSON.parse(nodeFs.readFileSync(f, 'utf8'));
    H.eq(after.items[0].price && after.items[0].price.lowest, 0.2641, 'SSE 里的价格必须解析出来写进锁');
    H.eq(after.frozen, false, '联网改了价格，锁必须退回未冻结');
  } finally { H.rmrf(d); }
});

s.test('fetch-price --live：key 错了要给出换 key 的下一步，不是干巴巴 401', () => {
  const d = tmp();
  try {
    const lock = F.goodLock();
    delete lock.items[0].price;
    const f = path.join(d, 'selection.lock.json');
    H.write(f, lock);
    const mock = path.join(d, 'mock-mcp.js');
    H.write(mock, MOCK_MCP.replace("LCSC_API_KEY: 'test-key'", "LCSC_API_KEY: 'wrong-key'"));
    const r = cp.spawnSync(process.execPath, [mock, S('fetch-price.js'), f, 'C2906290'],
      { encoding: 'utf8', timeout: 90000 });
    const out = JSON.parse((r.stdout || '').trim().split('\n').pop());
    H.eq(out.status, 1, 'key 无效必须非零退出');
    H.ok(/lc_agent\.html/.test(out.stderr), `应指向重新生成 key 的页面，实际：${(out.stderr || '').slice(0, 300)}`);
  } finally { H.rmrf(d); }
});

module.exports = s;
if (require.main === module) process.exit(s.runAll() ? 1 : 0);
