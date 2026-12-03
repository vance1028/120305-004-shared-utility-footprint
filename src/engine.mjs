// 共享动力站用能归集引擎 —— 纯函数，不持有状态。
// 输入为各数据流（数组），输出为计量证据、已证范围、份额与声明的核对结论。
// 时刻均为合成整数，区间一律半开 [from, to)。

export const REASONS = {
  'no-metering': '无计量覆盖',
  'meter-fault': '表计故障',
  'topology-change': '跨拓扑切换，累计量不可拆分',
  decrease: '读数回退，代次不可信',
  'common-unattributed': '共线期间只能证明总量，归属未证',
};

// 一个证据段的净用能：方向表为 进-回，累计表为差值。
const net = span => (span.in ?? span.total ?? 0) - (span.return ?? 0);

export function normalizeReading(m) {
  const r = { unit: m.unit, meter: m.id ?? m.meter, at: m.at };
  if (m.boot) r.boot = m.boot;
  if (m.directional) {
    r.in = m.directional.in;
    r.return = m.directional.return;
  } else if (m.total !== undefined) {
    r.total = m.total;
  }
  return r;
}

// 有效拓扑：checks 里的更正（kind=switch-time, newAt）把该单元最近一次切换的实际生效时刻改掉。
export function effectiveTopology(topology = [], checks = []) {
  const byUnit = new Map();
  for (const t of topology) {
    if (!byUnit.has(t.unit)) byUnit.set(t.unit, []);
    byUnit.get(t.unit).push({ from: t.at, line: t.line, corrected: false });
  }
  for (const spans of byUnit.values()) spans.sort((a, b) => a.from - b.from);
  for (const c of checks) {
    const spans = byUnit.get(c.unit);
    if (!spans || !spans.length) continue;
    const i = spans.length - 1;
    spans[i] = { ...spans[i], from: c.newAt, corrected: true };
    spans.sort((a, b) => a.from - b.from);
  }
  return byUnit;
}

export function lineAt(topo, unit, at) {
  const spans = topo.get(unit);
  if (!spans) return null;
  let line = null;
  for (const s of spans) {
    if (s.from <= at) line = s.line;
    else break;
  }
  return line;
}

// (from, to) 内部严格存在的切换时刻。
function switchTimes(topo, unit, from, to) {
  return (topo.get(unit) ?? []).filter(s => s.from > from && s.from < to).map(s => s.from);
}

// 计量证据：同一表计代次（同一 meter id）的相邻读数作差。
// 作差区间跨拓扑切换、跨故障期或读数回退时，累计量不可拆，记为不可归属段。
export function evidenceSpans(state) {
  const topo = effectiveTopology(state.topology, state.checks);
  const faults = state.faults ?? [];
  const byMeter = new Map();
  for (const raw of state.meters ?? []) {
    const r = normalizeReading(raw);
    if (!byMeter.has(r.meter)) byMeter.set(r.meter, []);
    byMeter.get(r.meter).push(r);
  }
  const spans = [];
  for (const [meter, list] of byMeter) {
    list.sort((a, b) => a.at - b.at);
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1];
      const b = list[i];
      if (a.unit !== b.unit || a.at === b.at) continue;
      const span = { unit: a.unit, meter, from: a.at, to: b.at };
      if (a.total !== undefined && b.total !== undefined) span.total = b.total - a.total;
      if (a.in !== undefined && b.in !== undefined) {
        span.in = b.in - a.in;
        span.return = (b.return ?? 0) - (a.return ?? 0);
      }
      if (span.total === undefined && span.in === undefined) continue; // 读数类型不一致，无法作差
      if ((span.total ?? 0) < 0 || (span.in ?? 0) < 0 || (span.return ?? 0) < 0) {
        spans.push({ ...span, line: null, reason: 'decrease' });
        continue;
      }
      if (faults.some(f => f.unit === a.unit && a.at < f.until && f.at < b.at)) {
        spans.push({ ...span, line: null, reason: 'meter-fault' });
        continue;
      }
      if (switchTimes(topo, a.unit, a.at, b.at).length) {
        spans.push({ ...span, line: null, reason: 'topology-change' });
        continue;
      }
      span.line = lineAt(topo, a.unit, a.at);
      spans.push(span);
    }
  }
  return spans;
}

