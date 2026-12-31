#!/usr/bin/env node
// 自备字体 vhea 修正回归：用用户字体原文件走 App 真实导入路径（我的页上传），
// 验存入 IndexedDB 的已是修正版（vhea=1.0、校验和自洽）、FontFace 能真加载、刷新后仍在。
// 字体只本地测，不进项目目录、不打包。用法：FONT=/path/font.ttf node tests/font-vhea-e2e.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const { FONT } = process.env;
if (!FONT) { console.error('需要 FONT'); process.exit(2); }
const PORT = 8801, BASE = `http://127.0.0.1:${PORT}`;
let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗'} ${n} ${x}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 原文件 vhea 版本号（node 侧读，只报版本号不报内容）
function vheaVer(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = dv.getUint16(4);
  for (let i = 0; i < n; i++) {
    const rec = 12 + i * 16;
    if (String.fromCharCode(...buf.subarray(rec, rec + 4)) === 'vhea') return dv.getUint32(dv.getUint32(rec + 8));
  }
  return null;
}
const origVer = vheaVer(readFileSync(FONT));
console.log('原文件 vhea 版本:', origVer?.toString(16));
ok(origVer !== null && origVer !== 0x00010000 && origVer !== 0x00011000, '原文件 vhea 确为坏版本号（本回归有意义）');

// 不带 SAMPLE/FONT 起服务：证明修正发生在前端导入路径，不是 server 直供
const server = spawn('node', ['server.mjs'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), SAMPLE: '', FONT: '' }, stdio: 'ignore',
});
await sleep(700);
const exe = process.env.CHROME || `${homedir()}/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;
const browser = await puppeteer.launch({ executablePath: exe, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('dialog', d => d.accept());

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.evaluate(async () => {
  localStorage.clear();
  await new Promise(res => { const r = indexedDB.deleteDatabase('jingpai-library'); r.onsuccess = r.onerror = r.onblocked = res; });
});
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__jingpai?.shelf && document.querySelector('[data-nav="me"]'), { timeout: 20000 });

// 真实导入路径：我的页 -> 上传自备字体 -> 选原文件
await page.click('[data-nav="me"]');
await page.waitForSelector('[data-me="font"]', { timeout: 10000 });
await page.click('[data-me="font"]');
await page.waitForSelector('#meFontFile', { timeout: 10000 });
await (await page.$('#meFontFile')).uploadFile(FONT);
await page.waitForFunction(async () => !!(await window.__jingpai.shelf.loadFont()), { timeout: 30000 });
await sleep(500);

const checkStored = () => page.evaluate(async () => {
  const saved = await window.__jingpai.shelf.loadFont();
  if (!saved) return null;
  const buf = await saved.blob.arrayBuffer();
  const dv = new DataView(buf);
  const n = dv.getUint16(4);
  let ver = null, vheaRec = -1, headOff = -1;
  for (let i = 0; i < n; i++) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(...new Uint8Array(buf, rec, 4));
    if (tag === 'vhea') { vheaRec = rec; ver = dv.getUint32(dv.getUint32(rec + 8)); }
    if (tag === 'head') headOff = dv.getUint32(rec + 8);
  }
  // 全字体校验和（含 checkSumAdjustment）应为 0xB1B0AFBA，证明两处校验和同步对了
  let sum = 0;
  const words = Math.floor(buf.byteLength / 4);
  for (let i = 0; i < words; i++) sum = (sum + dv.getUint32(i * 4)) >>> 0;
  const face = new FontFace('VheaTestFont', buf);
  let loaded = false, loadErr = '';
  try { await face.load(); loaded = face.status === 'loaded'; } catch (e) { loadErr = String(e); }
  return { name: saved.name, size: buf.byteLength, ver, sum, loaded, loadErr, hasHead: headOff >= 0, hasVhea: vheaRec >= 0 };
});

let s = await checkStored();
console.log('导入后:', JSON.stringify(s));
ok(s?.ver === 0x00010000, '存入的字体 vhea 已修正为 1.0', s?.ver?.toString(16));
ok(s?.sum === 0xb1b0afba, '全字体校验和自洽（表校验和+checkSumAdjustment 同步）', s?.sum?.toString(16));
ok(s?.loaded, '修正后 FontFace 真加载（OTS 不拒）', s?.loadErr);

// 刷新后仍是修正版且能加载
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__jingpai?.shelf, { timeout: 20000 });
s = await checkStored();
ok(s?.ver === 0x00010000 && s?.loaded, '刷新后自备字体仍为修正版且可加载', JSON.stringify(s));

// 单元边界：幂等、woff/截断原样返回
const unit = await page.evaluate(async () => {
  const { fixFontVhea, fixFontBlob } = await import('./font-fix.js');
  const saved = await window.__jingpai.shelf.loadFont();
  const buf = await saved.blob.arrayBuffer();
  const idempotent = fixFontVhea(buf) === buf;
  const woff = new Uint8Array([0x77, 0x4f, 0x46, 0x46, 0, 0, 0, 0, 0, 0, 0, 0]).buffer; // 'wOFF'
  const woffSame = fixFontVhea(woff) === woff;
  const tiny = new ArrayBuffer(4);
  const tinySame = fixFontVhea(tiny) === tiny;
  const blob = new Blob([buf], { type: 'font/ttf' });
  const blobSame = (await fixFontBlob(blob)) === blob;
  return { idempotent, woffSame, tinySame, blobSame };
});
ok(unit.idempotent && unit.blobSame, '已修正字体再修幂等（不重复改）');
ok(unit.woffSame && unit.tinySame, 'woff/截断文件原样放行不误伤');
ok(errors.length === 0, '无 JS 错误', errors.join(' | ').slice(0, 200));

await browser.close();
server.kill();
console.log(`\n字体 vhea 回归 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
