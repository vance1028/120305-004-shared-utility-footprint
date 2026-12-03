import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  effectiveTopology,
  lineAt,
  evidenceSpans,
  provenRange,
  recoveryPools,
  evaluateClaim,
  referenceAnswer,
  contractedQty,
  confirmedQty,
} from '../src/engine.mjs';

const input = JSON.parse(await readFile(fileURLToPath(new URL('../inputs.json', import.meta.url)), 'utf8'));
const seed = { contracts: [], faults: [], swaps: [], answers: [], notices: [], ...input };
const jobA = { id: 'A1', line: 'west', start: 8, end: 24 };
const jobB = { id: 'B1', line: 'east', start: 11, end: 26 };

test('拓扑更正从 newAt 起适用：m1 在 22 前仍属共线', () => {
  const topo = effectiveTopology(input.topology, input.checks);
  assert.equal(lineAt(topo, 'm1', 19), 'common');
  assert.equal(lineAt(topo, 'm1', 21), 'common');
  assert.equal(lineAt(topo, 'm1', 22), 'west');
  assert.equal(lineAt(topo, 'm2', 5), 'east');
});

test('种子资料中每块表只有一个读数，任何区间都还没有证据', () => {
  assert.deepEqual(evidenceSpans(seed), []);
  const r = provenRange(seed, jobA);
  assert.equal(r.lower, 0);
  assert.equal(r.upper, null);
  assert.deepEqual(r.gaps, [{ from: 8, to: 24, reason: 'no-metering' }]);
});

test('补交换表后两个代次各自可差：共线段与支线段分开归集', () => {
  const withSwap = {
    ...seed,
    meters: [
      ...input.meters,
      { unit: 'm1', id: 'm-4', at: 22, total: 262 },
      { unit: 'm1', id: 'm-3', at: 22, total: 0 },
    ],
  };
  const spans = evidenceSpans(withSwap);
  const common = spans.find(s => s.meter === 'm-4');
  assert.deepEqual([common.from, common.to, common.total, common.line], [18, 22, 12, 'common']);
  const west = spans.find(s => s.meter === 'm-3');
  assert.deepEqual([west.from, west.to, west.total, west.line], [22, 24, 15, 'west']);
  assert.equal(provenRange(withSwap, jobA).lower, 15);
});

test('换到支线后，旧来的累计报文不影响两条线的可用份额', () => {
  const withSwap = {
    ...seed,
    meters: [
      ...input.meters,
      { unit: 'm1', id: 'm-4', at: 22, total: 262 },
      { unit: 'm1', id: 'm-3', at: 22, total: 0 },
    ],
  };
  // 迟到的共线时代旧报文：只进共线池，不进任何支线
  const late = { ...withSwap, meters: [...withSwap.meters, { unit: 'm1', id: 'm-1', at: 6, total: 90 }] };
  assert.equal(provenRange(late, jobA).lower, 15);
  assert.equal(provenRange(late, jobB).lower, 0);
  assert.equal(provenRange(late, jobA).upper, null); // 共线证据未覆盖整段，上限仍未证
  // 没有换表基线时，跨切换的累计报文不可拆，两条线都拿不到
  const stray = { ...seed, meters: [...input.meters, { unit: 'm1', id: 'm-4', at: 23, total: 270 }] };
  assert.ok(evidenceSpans(stray).some(s => s.meter === 'm-4' && s.reason === 'topology-change'));
  assert.equal(provenRange(stray, jobA).lower, 0);
  assert.equal(provenRange(stray, jobB).lower, 0);
});

