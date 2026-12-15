'use strict';
/**
 * route.js — manual-assisted 与 auto 双策略布线。
 *
 * manual-assisted 的终态**只能**由真实飞线证据推出：
 * `PCB_Document.getCalculatingRatlineStatus()` 必须为 `active`，
 * `PCB_Document.getRatlines()` 必须完整翻页到 `hasMore=false`，权威计数取 `total`
 * （没有 total 才用累计 items 条数）。判定细节与真实采样见 `lib/ratlines.js`。
 *
 * 三条硬规则：
 *   1. 空 items 不等于 0 飞线（cursor 越界时客户端返回 items:[] 而 total 仍是真实数量）。
 *   2. null / undefined / API 不支持 / 飞线计算未开 / 结构解析不了 → status=unknown，阻断。
 *   3. manual-required 不是完成，任何门禁都不得放行。
 */
const clientRoute = require('../client/route');
const ratlines = require('../lib/ratlines');
const padGeometry = require('../lib/pad-geometry');

const TERMINAL = new Set(['completed', 'canceled', 'failed']);
const SCHEMA = 'pcb-exec/route/2';

function normalizeStatus(value) {
  if (!value || typeof value !== 'object') return { state: 'unknown', progress: null };
  const state = value.state || value.status || 'unknown';
  return { state: String(state).toLowerCase(), progress: value.progress === undefined ? null : value.progress, error: value.error || null, partial: value.partial === true };
}

/** 把 lib/ratlines 的判定结果落成 exec/route-result.json 的证据体。 */
function manualEvidence(norm, extra = {}) {
  const note = norm.status === 'completed'
    ? '飞线计算 active，getRatlines 完整翻页后权威计数为 0，人工/辅助布线视为完成'
    : (norm.status === 'manual-required'
      ? `仍有 ${norm.unroutedCount} 条飞线（来源：${norm.countSource}）；manual-required 不是完成`
      : `未布线数量无法判定：${norm.reason}`);
  return Object.assign({
    schema: SCHEMA,
    strategy: 'manual-assisted',
    status: norm.status,
    jobId: null,
    unroutedCount: norm.unroutedCount,
    unroutedCountSource: norm.countSource,
    ratlineCalculatingStatus: norm.calculatingStatus,
    ratlinePages: norm.pages,
    ratlineTotal: norm.total,
    ratlineAccumulated: norm.accumulated,
    ratlineHasMore: norm.hasMore,
    ratlineTruncated: norm.truncated,
    ratlineNets: norm.nets,
    ratlines: norm.ratlines,
    reason: norm.reason || null,
    note,
  }, extra);
}

