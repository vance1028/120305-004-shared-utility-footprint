// 多角色终端全流程演示：两路计量端、工位、交付方、声明接收方各自提交实际动作。
// 运行：node tools/demo.mjs
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createLedger } from '../src/ledger.mjs';
import { openService } from '../tools/service.mjs';

const input = JSON.parse(await readFile(fileURLToPath(new URL('../inputs.json', import.meta.url)), 'utf8'));
const ledger = createLedger(input);
const service = openService(ledger);
await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
const port = service.address().port;
console.log(`设备服务已启动：127.0.0.1:${port}\n`);

let seq = 0;
async function exchange(request) {
  const peer = createConnection({ host: '127.0.0.1', port });
  const lines = createInterface({ input: peer });
  peer.on('error', () => {});
  try {
    const answer = Promise.race([once(lines, 'line'), once(peer, 'close').then(() => { throw new Error('断开'); })]);
    peer.write(JSON.stringify(request) + '\n');
    return JSON.parse((await answer)[0]);
  } finally {
    lines.close();
    peer.destroy();
  }
}

async function act(role, data) {
  const receipt = await exchange({ op: 'submit', id: `demo-${++seq}`, data });
  if (receipt.error) {
    console.log(`[${role}] ${data.kind} → 协议错误：${receipt.error}`);
    return null;
  }
  const where = receipt.appended.map(a => `${a.stream}#${a.index}`).join(' ');
  console.log(`[${role}] ${data.kind} → 落账 ${where}${receipt.notices.length ? `（退件 ${receipt.notices.join('、')}）` : ''}`);
  return receipt;
}

async function show(role, stream, pick = r => r) {
  const page = await exchange({ op: 'read', stream, cursor: 0, size: 100 });
  const records = page.records.map(pick).filter(r => r !== undefined);
  console.log(`[${role}] 读 ${stream} →`, JSON.stringify(records.at(-1) ?? null));
  return records;
}

const notice = () => show('声明接收方', 'notices', n => `${n.about}：${n.reason}`);
const answer = of => show('声明接收方', 'answers', a => a.of === of ? a : undefined);

// —— 第一阶段：采购方先核对，证据还不够 ——
await act('声明接收方', { kind: 'recheck', claim: 'crA' });
await answer('crA');

// —— 计量端-西补交换表，西线支路开始可证 ——
await act('计量端-西', {
  kind: 'meter-swap', unit: 'm1', at: 22, oldMeter: 'm-4', newMeter: 'm-3',
  oldReading: { total: 262 }, newReading: { total: 0 },
});
await act('声明接收方', { kind: 'recheck', claim: 'crA' });
await answer('crA');

// —— 交付方按已证段先交付 ——
await act('交付方', { kind: 'deliver', claim: 'crA', account: 's2', span: [22, 24], energyRange: [15, 15] });
await show('交付方', 'accounts', a => a.id === 's2' ? a : undefined);

// —— 计量端-东补方向表读数 ——
await act('计量端-东', { kind: 'reading', unit: 'm2', id: 'm-2', at: 12, directional: { in: 5, return: 0 } });
await act('计量端-东', { kind: 'reading', unit: 'm2', id: 'm-2', at: 21, directional: { in: 40, return: 9 } });

// —— 份额确认：合同不够先退件，部分确认后再补合同凑齐 ——
await act('交付方', { kind: 'contract', id: 'ct-1', source: 'grid-green', window: [12, 21], qty: 15 });
await act('交付方', { kind: 'confirm', id: 'ask1' });
await notice();
await act('交付方', { kind: 'confirm', id: 'ask1', qty: 5 });
await act('声明接收方', { kind: 'recheck', claim: 'crB' });
await answer('crB');
await act('交付方', { kind: 'contract', id: 'ct-2', source: 'grid-green', window: [12, 21], qty: 25 });
await act('工位', { kind: 'reserve', id: 'ask2', job: 'B1', source: 'grid-green', window: [12, 21], qty: 21 });
await act('交付方', { kind: 'confirm', id: 'ask2' });
await act('声明接收方', { kind: 'recheck', claim: 'crB' });
await answer('crB');

// —— 交付含回送节省的声明；同一份节省不能签给两个订单 ——
await act('交付方', {
  kind: 'deliver', claim: 'crB', account: 's3', span: [12, 21], energyRange: [26, 26],
  savings: [{ meter: 'm-2', from: 12, to: 16 }],
});
await act('声明接收方', { kind: 'claim', id: 'crB2', job: 'B1', span: [12, 21] });
await act('交付方', {
  kind: 'deliver', claim: 'crB2', account: 's4', span: [12, 21], energyRange: [26, 26],
  savings: [{ meter: 'm-2', from: 12, to: 16 }],
});
await notice();

// —— 支表故障：B1 后段须补采，已交付声明不受影响 ——
await act('计量端-东', { kind: 'meter-fault', unit: 'm2', at: 21, until: 26 });
await act('计量端-东', { kind: 'reading', unit: 'm2', id: 'm-2', at: 26, directional: { in: 55, return: 9 } });
await act('声明接收方', { kind: 'claim', id: 'crF', job: 'B1', span: [21, 26] });
await act('声明接收方', { kind: 'recheck', claim: 'crF' });
await answer('crF');

// —— 来源更正与修订：已收到的声明保留原依据 ——
await act('交付方', { kind: 'source-correction', unit: 'm1', newAt: 21 });
await act('交付方', { kind: 'revise', account: 's2', energyRange: [15, 15], reason: '复核无误，维持原范围' });
await show('声明接收方', 'accounts', a => a.id === 's1' ? `s1 原依据 ${a.recorded}，范围 [${a.energyRange}]` : undefined);

// —— 后续订单引用申明：看哪段可用、哪段须补采、能否先交 ——
await act('工位', { kind: 'job-start', id: 'A2', line: 'west', at: 25 });
await act('工位', { kind: 'job-stop', id: 'A2', at: 30 });
await act('计量端-西', { kind: 'reading', unit: 'm1', id: 'm-3', at: 25, total: 18 });
await act('计量端-西', { kind: 'reading', unit: 'm1', id: 'm-3', at: 30, total: 40 });
await act('声明接收方', { kind: 'reference', account: 's2', job: 'A2' });
await show('声明接收方', 'answers', a => a.kind === 'reference-answer' ? a : undefined);

service.close();
