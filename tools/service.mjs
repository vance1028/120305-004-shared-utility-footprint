// 园区本地设备服务：与替身同一套 TCP 逐行 JSON 协议，
// 但 submit 会真正落账 —— 份额、声明、核对答复、退件都成为对应流里的新记录。
import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createLedger, apply } from '../src/ledger.mjs';

export function openService(ledger, log = () => {}) {
  return createServer(socket => {
    const inputLines = createInterface({ input: socket, crlfDelay: Infinity });
    const send = value => socket.write(JSON.stringify(value) + '\n');
    socket.on('error', () => inputLines.close());
    inputLines.on('line', line => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        send({ error: '报文不是 JSON' });
        return;
      }
      if (!request || typeof request !== 'object' || Array.isArray(request)) {
        send({ error: '报文必须是对象' });
        return;
      }
      const { op, stream, cursor, size, id, data } = request;
      if (op === 'submit' && typeof id === 'string' && id.length && Object.hasOwn(request, 'data')) {
        log({ packet: { id, data } });
        try {
          const appended = apply(ledger, data);
          for (const a of appended) log({ appended: a });
          send({
            kind: 'receipt',
            id,
            appended: appended.map(a => ({ stream: a.stream, index: a.index })),
            notices: appended.filter(a => a.stream === 'notices').map(a => a.record.id),
          });
        } catch (error) {
          send({ error: error.message });
        }
        return;
      }
      const events = typeof stream === 'string' && Object.hasOwn(ledger.streams, stream) && ledger.streams[stream];
      if (op !== 'read' || !Array.isArray(events) || !Number.isSafeInteger(cursor) ||
          cursor < 0 || cursor > events.length || !Number.isInteger(size) || size < 1 || size > 100) {
        send({ error: '数据流、游标或页大小无效' });
        return;
      }
      const next = Math.min(cursor + size, events.length);
      send({ kind: 'page', stream, next, end: next === events.length, records: events.slice(cursor, next) });
    });
  });
}

async function main() {
  const [file, rawPort = '0'] = process.argv.slice(2);
  const port = Number(rawPort);
  if (!file || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('须提供资料文件及有效本地端口');
  const source = JSON.parse(await readFile(file, 'utf8'));
  const ledger = createLedger(source);
  const service = openService(ledger, packet => console.log(JSON.stringify(packet)));
  service.on('error', error => {
    console.error(error.message);
    process.exitCode = 1;
  });
  service.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: service.address().port })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
