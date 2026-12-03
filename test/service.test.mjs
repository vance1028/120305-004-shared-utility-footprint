import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLedger } from '../src/ledger.mjs';
import { openService } from '../tools/service.mjs';

const fixture = fileURLToPath(new URL('../inputs.json', import.meta.url));
const program = fileURLToPath(new URL('../tools/service.mjs', import.meta.url));
const input = JSON.parse(await readFile(fixture, 'utf8'));

async function startService(t) {
  const ledger = createLedger(input);
  const service = openService(ledger);
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  return service.address().port;
}

async function exchange(port, request) {
  const peer = createConnection({ host: '127.0.0.1', port });
  peer.setTimeout(2000, () => peer.destroy(new Error('服务未应答')));
  const lines = createInterface({ input: peer });
  peer.on('error', () => {});
  try {
    const answer = Promise.race([once(lines, 'line'), once(peer, 'close').then(() => { throw new Error('应答前断开'); })]);
    peer.write(JSON.stringify(request) + '\n');
    return JSON.parse((await answer)[0]);
  } finally {
    lines.close();
    peer.destroy();
  }
}

let seq = 0;
const submit = (port, data) => exchange(port, { op: 'submit', id: `t-${++seq}`, data });
const readAll = async (port, stream) => {
  const page = await exchange(port, { op: 'read', stream, cursor: 0, size: 100 });
  assert.equal(page.kind, 'page');
  return page.records;
};
const lastAnswer = async (port, of) => (await readAll(port, 'answers')).filter(a => a.of === of).at(-1);
const lastNotice = async port => (await readAll(port, 'notices')).at(-1);

test('设备服务进程监听回环端口并输出 port', { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, [program, fixture], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
  });
  const logs = createInterface({ input: child.stdout });
  const first = await Promise.race([once(logs, 'line'), exited.then(() => { throw new Error('服务无法启动'); })]);
  const { port } = JSON.parse(first[0]);
  assert.ok(port > 0);
  const receipt = await exchange(port, { op: 'submit', id: 'boot-1', data: { kind: 'reading', unit: 'm2', id: 'm-2', at: 11, directional: { in: 0, return: 0 } } });
  assert.equal(receipt.kind, 'receipt');
  assert.equal(receipt.id, 'boot-1');
  assert.deepEqual(receipt.appended, [{ stream: 'meters', index: input.meters.length }]);
});

test('协议校验：坏报文回 error，流读取与替身一致', async t => {
  const port = await startService(t);
  assert.match((await exchange(port, { op: 'read', stream: 'meters', cursor: 4000, size: 1 })).error, /游标/);
  assert.match((await exchange(port, { op: 'submit', id: 'x', data: { kind: 'nope' } })).error, /未知动作/);
  assert.match((await exchange(port, { op: 'submit', id: 'x', data: { kind: 'reading' } })).error, /unit/);
  const page = await exchange(port, { op: 'read', stream: 'meters', cursor: 0, size: 2 });
  assert.deepEqual(page.records, input.meters.slice(0, 2));
  assert.equal(page.end, false);
});

