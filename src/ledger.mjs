// 台账：把各终端提交的动作落成追加式记录。
// 协议形状错误抛 ValidationError（回 error）；业务规则不满足记 notices 流（回执可见标识）。
import {
  REASONS,
  jobsById,
  allocationsById,
  evaluateClaim,
  referenceAnswer,
  recoveryPools,
  consumedRecovery,
  contractedQty,
  confirmedQty,
} from './engine.mjs';

export const STREAMS = [
  'topology', 'meters', 'jobs', 'allocation', 'accounts', 'checks', 'claims',
  'contracts', 'faults', 'swaps', 'answers', 'notices',
];

export class ValidationError extends Error {}

export function createLedger(seed = {}) {
  const streams = {};
  for (const name of STREAMS) {
    streams[name] = Array.isArray(seed[name]) ? seed[name].map(r => ({ ...r })) : [];
  }
  return { streams, seq: 0 };
}

const need = (cond, msg) => { if (!cond) throw new ValidationError(msg); };
const isWindow = w => Array.isArray(w) && w.length === 2 && w.every(Number.isFinite) && w[0] < w[1];
const isRange = r => Array.isArray(r) && r.length === 2 && r.every(Number.isFinite) && r[0] <= r[1];
const isDirectional = d => d && Number.isFinite(d.in) && Number.isFinite(d.return);

function nextId(ledger, prefix) {
  ledger.seq += 1;
  return `${prefix}-${ledger.seq}`;
}

function push(ledger, stream, record) {
  ledger.streams[stream].push(record);
  return { stream, index: ledger.streams[stream].length - 1, record };
}

function notice(ledger, about, reason, extra = {}) {
  return push(ledger, 'notices', { id: nextId(ledger, 'n'), kind: 'notice', about, reason, ...extra });
}

function meterRecord(unit, id, at, reading) {
  const record = { unit, id, at };
  if (reading.boot) record.boot = reading.boot;
  if (isDirectional(reading.directional)) record.directional = { in: reading.directional.in, return: reading.directional.return };
  else record.total = reading.total;
  return record;
}

