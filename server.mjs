#!/usr/bin/env node
// 本地原型服务器（只监听 127.0.0.1，不部署、不对外）：
//   SAMPLE=/path/to/book.epub FONT=/path/to/font.ttf node server.mjs
// 样本和自备字体只从本机私有路径直供 /private/*，不复制进项目目录、不上传。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const PORT = Number(process.env.PORT || 8793);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.mjs': 'text/javascript; charset=utf-8' };

// 天真体 vhea 表版本号写错，Chrome OTS 会拒载；直供时字节级修正（同云端书库上传接口逻辑）
function fixFontVhea(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.byteLength < 12) return buf;
  const sfnt = dv.getUint32(0);
  if (sfnt !== 0x00010000 && sfnt !== 0x4f54544f && sfnt !== 0x74727565) return buf;
  const numTables = dv.getUint16(4);
  let vhea = null, headOff = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > buf.byteLength) return buf;
    const tag = String.fromCharCode(...buf.subarray(rec, rec + 4));
    if (tag === 'vhea') vhea = { rec, off: dv.getUint32(rec + 8), len: dv.getUint32(rec + 12) };
    if (tag === 'head') headOff = dv.getUint32(rec + 8);
  }
  if (!vhea || vhea.len < 4 || vhea.off + 4 > buf.byteLength) return buf;
  const ver = dv.getUint32(vhea.off);
  if (ver === 0x00010000 || ver === 0x00011000) return buf;
  const out = Buffer.from(buf);
  const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  odv.setUint32(vhea.off, 0x00010000);
  const delta = (0x00010000 - ver) >>> 0;
  odv.setUint32(vhea.rec + 4, (odv.getUint32(vhea.rec + 4) + delta) >>> 0);
  if (headOff >= 0 && headOff + 12 <= out.byteLength) {
    odv.setUint32(headOff + 8, (odv.getUint32(headOff + 8) - delta) >>> 0);
  }
  return out;
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname === '/private/book.epub' && process.env.SAMPLE) {
      const data = await readFile(process.env.SAMPLE);
      res.writeHead(200, { 'content-type': 'application/epub+zip', 'content-length': data.length });
      return res.end(data);
    }
    if (url.pathname === '/private/font.ttf' && process.env.FONT) {
      const data = fixFontVhea(await readFile(process.env.FONT));
      res.writeHead(200, { 'content-type': 'font/ttf', 'content-length': data.length });
      return res.end(data);
    }
    const path = normalize(join(root, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!path.startsWith(root)) { res.writeHead(403); return res.end(); }
    const data = await readFile(path);
    res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
}).listen(PORT, '127.0.0.1', () => console.log(`精排阅读器原型 http://127.0.0.1:${PORT}/`));