// 回送池：支路方向表证出的回送量。回送测量不自动等同已转供另一线。
export function recoveryPools(state) {
  return evidenceSpans(state)
    .filter(s => s.line && (s.return ?? 0) > 0)
    .map(s => ({ line: s.line, meter: s.meter, from: s.from, to: s.to, qty: s.return }));
}

// 已签发给交付声明的回送节省（按 表计@区间 唯一），防止两个订单各发同一份。
export function consumedRecovery(state) {
  const used = new Set();
  for (const a of state.accounts ?? []) {
    if (a.kind !== 'delivered') continue;
    for (const s of a.savings ?? []) used.add(`${s.meter}:${s.from}:${s.to}`);
  }
  return used;
}

export function jobsById(jobs = []) {
  const map = new Map();
  for (const j of jobs) map.set(j.id, { ...(map.get(j.id) ?? {}), ...j });
  return map;
}

export function allocationsById(allocation = []) {
  const map = new Map();
  for (const a of allocation) map.set(a.id, { ...(map.get(a.id) ?? {}), ...a });
  return map;
}

export const overlaps = (w1, w2) => w1[0] < w2[1] && w2[0] < w1[1];

// 合同对该窗口的覆盖量（合同窗口须包住份额窗口）。
export function contractedQty(state, source, window) {
  return (state.contracts ?? [])
    .filter(c => c.source === source && c.window[0] <= window[0] && window[1] <= c.window[1])
    .reduce((sum, c) => sum + c.qty, 0);
}

// 同来源、窗口相交的已确认专属份额。
export function confirmedQty(state, source, window) {
  let sum = 0;
  for (const a of allocationsById(state.allocation).values()) {
    if (a.kind === 'confirmed' && a.source === source && overlaps(a.window, window)) sum += a.qty;
  }
  return sum;
}

function covers(spans, from, to) {
  let cursor = from;
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    if (s.from > cursor) return false;
    if (s.to > cursor) cursor = s.to;
    if (cursor >= to) return true;
  }
  return cursor >= to;
}

function complement(covered, from, to) {
  const sorted = covered
    .filter(([a, b]) => b > from && a < to)
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)])
    .sort((x, y) => x[0] - y[0]);
  const out = [];
  let cursor = from;
  for (const [a, b] of sorted) {
    if (a > cursor) out.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (cursor < to) out.push([cursor, to]);
  return out;
}

// 缺口按原因细分：故障/跨切换的不可归属段优先，其次是共线未拆分，其余为无计量。
function gapReasons(spans, g0, g1) {
  const blockers = spans
    .filter(s => s.from < g1 && g0 < s.to && (s.line === null || s.line === 'common'))
    .map(s => ({
      from: Math.max(s.from, g0),
      to: Math.min(s.to, g1),
      reason: s.line === 'common' ? 'common-unattributed' : s.reason,
    }));
  const order = { 'meter-fault': 0, 'topology-change': 1, decrease: 2, 'common-unattributed': 3 };
  blockers.sort((a, b) => a.from - b.from || order[a.reason] - order[b.reason]);
  const out = [];
  let cursor = g0;
  for (const b of blockers) {
    if (b.to <= cursor) continue;
    if (b.from > cursor) out.push({ from: cursor, to: b.from, reason: 'no-metering' });
    out.push({ from: Math.max(b.from, cursor), to: b.to, reason: b.reason });
    cursor = b.to;
  }
  if (cursor < g1) out.push({ from: cursor, to: g1, reason: 'no-metering' });
  return out.filter(g => g.from < g.to);
}