module.exports = {
  'route.apply': {
    requireDiskChange: false,
    async run(ctx, args) {
      const h = ctx.helpers;
      const strategy = ctx.plan.data.strategy || args.strategy || 'manual-assisted';
      const act = await h.activate(ctx, 'pcb', args.pcbUuid);
      if (!act.ok) return { ok: false, findings: act.findings };

      const ratlineArgs = { limit: args.ratlineLimit, maxPages: args.ratlineMaxPages };

      if (strategy !== 'auto') {
        const res = h.invoke(clientRoute.manualSource(ratlineArgs), 'route.manual');
        if (!res.ok) {
          // 读不到飞线 ≠ 没有飞线。超时保持 UNKNOWN，绝不自动重放。
          const norm = ratlines.normalize(null);
          h.writeEvidence('exec/route-result.json', manualEvidence(norm, {
            readError: { code: res.code || 'CLIENT_ERROR', message: res.message, timeout: res.timeout === true },
          }));
          return {
            ok: false,
            status: res.timeout ? 'unknown' : 'failed',
            findings: [h.finding(res.code || 'X006', `人工辅助布线状态读取失败：${res.message}`, res.timeout ? '超时状态未知；飞线读取为只读操作，修复后可重跑，不得当作已布通' : '检查 PCB 是否已激活（getRatlines 需要活动画布）', ['exec/route-result.json'])],
          };
        }
        const norm = ratlines.normalize(res.value);
        h.writeEvidence('exec/route-result.json', manualEvidence(norm));
        if (norm.status !== 'completed') {
          const msg = norm.status === 'manual-required'
            ? `人工/辅助布线尚未完成，未布线飞线数 ${norm.unroutedCount}（网络：${(norm.nets || []).slice(0, 8).join(', ') || '未获取'}）`
            : `未布线数量无法判定：${norm.reason}`;
          return {
            ok: false,
            status: norm.status === 'unknown' ? 'unknown' : undefined,
            findings: [h.finding('X006', msg, norm.status === 'manual-required'
              ? '先跑 placement.js propose 判断是否布局问题；完成人工/辅助布线后重新运行 route.apply 导出证据'
              : '确认 PCB 已激活、飞线计算已开启（getCalculatingRatlineStatus=active）、客户端版本支持 getRatlines；不得把未获取当作 0', ['exec/route-result.json'])],
          };
        }
        return { ok: true, findings: [] };
      }

      const start = h.invoke(clientRoute.startSource({ props: args.props || {} }), 'route.start');
      if (!start.ok) return { ok: false, findings: [h.finding(start.code || 'X006', `自动布线启动失败：${start.message}`, '检查 PCB 是否激活与 engineConfig 参数')], status: start.timeout ? 'unknown' : 'failed' };
      const jobId = start.value && start.value.jobId;
      const intervalMs = args.pollIntervalMs || 2000;
      const timeoutMs = args.timeoutMs || 600000;
      const deadline = Date.now() + timeoutMs;
      let status = { state: 'running', progress: 0 };
      let log = null;
      let timedOut = false;

      while (!TERMINAL.has(status.state)) {
        if (Date.now() >= deadline) { timedOut = true; break; }
        await h.sleep(intervalMs);
        const s = h.invoke(clientRoute.statusSource({ jobId }), 'route.status');
        if (!s.ok) {
          status = { state: 'unknown', error: { code: s.code, message: s.message } };
          break;
        }
        status = normalizeStatus(s.value);
      }

      if (timedOut) {
        h.invoke(clientRoute.cancelSource({ jobId }), 'route.cancel');
        const l = h.invoke(clientRoute.logSource({ jobId }), 'route.log');
        log = l.ok ? l.value : null;
        h.writeEvidence('exec/route-result.json', { schema: SCHEMA, strategy: 'auto', status: 'timeout-canceled', jobId, state: status.state, progress: status.progress, unroutedCount: null, log, note: '超时取消；几何与未布线数量均未获取' });
        return { ok: false, status: 'unknown', findings: [h.finding('X005', `自动布线超过 ${timeoutMs}ms，已发起取消；几何状态未知`, '读回 PCB 证据并人工确认，不得自动重放')] };
      }

      const logRes = h.invoke(clientRoute.logSource({ jobId }), 'route.log');
      log = logRes.ok ? logRes.value : null;

      if (status.state !== 'completed') {
        h.writeEvidence('exec/route-result.json', { schema: SCHEMA, strategy: 'auto', status: status.state, jobId, progress: status.progress, unroutedCount: null, error: status.error, partial: status.partial, log, note: `作业终态 ${status.state}；未布线数量未获取` });
        return { ok: false, findings: [h.finding('X006', `自动布线终态为 ${status.state}`, '先用 placement.js propose 判断是否布局问题，再决定重试或人工布线', ['exec/route-result.json'])] };
      }

      const save = await h.saveBarrier(ctx, 'pcb', null);
      if (!save.ok) return { ok: false, findings: save.findings };
      const rb = await h.readback(ctx, ['pcbDrc', 'netlist', 'copper'], { pcbUuid: act.doc.uuid });
      if (!rb.ok) return { ok: false, findings: rb.findings };

      // 作业 completed 只说明引擎停了，不说明布通。未布线数量必须来自真实飞线读回。
      const rlRes = h.invoke(clientRoute.manualSource(ratlineArgs), 'route.manual');
      const norm = rlRes.ok ? ratlines.normalize(rlRes.value) : ratlines.normalize(null);
      const autoStatus = norm.status === 'completed' ? 'completed' : (norm.status === 'manual-required' ? 'manual-required' : 'unknown');
      h.writeEvidence('exec/route-result.json', {
        schema: SCHEMA,
        strategy: 'auto',
        status: autoStatus,
        jobId,
        progress: status.progress,
        unroutedCount: norm.unroutedCount,
        unroutedCountSource: norm.countSource,
        ratlineCalculatingStatus: norm.calculatingStatus,
        ratlineTotal: norm.total,
        ratlineAccumulated: norm.accumulated,
        ratlineTruncated: norm.truncated,
        ratlineNets: norm.nets,
        ratlines: norm.ratlines,
        reason: norm.reason || (rlRes.ok ? null : `飞线读取失败：${rlRes.code} ${rlRes.message}`),
        log,
        note: autoStatus === 'completed' ? '作业完成且飞线权威计数为 0' : `作业终态 completed，但飞线证据判定为 ${autoStatus}`,
      });
      h.writeEvidence('exec/pcb-drc.json', { schema: 'pcb-exec/pcb-drc/1', result: rb.value.pcbDrc || null });
      if (rb.value.netlistDiff) h.writeEvidence('exec/netlist-diff.json', { schema: 'pcb-exec/netlist-diff/1', diff: rb.value.netlistDiff });
      if (rb.value.copper) {
        // 与 ops/pcb.js、ops/readback.js 一致：写证据前统一规范化焊盘几何，
        // 否则 auto 路径会产出没有 mount/holeDiameter 的 copper.json（旧结构假绿）。
        const copper = padGeometry.normalizeCopper(rb.value.copper);
        h.writeEvidence('exec/copper.json', { schema: 'pcb-exec/copper/1', ...copper });
        h.writeEvidence('exec/pour.json', { schema: 'pcb-exec/pour/1', borders: copper.pours, poured: copper.poured, pouredCount: copper.counts.poured });
      }
      if (autoStatus !== 'completed') {
        return {
          ok: false,
          status: autoStatus === 'unknown' ? 'unknown' : undefined,
          findings: [h.finding('X006', autoStatus === 'manual-required'
            ? `自动布线作业完成但仍有 ${norm.unroutedCount} 条飞线`
            : `自动布线作业完成，但未布线数量无法判定：${norm.reason}`, '先跑 placement.js propose 判断是否布局问题，再决定重试或人工布线', ['exec/route-result.json'])],
        };
      }
      return { ok: true, findings: [] };
    },
  },
};