test('主表覆盖整段时封上限：上限 = 总量 − 其他支线已证量', () => {
  const state = {
    ...seed,
    topology: [
      { at: 0, unit: 'm9', line: 'common' },
      { at: 0, unit: 'mw', line: 'west' },
      { at: 0, unit: 'me', line: 'east' },
    ],
    checks: [],
    meters: [
      { unit: 'm9', id: 'g1', at: 10, total: 0 },
      { unit: 'm9', id: 'g1', at: 20, total: 100 },
      { unit: 'mw', id: 'g2', at: 10, total: 0 },
      { unit: 'mw', id: 'g2', at: 20, total: 30 },
      { unit: 'me', id: 'g3', at: 10, total: 0 },
      { unit: 'me', id: 'g3', at: 20, total: 20 },
    ],
  };
  const r = provenRange(state, { id: 'W', line: 'west', start: 10, end: 20 });
  assert.deepEqual([r.lower, r.upper], [30, 80]);
});

test('支表故障期的证据被剔除，缺口记为表计故障', () => {
  const east = {
    ...seed,
    meters: [
      ...input.meters,
      { unit: 'm2', id: 'm-2', at: 12, directional: { in: 5, return: 0 } },
      { unit: 'm2', id: 'm-2', at: 21, directional: { in: 40, return: 9 } },
    ],
  };
  assert.equal(provenRange(east, jobB, [12, 21]).lower, 26);
  const faulted = { ...east, faults: [{ id: 'ft-1', unit: 'm2', at: 15, until: 17 }] };
  const r = provenRange(faulted, jobB, [12, 21]);
  assert.equal(r.lower, 0);
  assert.ok(r.gaps.length > 0);
  assert.ok(r.gaps.every(g => g.reason === 'meter-fault'));
});

test('回送池只认本线证据，方向表分别给出进与回', () => {
  const east = {
    ...seed,
    meters: [
      ...input.meters,
      { unit: 'm2', id: 'm-2', at: 12, directional: { in: 5, return: 0 } },
      { unit: 'm2', id: 'm-2', at: 21, directional: { in: 40, return: 9 } },
    ],
  };
  assert.deepEqual(recoveryPools(east), [
    { line: 'east', meter: 'm-2', from: 12, to: 16, qty: 7 },
    { line: 'east', meter: 'm-2', from: 16, to: 21, qty: 2 },
  ]);
});

test('专属份额按合同覆盖核算，已确认量占用同来源同窗口额度', () => {
  const q = { ...seed, contracts: [{ id: 'ct-1', kind: 'contract', source: 'grid-green', window: [12, 21], qty: 15 }] };
  assert.equal(contractedQty(q, 'grid-green', [12, 21]), 15);
  assert.equal(confirmedQty(q, 'grid-green', [12, 21]), 10); // cert1 已确认 10
  assert.equal(contractedQty(q, 'grid-green', [0, 30]), 0); // 合同窗口包不住则不计
});

test('要求特定供能源的核对列出当前缺什么', () => {
  const crB = input.claims.find(c => c.id === 'crB');
  const r = evaluateClaim(seed, crB);
  assert.equal(r.ok, false);
  assert.ok(r.missing.some(m => m.includes('ask1') && m.includes('仍为预订')));
  assert.ok(r.missing.some(m => m.includes('须补采')));
  assert.ok(r.missing.some(m => m.includes('上限未证')));
});

test('已交付声明保留原依据，更正与修订都不改原记录', () => {
  const ans = referenceAnswer(seed, 's1', 'A1');
  assert.equal(ans.basis, 'm-1');
  assert.deepEqual(ans.energyRange, [20, 25]);
  assert.equal(ans.deliverFirst, true);
  const corrected = { ...seed, checks: [...input.checks, { id: 'ck-x', kind: 'switch-time', unit: 'm1', newAt: 21 }] };
  assert.equal(referenceAnswer(corrected, 's1', 'A1').basis, 'm-1');
  const withdrawn = { ...seed, accounts: [...input.accounts, { id: 'rv-1', kind: 'revision', of: 's1', status: 'withdrawn' }] };
  const held = referenceAnswer(withdrawn, 's1', 'A1');
  assert.equal(held.deliverFirst, false);
  assert.equal(held.basis, 'm-1');
});
