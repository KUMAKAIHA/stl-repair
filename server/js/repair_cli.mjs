// 服务器端“本地超集”候选：在 Node 中直接运行浏览器同一份 repair-worker.js，
// 解析→焊接→近流形/常规流程→法向→壳体清理→STL 导出全部与本地模式同源。
// 因此服务器候选集天然包含本地成功结果；再由统一几何评分保证最终不劣于本地。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error('usage: repair_cli.mjs input.stl|model.obj output.stl'); process.exit(2); }
const raw = fs.readFileSync(inp);
const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
let resolveDone, rejectDone;
const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
const logs = [];
let parsedInfo = null;
globalThis.self = {
  postMessage(msg) {
    if (!msg) return;
    if (msg.type === 'error') rejectDone(new Error(msg.message || 'local worker error'));
    else if (msg.type === 'repaired') resolveDone(msg);
    else if (msg.type === 'progress') logs.push(msg.detail || msg.stage || '');
    else if (msg.type === 'parsed') parsedInfo = msg;
  }
};
const here = path.dirname(fileURLToPath(import.meta.url));
await import(pathToFileURL(path.join(here, 'repair-worker.js')).href);
const handler = globalThis.self.onmessage;
if (typeof handler !== 'function') { console.error('worker handler missing'); process.exit(3); }
const name = path.basename(inp);
const epoch = 1;
try {
  await handler({ data: { type: 'parse', name, buffer: ab, epoch } });
  await handler({ data: { type: 'repair', epoch, options: {
    weld: true, dedup: true, fill: true, normals: true, bodies: true, largest: false,
  } } });
  const msg = await done;
  fs.writeFileSync(outp, Buffer.from(msg.stl));
  console.log(JSON.stringify({ ok: true, faces: msg.nFaces, diag: msg.diag, logs: msg.logs || [],
    parsed: parsedInfo ? { diag: parsedInfo.diag, boundary: parsedInfo.boundary, stats: parsedInfo.stats } : null }));
} catch (err) {
  console.error(String(err && err.message || err));
  process.exit(4);
}
