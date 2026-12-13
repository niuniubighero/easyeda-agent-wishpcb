'use strict';
/** route.js — manual-assisted 与 auto 双策略布线。 */
const clientRoute = require('../client/route');

const TERMINAL = new Set(['completed', 'canceled', 'failed']);

function countRatlines(value) {
  if (Array.isArray(value)) return value.length;
  if (value && Array.isArray(value.ratlines)) return value.ratlines.length;
  if (value && Array.isArray(value.items)) return value.items.length;
  if (value && typeof value.count === 'number') return value.count;
  return null;
}

function normalizeStatus(value) {
  if (!value || typeof value !== 'object') return { state: 'unknown', progress: null };
  const state = value.state || value.status || 'unknown';
  return { state: String(state).toLowerCase(), progress: value.progress === undefined ? null : value.progress, error: value.error || null, partial: value.partial === true };
}

module.exports = {
  'route.apply': {
    requireDiskChange: false,
    async run(ctx, args) {
      const h = ctx.helpers;
      const strategy = ctx.plan.data.strategy || args.strategy || 'manual-assisted';
      const act = await h.activate(ctx, 'pcb', args.pcbUuid);
      if (!act.ok) return { ok: false, findings: act.findings };

      if (strategy !== 'auto') {
        const res = h.invoke(clientRoute.manualSource({ ratlineOptions: args.ratlineOptions || {} }), 'route.manual');
        if (!res.ok) return { ok: false, findings: [h.finding(res.code || 'X006', `人工辅助布线状态读取失败：${res.message}`, '检查 PCB 是否激活')], status: res.timeout ? 'unknown' : 'failed' };
        const ratlines = res.value ? res.value.ratlines : null;
        const unroutedCount = countRatlines(ratlines);
        const status = unroutedCount === 0 ? 'completed' : (unroutedCount === null ? 'unknown' : 'manual-required');
        h.writeEvidence('exec/route-result.json', { schema: 'pcb-exec/route/1', strategy: 'manual-assisted', status, jobId: null, ratlines, unroutedCount, note: status === 'completed' ? '未读到飞线，人工/辅助布线视为完成' : '自动布线未启用；必须完成人工/辅助布线后重新导出证据' });
        if (status !== 'completed') return { ok: false, findings: [h.finding('X006', `人工/辅助布线尚未完成，未布线对象数 ${unroutedCount === null ? '未获取' : unroutedCount}`, '完成布线后重新运行 route.apply 或导出证据')] };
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
        h.writeEvidence('exec/route-result.json', { schema: 'pcb-exec/route/1', strategy: 'auto', status: 'timeout-canceled', jobId, state: status.state, progress: status.progress, log });
        return { ok: false, status: 'unknown', findings: [h.finding('X005', `自动布线超过 ${timeoutMs}ms，已发起取消；几何状态未知`, '读回 PCB 证据并人工确认，不得自动重放')] };
      }

      const logRes = h.invoke(clientRoute.logSource({ jobId }), 'route.log');
      log = logRes.ok ? logRes.value : null;

      if (status.state !== 'completed') {
        h.writeEvidence('exec/route-result.json', { schema: 'pcb-exec/route/1', strategy: 'auto', status: status.state, jobId, progress: status.progress, error: status.error, partial: status.partial, log });
        return { ok: false, findings: [h.finding('X006', `自动布线终态为 ${status.state}`, '先用 placement.js propose 判断是否布局问题，再决定重试或人工布线', ['exec/route-result.json'])] };
      }

      const save = await h.saveBarrier(ctx, 'pcb', null);
      if (!save.ok) return { ok: false, findings: save.findings };
      const rb = await h.readback(ctx, ['pcbDrc', 'netlist', 'copper'], { pcbUuid: act.doc.uuid });
      if (!rb.ok) return { ok: false, findings: rb.findings };
      const unroutedCount = status.unroutedCount !== undefined ? status.unroutedCount : countRatlines(log && (log.ratlines || log.result));
      h.writeEvidence('exec/route-result.json', { schema: 'pcb-exec/route/1', strategy: 'auto', status: 'completed', jobId, progress: status.progress, unroutedCount, log });
      h.writeEvidence('exec/pcb-drc.json', { schema: 'pcb-exec/pcb-drc/1', result: rb.value.pcbDrc || null });
      if (rb.value.netlistDiff) h.writeEvidence('exec/netlist-diff.json', { schema: 'pcb-exec/netlist-diff/1', diff: rb.value.netlistDiff });
      if (rb.value.copper) {
        h.writeEvidence('exec/copper.json', { schema: 'pcb-exec/copper/1', ...rb.value.copper });
        h.writeEvidence('exec/pour.json', { schema: 'pcb-exec/pour/1', borders: rb.value.copper.pours, poured: rb.value.copper.poured, pouredCount: rb.value.copper.counts.poured });
      }
      return { ok: true, findings: [] };
    },
  },
};