const handlers = {
  // ---- 计量端 ----
  reading(ledger, d) {
    need(typeof d.unit === 'string' && d.unit, 'reading 须含 unit');
    need(typeof d.id === 'string' && d.id, 'reading 须含表计 id');
    need(Number.isFinite(d.at), 'reading 须含数值 at');
    need(Number.isFinite(d.total) || isDirectional(d.directional), 'reading 须含 total 或 directional.in/return');
    return [push(ledger, 'meters', meterRecord(d.unit, d.id, d.at, d))];
  },

  // 补交换表：旧表末读数与新表起读数同台登记，两个代次各自可差。
  'meter-swap'(ledger, d) {
    need(typeof d.unit === 'string' && d.unit, 'meter-swap 须含 unit');
    need(Number.isFinite(d.at), 'meter-swap 须含数值 at');
    need(typeof d.oldMeter === 'string' && d.oldMeter, 'meter-swap 须含 oldMeter');
    need(typeof d.newMeter === 'string' && d.newMeter, 'meter-swap 须含 newMeter');
    const out = [push(ledger, 'swaps', {
      id: d.id ?? nextId(ledger, 'sw'), kind: 'meter-swap',
      unit: d.unit, at: d.at, oldMeter: d.oldMeter, newMeter: d.newMeter,
    })];
    for (const [meter, reading] of [[d.oldMeter, d.oldReading], [d.newMeter, d.newReading]]) {
      if (!reading) continue;
      need(Number.isFinite(reading.total) || isDirectional(reading.directional),
        'meter-swap 的换表读数须含 total 或 directional');
      out.push(push(ledger, 'meters', meterRecord(d.unit, meter, d.at, reading)));
    }
    return out;
  },

  'meter-fault'(ledger, d) {
    need(typeof d.unit === 'string' && d.unit, 'meter-fault 须含 unit');
    need(Number.isFinite(d.at) && Number.isFinite(d.until) && d.at < d.until, 'meter-fault 须含 at < until');
    return [push(ledger, 'faults', { id: d.id ?? nextId(ledger, 'ft'), kind: 'meter-fault', unit: d.unit, at: d.at, until: d.until })];
  },

  // 来源更正：实际连接切换从 newAt 起适用；已交付声明的原依据不受影响。
  'source-correction'(ledger, d) {
    need(typeof d.unit === 'string' && d.unit, 'source-correction 须含 unit');
    need(Number.isFinite(d.newAt), 'source-correction 须含数值 newAt');
    return [push(ledger, 'checks', { id: d.id ?? nextId(ledger, 'ck'), kind: 'switch-time', unit: d.unit, newAt: d.newAt })];
  },

  // ---- 工位 ----
  'job-start'(ledger, d) {
    need(typeof d.id === 'string' && d.id, 'job-start 须含工单 id');
    need(typeof d.line === 'string' && d.line, 'job-start 须含 line');
    need(Number.isFinite(d.at), 'job-start 须含数值 at');
    const existing = jobsById(ledger.streams.jobs).get(d.id);
    if (existing?.start !== undefined) return [notice(ledger, d.id, `工单 ${d.id} 已开工`)];
    return [push(ledger, 'jobs', { id: d.id, line: d.line, start: d.at })];
  },

  'job-stop'(ledger, d) {
    need(typeof d.id === 'string' && d.id, 'job-stop 须含工单 id');
    need(Number.isFinite(d.at), 'job-stop 须含数值 at');
    const existing = jobsById(ledger.streams.jobs).get(d.id);
    if (!existing || existing.start === undefined) return [notice(ledger, d.id, `工单 ${d.id} 尚未开工`)];
    if (existing.end !== undefined) return [notice(ledger, d.id, `工单 ${d.id} 已停工`)];
    if (d.at <= existing.start) return [notice(ledger, d.id, '停工时刻须晚于开工时刻')];
    return [push(ledger, 'jobs', { id: d.id, end: d.at })];
  },

  // 用能资格预订：明确来源、窗口与能否改期。
  reserve(ledger, d) {
    need(typeof d.id === 'string' && d.id, 'reserve 须含 id');
    need(typeof d.job === 'string' && d.job, 'reserve 须含 job');
    need(typeof d.source === 'string' && d.source, 'reserve 须含 source');
    need(isWindow(d.window), 'reserve 须含 [起,止) window');
    need(Number.isFinite(d.qty) && d.qty > 0, 'reserve 须含正数 qty');
    if (!jobsById(ledger.streams.jobs).has(d.job)) return [notice(ledger, d.id, `工单 ${d.job} 不存在`)];
    if (allocationsById(ledger.streams.allocation).has(d.id)) return [notice(ledger, d.id, `份额 ${d.id} 已存在`)];
    return [push(ledger, 'allocation', {
      id: d.id, kind: 'request', job: d.job, source: d.source,
      window: [...d.window], qty: d.qty, reschedulable: d.reschedulable === true,
    })];
  },

  claim(ledger, d) {
    need(typeof d.id === 'string' && d.id, 'claim 须含 id');
    need(typeof d.job === 'string' && d.job, 'claim 须含 job');
    if (d.requiresSource) {
      need(typeof d.source === 'string' && d.source, '要求来源的声明须含 source');
      need(isWindow(d.span), '要求来源的声明须含 span');
    }
    if (d.span !== undefined) need(isWindow(d.span), 'claim 的 span 须为 [起,止)');
    if (ledger.streams.claims.some(c => c.id === d.id)) return [notice(ledger, d.id, `声明请求 ${d.id} 已存在`)];
    return [push(ledger, 'claims', {
      id: d.id, kind: d.kind ?? 'energy-scope', job: d.job,
      requiresSource: d.requiresSource === true,
      ...(d.source && { source: d.source }),
      ...(d.span && { span: [...d.span] }),
    })];
  },

  // ---- 交付方 ----
  contract(ledger, d) {
    need(typeof d.source === 'string' && d.source, 'contract 须含 source');
    need(isWindow(d.window), 'contract 须含 [起,止) window');
    need(Number.isFinite(d.qty) && d.qty > 0, 'contract 须含正数 qty');
    return [push(ledger, 'contracts', {
      id: d.id ?? nextId(ledger, 'ct'), kind: 'contract',
      source: d.source, window: [...d.window], qty: d.qty,
    })];
  },

  // 确认预订：同来源同窗口的已确认量不得超出合同覆盖；可部分确认（qty 小于预订量）。
  confirm(ledger, d) {
    need(typeof d.id === 'string' && d.id, 'confirm 须含份额 id');
    const alloc = allocationsById(ledger.streams.allocation).get(d.id);
    if (!alloc) return [notice(ledger, d.id, `份额 ${d.id} 不存在`)];
    if (alloc.kind === 'confirmed') return [notice(ledger, d.id, `份额 ${d.id} 已确认`)];
    const qty = d.qty ?? alloc.qty;
    need(Number.isFinite(qty) && qty > 0 && qty <= alloc.qty, 'confirm 的 qty 须为不超过预订量的正数');
    const available = contractedQty(ledger.streams, alloc.source, alloc.window)
      - confirmedQty(ledger.streams, alloc.source, alloc.window);
    if (qty > available) {
      return [notice(ledger, d.id,
        `${alloc.source} 在 [${alloc.window[0]},${alloc.window[1]}) 可用 ${available}，不足 ${qty}`,
        { available, needed: qty })];
    }
    return [push(ledger, 'allocation', { ...alloc, kind: 'confirmed', qty })];
  },

  reschedule(ledger, d) {
    need(typeof d.id === 'string' && d.id, 'reschedule 须含份额 id');
    need(isWindow(d.window), 'reschedule 须含新 window');
    const alloc = allocationsById(ledger.streams.allocation).get(d.id);
    if (!alloc) return [notice(ledger, d.id, `份额 ${d.id} 不存在`)];
    if (alloc.reschedulable !== true) return [notice(ledger, d.id, `份额 ${d.id} 约定不可改期`)];
    return [push(ledger, 'allocation', { ...alloc, window: [...d.window], rescheduledFrom: alloc.window })];
  },

  // 交付声明：只签已证范围；上限未证时只能按已证量签（上下限相等）；
  // 要求来源时须有已确认专属份额；回送节省凭本线回送证据且不得重复签发。
  deliver(ledger, d) {
    need(typeof d.claim === 'string' && d.claim, 'deliver 须含 claim');
    need(typeof d.account === 'string' && d.account, 'deliver 须含 account');
    need(isRange(d.energyRange), 'deliver 须含 energyRange [下,上]');
    if (d.span !== undefined) need(isWindow(d.span), 'deliver 的 span 须为 [起,止)');
    const claim = [...ledger.streams.claims].reverse().find(c => c.id === d.claim);
    if (!claim) return [notice(ledger, d.account, `声明请求 ${d.claim} 不存在`)];
    if (ledger.streams.accounts.some(a => a.id === d.account && a.kind === 'delivered')) {
      return [notice(ledger, d.account, `声明 ${d.account} 已交付`)];
    }
    const job = jobsById(ledger.streams.jobs).get(claim.job);
    if (!job || job.start === undefined || job.end === undefined) {
      return [notice(ledger, d.account, `工单 ${claim.job} 缺少完整开停工记录`)];
    }
    const span = d.span ?? claim.span ?? [job.start, job.end];
    const r = evaluateClaim(ledger.streams, { ...claim, span });
    const [lo, hi] = d.energyRange;
    const problems = r.gaps.map(g => `[${g.from},${g.to}) ${REASONS[g.reason]}，须补采`);
    if (lo < r.range[0]) problems.push(`下限 ${lo} 低于已证 ${r.range[0]}`);
    if (r.range[1] === null) {
      if (hi !== lo) problems.push('总量上限未证，只能按已证量签发（上下限须相等）');
    } else if (hi > r.range[1]) {
      problems.push(`上限 ${hi} 超出已证 ${r.range[1]}`);
    }
    if (claim.requiresSource && r.sourceCovered === 0) {
      problems.push(`缺少 ${claim.source} 的已确认专属份额`);
    }
    const savings = [];
    if (d.savings?.length) {
      const pools = recoveryPools(ledger.streams);
      const used = consumedRecovery(ledger.streams);
      for (const s of d.savings) {
        const key = `${s.meter}:${s.from}:${s.to}`;
        const pool = pools.find(p => `${p.meter}:${p.from}:${p.to}` === key);
        if (!pool) { problems.push(`无 ${s.meter}@[${s.from},${s.to}) 的回送证据`); continue; }
        if (pool.line !== job.line) { problems.push(`回送证据属 ${pool.line} 线，不能签给 ${job.line} 线订单`); continue; }
        if (used.has(key)) { problems.push(`回送节省 ${s.meter}@[${s.from},${s.to}) 已签发，不能给两个订单各发同一份`); continue; }
        savings.push(pool);
      }
    }
    if (problems.length) {
      return [notice(ledger, d.account, `声明不予交付：${problems.join('；')}`, { claim: claim.id })];
    }
    return [push(ledger, 'accounts', {
      id: d.account, job: claim.job, kind: 'delivered',
      energyRange: [...d.energyRange], span,
      recorded: r.basis.map(b => b.meter).join('+') || 'none',
      basis: r.basis,
      of: claim.id,
      ...(claim.requiresSource && { source: claim.source, sourceCovered: r.sourceCovered }),
      ...(savings.length && { savings }),
    })];
  },

  // 修订：只追加 revision 记录，原交付记录及其依据保持不变。
  revise(ledger, d) {
    need(typeof d.account === 'string' && d.account, 'revise 须含 account');
    if (d.energyRange !== undefined) need(isRange(d.energyRange), 'revise 的 energyRange 须为 [下,上]');
    if (!ledger.streams.accounts.some(a => a.id === d.account && a.kind === 'delivered')) {
      return [notice(ledger, d.account, `声明 ${d.account} 不存在，无法修订`)];
    }
    return [push(ledger, 'accounts', {
      id: nextId(ledger, 'rv'), kind: 'revision', of: d.account,
      ...(d.energyRange && { energyRange: [...d.energyRange] }),
      ...(d.status && { status: d.status }),
      reason: d.reason ?? '修订',
    })];
  },

  // ---- 声明接收方 ----
  // 先核对：按当前证据给出已证范围与缺口，不产生任何承诺。
  recheck(ledger, d) {
    need(typeof d.claim === 'string' && d.claim, 'recheck 须含 claim');
    const claim = [...ledger.streams.claims].reverse().find(c => c.id === d.claim);
    if (!claim) return [notice(ledger, d.claim, `声明请求 ${d.claim} 不存在`)];
    return [push(ledger, 'answers', {
      id: nextId(ledger, 'ans'), kind: 'answer', of: claim.id,
      ...evaluateClaim(ledger.streams, claim),
    })];
  },

  reference(ledger, d) {
    need(typeof d.account === 'string' && d.account, 'reference 须含 account');
    need(typeof d.job === 'string' && d.job, 'reference 须含 job');
    const answer = referenceAnswer(ledger.streams, d.account, d.job);
    if (!answer.ok) return [notice(ledger, d.account, answer.missing.join('；'))];
    return [push(ledger, 'answers', { id: nextId(ledger, 'ans'), kind: 'reference-answer', ...answer })];
  },
};

export function apply(ledger, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ValidationError('data 必须是对象');
  const handler = handlers[data.kind];
  if (!handler) throw new ValidationError(`未知动作 ${data.kind}`);
  return handler(ledger, data);
}