// 工单在窗口内的已证用能范围。
// 下限 = 本线表计证据之和（证据段须完整落在窗口内，累计量不可截断拆分）。
// 上限 = 主表（共线）总量 − 其他支线已证量；主表未覆盖整段时上限未证（null）。
export function provenRange(state, job, window) {
  const ws = Math.max(window?.[0] ?? job.start, job.start);
  const we = Math.min(window?.[1] ?? job.end, job.end);
  const spans = evidenceSpans(state);
  const inside = s => s.from >= ws && s.to <= we;
  const own = spans.filter(s => s.line === job.line && inside(s));
  const lower = own.reduce((sum, s) => sum + net(s), 0);
  const basis = own.map(s => ({ meter: s.meter, from: s.from, to: s.to, qty: net(s) }));

  const main = spans.filter(s => s.line === 'common' && inside(s));
  let upper = null;
  if (main.length && covers(main, ws, we)) {
    const others = spans.filter(s => s.line && s.line !== 'common' && s.line !== job.line && inside(s));
    upper = main.reduce((sum, s) => sum + net(s), 0) - others.reduce((sum, s) => sum + net(s), 0);
  }

  const gaps = [];
  for (const [g0, g1] of complement(own.map(s => [s.from, s.to]), ws, we)) {
    gaps.push(...gapReasons(spans, g0, g1));
  }
  return { window: [ws, we], lower, upper, basis, gaps };
}

// 声明核对：采购方可先拿到已证范围；要求特定供能源时列出当前还缺什么。
export function evaluateClaim(state, claim) {
  const job = jobsById(state.jobs).get(claim.job);
  if (!job || job.start === undefined || job.end === undefined) {
    return { ok: false, job: claim.job, missing: [`工单 ${claim.job} 缺少完整开停工记录`] };
  }
  const span = claim.span ?? [job.start, job.end];
  const r = provenRange(state, job, span);
  const missing = r.gaps.map(g => `[${g.from},${g.to}) ${REASONS[g.reason]}，须补采`);
  if (r.upper === null) missing.push('主表证据未覆盖整段，总量上限未证');
  let sourceCovered = 0;
  if (claim.requiresSource) {
    const allocs = [...allocationsById(state.allocation).values()]
      .filter(a => a.job === claim.job && a.source === claim.source);
    for (const a of allocs) {
      if (a.kind === 'confirmed' && a.window[0] <= span[0] && span[1] <= a.window[1]) sourceCovered += a.qty;
    }
    if (sourceCovered === 0) {
      const pending = allocs.filter(a => a.kind === 'request').map(a => a.id);
      missing.push(pending.length
        ? `可再生专属份额未确认（${pending.join('、')} 仍为预订）`
        : `没有 ${claim.source} 的专属份额`);
    } else if (sourceCovered < r.lower) {
      missing.push(`已确认份额 ${sourceCovered} 低于已证用量 ${r.lower}`);
    }
  }
  return {
    ok: missing.length === 0,
    job: claim.job,
    span,
    range: [r.lower, r.upper],
    basis: r.basis,
    gaps: r.gaps,
    sourceCovered,
    missing,
  };
}

// 后续订单引用已交付声明：原依据保留，给出哪段可用、哪段须补采、现有实物工件能否先交。
export function referenceAnswer(state, accountId, jobId) {
  const original = (state.accounts ?? []).find(a => a.id === accountId && a.kind === 'delivered');
  if (!original) return { ok: false, missing: [`声明 ${accountId} 不存在`] };
  const revisions = (state.accounts ?? []).filter(a => a.kind === 'revision' && a.of === accountId);
  const withdrawn = revisions.some(r => r.status === 'withdrawn');
  const answer = {
    ok: true,
    account: accountId,
    job: jobId,
    basis: original.recorded,
    energyRange: original.energyRange,
    revisions: revisions.map(r => ({ id: r.id, status: r.status, energyRange: r.energyRange, reason: r.reason })),
    deliverFirst: !withdrawn,
    usable: [],
    collect: [],
  };
  const job = jobsById(state.jobs).get(jobId);
  if (job && job.start !== undefined && job.end !== undefined) {
    const r = provenRange(state, job);
    answer.usable = r.basis;
    answer.collect = r.gaps;
  }
  return answer;
}
