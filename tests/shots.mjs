#!/usr/bin/env node
// 界面截图一组（390x844）：首页/书架/详情/阅读正文/阅读菜单/阅读设置/目录。
// 三本真实样本导入后拍，样本只本地测。OUT=输出目录（默认 tests/screenshots）
// 用法：SAMPLE=诸神.epub BOOK1=阴脉.epub BOOK2=大魏.epub FONT=天真体.ttf OUT=~/workspace/your_files/jingpai-reader-shots node tests/shots.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const { SAMPLE, BOOK1, BOOK2, FONT } = process.env;
if (!SAMPLE || !BOOK1 || !BOOK2 || !FONT) { console.error('需要 SAMPLE/BOOK1/BOOK2/FONT'); process.exit(2); }
const OUT = (process.env.OUT || new URL('./screenshots', import.meta.url).pathname).replace(/^~/, homedir());
mkdirSync(OUT, { recursive: true });
const PORT = 8805, BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const server = spawn('node', ['server.mjs'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), SAMPLE, FONT }, stdio: 'ignore',
});
await sleep(700);
const exe = process.env.CHROME || `${homedir()}/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;
const browser = await puppeteer.launch({ executablePath: exe, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('dialog', d => d.accept());
const shot = async name => { await page.screenshot({ path: join(OUT, name + '.png') }); console.log('shot', name); };

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.evaluate(async () => {
  localStorage.clear();
  localStorage.setItem('jingpaiSettings', JSON.stringify({
    mode: 'paginated', pageAnim: 'simulation', original: true, font: 'custom', bg: '#ececea', margin: 22,
    fs: 21.4, lhPx: 33, ls: 0.02, pm: 5,
    fontUrl: '/private/font.ttf', defaultFontUrl: 'vendor/noto-sans-sc-350-subset.woff2',
  }));
  await new Promise(res => { const r = indexedDB.deleteDatabase('jingpai-library'); r.onsuccess = r.onerror = r.onblocked = res; });
});
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.shelf-empty', { timeout: 20000 });
await page.click('#emptyImport');
await page.waitForSelector('#importDrop');
const input = await page.$('#shFileInput');
await input.uploadFile(SAMPLE, BOOK1, BOOK2);
await page.waitForFunction(() => document.querySelectorAll('.preview-item').length >= 3, { timeout: 180000 });
await page.click('#impCommit');
await page.waitForFunction(() => document.querySelector('.import-summary'), { timeout: 180000 });

// 种一点真实阅读记录，首页/详情统计不空
await page.evaluate(async () => {
  const shelf = window.__jingpai.shelf;
  const book = shelf.books.find(b => b.title.includes('诸神'));
  const today = new Date().toLocaleDateString('sv-SE');
  localStorage.setItem(`jingpaiData:${book.id}`, JSON.stringify({
    bookmarks: [{ id: 'b1', section: 6, page: 2, chapterTitle: '第 1 章 接生', createdAt: Date.now() }],
    highlights: [{ id: 'h1', section: 6, text: '医生推了推眼镜', note: '伏笔', color: 'yellow', chapterTitle: '第 1 章 接生' }],
    stats: { totalSec: 37 + 3600, pages: 42, chars: 34789,
      days: { [today]: 37 }, dayChars: { [today]: 4789 }, dayPages: { [today]: 3 } },
  }));
  await shelf.updateProgress(book.id, { format: 'epub', percent: 0.26, chapterTitle: '第 1 章 接生', position: { chapter: 6, page: 1 } });
  window.__shotBookId = book.id;
  shelf.show({ name: 'home' }, { clear: true });
});
await sleep(3200); // 等入库 toast 消退再拍
await shot('01-home');
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'shelf' }, { clear: true }));
await sleep(1200);
await shot('02-shelf');
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'detail', id: window.__shotBookId }, { clear: true }));
await page.waitForSelector('.bd-head');
await page.waitForFunction(() => {
  const t = document.querySelector('#bdTotalWords')?.textContent || '';
  return t.includes('字') && !t.includes('统计中');
}, { timeout: 60000 }).catch(() => {});
await sleep(800);
await shot('03-detail');
// 进阅读：第1章正文
await page.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find(b => /开始阅读|继续阅读/.test(b.innerText));
  btn?.click();
});
await page.waitForFunction(() => window.__jingpai?.reader && window.__jingpai?.loc, { timeout: 120000 });
const tocIdx = await page.evaluate(() => window.__jingpai.reader.toc.findIndex(t => /第\s*1\s*章/.test(t.label)));
await page.evaluate(i => window.__jingpai.reader.gotoToc(i), tocIdx);
await sleep(2500);
await page.evaluate(() => window.__jingpai.reader.turnAnimated(1));
await sleep(900);
await shot('04-reader-body');
await page.evaluate(() => window.__jingpai.toggleMenu(true));
await sleep(600);
await shot('05-reader-menu');
await page.click('#rSet');
await sleep(700);
await shot('06-reader-settings');
await page.evaluate(() => document.querySelector('.set-wrap')?.click());
await sleep(400);
await page.evaluate(() => window.__jingpai.showToc('toc'));
await sleep(800);
await shot('07-reader-toc');
console.log('errors', errors.length, errors.slice(0, 3).join(' | '));
await browser.close(); server.kill();