test('预订、来件、核对、确认、交付、修订、引用全流程实办', { timeout: 10000 }, async t => {
  const port = await startService(t);

  // 1. 采购方先核对 crA：种子状态什么都还没证
  await submit(port, { kind: 'recheck', claim: 'crA' });
  let ans = await lastAnswer(port, 'crA');
  assert.deepEqual(ans.range, [0, null]);
  assert.ok(ans.missing.some(m => m.includes('须补采')));

  // 2. 计量端-西补交换表：m-4 末读数 262，新表 m-3 起读 0
  const swap = await submit(port, {
    kind: 'meter-swap', unit: 'm1', at: 22, oldMeter: 'm-4', newMeter: 'm-3',
    oldReading: { total: 262 }, newReading: { total: 0 },
  });
  assert.equal(swap.appended.length, 3); // swaps + 两条 meters

  // 3. 再核对 crA：西线 [22,24) 已证 15，共线段只能证总量
  await submit(port, { kind: 'recheck', claim: 'crA' });
  ans = await lastAnswer(port, 'crA');
  assert.deepEqual(ans.range, [15, null]);
  assert.ok(ans.missing.some(m => m.includes('[8,18)') && m.includes('无计量覆盖')));
  assert.ok(ans.missing.some(m => m.includes('[18,22)') && m.includes('共线')));

  // 4. 交付方按已证段先交付 s2
  await submit(port, { kind: 'deliver', claim: 'crA', account: 's2', span: [22, 24], energyRange: [15, 15] });
  const s2 = (await readAll(port, 'accounts')).find(a => a.id === 's2');
  assert.equal(s2.kind, 'delivered');
  assert.equal(s2.recorded, 'm-3');

  // 5. 计量端-东补方向表读数，东线 [12,21) 证出 26、回送 9
  await submit(port, { kind: 'reading', unit: 'm2', id: 'm-2', at: 12, directional: { in: 5, return: 0 } });
  await submit(port, { kind: 'reading', unit: 'm2', id: 'm-2', at: 21, directional: { in: 40, return: 9 } });

  // 6. 合同 15 不足以确认 ask1 的 8（cert1 已占 10），部分确认 5
  await submit(port, { kind: 'contract', id: 'ct-1', source: 'grid-green', window: [12, 21], qty: 15 });
  let receipt = await submit(port, { kind: 'confirm', id: 'ask1' });
  assert.equal(receipt.notices.length, 1);
  assert.match((await lastNotice(port)).reason, /可用 5，不足 8/);
  await submit(port, { kind: 'confirm', id: 'ask1', qty: 5 });
  assert.equal((await readAll(port, 'allocation')).filter(a => a.id === 'ask1').at(-1).kind, 'confirmed');

  // 7. 核对 crB：已确认份额 5 低于已证用量 26
  await submit(port, { kind: 'recheck', claim: 'crB' });
  ans = await lastAnswer(port, 'crB');
  assert.ok(ans.missing.some(m => m.includes('已确认份额 5 低于已证用量 26')));

  // 8. 补合同、新预订并确认，绿色专属量凑齐 26
  await submit(port, { kind: 'contract', id: 'ct-2', source: 'grid-green', window: [12, 21], qty: 25 });
  await submit(port, { kind: 'reserve', id: 'ask2', job: 'B1', source: 'grid-green', window: [12, 21], qty: 21 });
  receipt = await submit(port, { kind: 'confirm', id: 'ask2' });
  assert.equal(receipt.notices.length, 0);
  await submit(port, { kind: 'recheck', claim: 'crB' });
  ans = await lastAnswer(port, 'crB');
  assert.equal(ans.sourceCovered, 26);
  assert.deepEqual(ans.missing, ['主表证据未覆盖整段，总量上限未证']);

  // 9. 交付 crB：上限未证只能按已证量签；回送节省凭东线证据签发
  await submit(port, {
    kind: 'deliver', claim: 'crB', account: 's3', span: [12, 21], energyRange: [26, 26],
    savings: [{ meter: 'm-2', from: 12, to: 16 }],
  });
  const s3 = (await readAll(port, 'accounts')).find(a => a.id === 's3');
  assert.equal(s3.kind, 'delivered');
  assert.equal(s3.sourceCovered, 26);
  assert.deepEqual(s3.savings, [{ line: 'east', meter: 'm-2', from: 12, to: 16, qty: 7 }]);

  // 10. 同一份回送节省不能再签给第二个订单，也不能跨线签
  await submit(port, { kind: 'claim', id: 'crB2', job: 'B1', span: [12, 21] });
  await submit(port, {
    kind: 'deliver', claim: 'crB2', account: 's4', span: [12, 21], energyRange: [26, 26],
    savings: [{ meter: 'm-2', from: 12, to: 16 }],
  });
  assert.match((await lastNotice(port)).reason, /已签发，不能给两个订单各发同一份/);
  await submit(port, { kind: 'claim', id: 'crA9', job: 'A1', span: [22, 24] });
  await submit(port, {
    kind: 'deliver', claim: 'crA9', account: 's9', span: [22, 24], energyRange: [15, 15],
    savings: [{ meter: 'm-2', from: 12, to: 16 }],
  });
  assert.match((await lastNotice(port)).reason, /属 east 线，不能签给 west 线订单/);

  // 11. 支表故障：B1 的 [21,26) 须补采，已交付的 s2/s3 不受影响
  await submit(port, { kind: 'meter-fault', unit: 'm2', at: 21, until: 26 });
  await submit(port, { kind: 'reading', unit: 'm2', id: 'm-2', at: 26, directional: { in: 55, return: 9 } });
  await submit(port, { kind: 'claim', id: 'crF', job: 'B1', span: [21, 26] });
  await submit(port, { kind: 'recheck', claim: 'crF' });
  ans = await lastAnswer(port, 'crF');
  assert.deepEqual(ans.range, [0, null]);
  assert.ok(ans.missing.some(m => m.includes('表计故障') && m.includes('须补采')));
  await submit(port, { kind: 'deliver', claim: 'crF', account: 'sF', span: [21, 26], energyRange: [0, 0] });
  assert.match((await lastNotice(port)).reason, /声明不予交付/);
  const accounts = await readAll(port, 'accounts');
  assert.deepEqual(accounts.find(a => a.id === 's2').energyRange, [15, 15]);
  assert.deepEqual(accounts.find(a => a.id === 's3').energyRange, [26, 26]);

  // 12. 来源更正与修订：已收到的声明保留原依据
  await submit(port, { kind: 'source-correction', unit: 'm1', newAt: 21 });
  await submit(port, { kind: 'revise', account: 's2', energyRange: [15, 15], reason: '复核无误，维持原范围' });
  const s1 = (await readAll(port, 'accounts')).find(a => a.id === 's1');
  assert.equal(s1.recorded, 'm-1');
  assert.deepEqual(s1.energyRange, [20, 25]);
  await submit(port, { kind: 'reference', account: 's1', job: 'B1' });
  const ref = (await readAll(port, 'answers')).filter(a => a.kind === 'reference-answer').at(-1);
  assert.equal(ref.basis, 'm-1');
  assert.equal(ref.deliverFirst, true);
  assert.deepEqual(ref.usable.map(u => [u.from, u.to, u.qty]), [[12, 16, 20], [16, 21, 6]]);
  assert.ok(ref.collect.some(g => g.reason === 'meter-fault' && g.from === 21 && g.to === 26));

  // 13. 后续订单引用 s2：西线新工单已证段可用，实物工件可先交
  await submit(port, { kind: 'job-start', id: 'A2', line: 'west', at: 25 });
  await submit(port, { kind: 'job-stop', id: 'A2', at: 30 });
  await submit(port, { kind: 'reading', unit: 'm1', id: 'm-3', at: 25, total: 18 });
  await submit(port, { kind: 'reading', unit: 'm1', id: 'm-3', at: 30, total: 40 });
  await submit(port, { kind: 'reference', account: 's2', job: 'A2' });
  const ref2 = (await readAll(port, 'answers')).filter(a => a.kind === 'reference-answer' && a.account === 's2').at(-1);
  assert.equal(ref2.basis, 'm-3');
  assert.equal(ref2.deliverFirst, true);
  assert.deepEqual(ref2.usable.map(u => [u.meter, u.from, u.to, u.qty]), [['m-3', 25, 30, 22]]);
  assert.deepEqual(ref2.collect, []);
});
