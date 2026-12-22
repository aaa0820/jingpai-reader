#!/usr/bin/env node
// 精排阅读器原型本地实测：样本/字体只在本机直供，不上传、不进仓库。
// 用法：SAMPLE=/path/book.epub FONT=/path/font.ttf node tests/e2e.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';

const SAMPLE = process.env.SAMPLE, FONT = process.env.FONT;
if (!SAMPLE || !FONT) { console.error('需要 SAMPLE 和 FONT 环境变量'); process.exit(2); }
const PORT = 8793, BASE = `http://127.0.0.1:${PORT}`;
mkdirSync(new URL('./screenshots', import.meta.url), { recursive: true });
const shot = n => new URL(`./screenshots/${n}.png`, import.meta.url).pathname;
let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗'} ${n} ${x}`); };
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
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(BASE + '/?open=private', { waitUntil: 'domcontentloaded' });
await page.evaluate(() => {
  localStorage.removeItem('jingpaiProgress');
  localStorage.setItem('jingpaiSettings', JSON.stringify({
    mode: 'paginated', pageAnim: 'simulation', original: true, font: 'custom', bg: '#ececea', margin: 22,
    fs: 21.4, lhPx: 33, ls: 0.02, pm: 5,
    fontUrl: '/private/font.ttf', defaultFontUrl: 'vendor/noto-sans-sc-350-subset.woff2',
  }));
});
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__jingpai?.reader && window.__jingpai?.loc, { timeout: 60000 });
await sleep(1800);

const state = () => page.evaluate(() => {
  const l = window.__jingpai.loc, r = document.querySelector('#reader');
  const f = document.querySelector('#rBody iframe.epub-frame');
  const d = f?.contentDocument;
  const p = d?.querySelector('p');
  return {
    section: l.section, page: l.page, pageCount: l.pageCount, fullbleed: l.fullbleed,
    chapter: l.chapterTitle, fraction: l.fraction,
    menuOpen: r.classList.contains('menu-open'),
    headerDisplay: getComputedStyle(document.querySelector('#rHeader')).display,
    headerText: document.querySelector('#rHeader').textContent,
    statusDisplay: getComputedStyle(document.querySelector('.reader-status')).display,
    pageText: document.querySelector('#rPage').textContent,
    clock: document.querySelector('#rClock').textContent,
    frameH: f?.clientHeight, frameW: f?.clientWidth,
    pFont: p ? getComputedStyle(p).fontFamily : '',
    pSize: p ? getComputedStyle(p).fontSize : '',
    text: (d?.body?.innerText || '').slice(0, 60).replace(/\s+/g, ' '),
  };
});

/* 封面全屏 */
let s = await state();
console.log('封面', JSON.stringify(s));
ok(s.fullbleed && s.frameH >= 840, '封面铺满整屏', `frame ${s.frameW}x${s.frameH}`);
ok(!s.menuOpen && s.headerDisplay === 'none' && s.statusDisplay === 'none', '封面沉浸：无菜单/页眉/页脚');
await page.screenshot({ path: shot('01-cover') });

/* 目录跳第1章 */
const tocInfo = await page.evaluate(() => {
  const toc = window.__jingpai.reader.toc;
  const idx = toc.findIndex(t => /第\s*1\s*章/.test(t.label));
  return { count: toc.length, idx, label: toc[idx]?.label };
});
console.log('目录', JSON.stringify(tocInfo));
ok(tocInfo.count > 1000 && tocInfo.idx >= 0, '目录解析并找到第1章', JSON.stringify(tocInfo));
await page.evaluate(i => window.__jingpai.reader.gotoToc(i), tocInfo.idx);
await sleep(2200);
s = await state();
console.log('第1章p1', JSON.stringify(s));
ok(s.page === 0 && s.headerDisplay === 'none', '章节首页不显示页眉', s.pageText);
ok(/\d{2}:\d{2}/.test(s.clock), '页脚左时间', s.clock);
await page.screenshot({ path: shot('02-chapter1-p1') });

/* 翻到第2页：天真体 + 页眉 + 2/14 */
await page.evaluate(() => window.__jingpai.reader.next());
await sleep(900);
s = await state();
console.log('第1章p2', JSON.stringify(s));
ok(s.page === 1, '翻页到第2页', s.pageText);
ok(s.headerDisplay !== 'none' && /第\s*1\s*章/.test(s.headerText), '第2页显示页眉', s.headerText);
ok(s.pFont.includes('CLCustomFont'), '正文天真体真加载', s.pFont);
await page.screenshot({ path: shot('03-chapter1-p2-tianzhen') });

/* 点中央唤出菜单（真实坐标点击 iframe 中央） */
await page.mouse.click(195, 422);
await sleep(600);
s = await state();
ok(s.menuOpen, '点中央唤出菜单');
await page.screenshot({ path: shot('04-menu') });

/* 设置三页签 */
await page.click('#rSet');
await sleep(500);
ok(await page.$('.set-panel') !== null, '设置浮卡打开（主题页签）');
await page.screenshot({ path: shot('05-settings-theme') });
// 背景切换真生效
await page.evaluate(() => document.querySelector('[data-bg="#2b2b2b"]').click());
await sleep(1600);
let bg = await page.evaluate(() => getComputedStyle(document.querySelector('#reader')).getPropertyValue('--reader-bg').trim());
ok(bg === '#2b2b2b', '主题背景切换真生效', bg);
await page.evaluate(() => document.querySelector('[data-bg="#ececea"]').click());
await sleep(1600);
// 排版页签：字号滑杆真生效
await page.evaluate(() => document.querySelector('#goLayout').click());
await sleep(400);
await page.screenshot({ path: shot('06-settings-layout') });
const sizeBefore = (await state()).pSize;
await page.evaluate(() => {
  const el = document.querySelector('#sFs');
  el.value = '24'; el.dispatchEvent(new Event('input', { bubbles: true }));
});
await sleep(1800);
s = await state();
const origOff = await page.evaluate(() => window.__jingpai.settings.original === false);
ok(s.pSize !== sizeBefore && origOff, '字号滑杆真生效且原版式自动关', `${sizeBefore} -> ${s.pSize}`);
// 原版式开关恢复
await page.evaluate(() => document.querySelector('#sOriginal').click());
await sleep(2000);
s = await state();
ok(s.pSize === sizeBefore, '原版式开关恢复预设字号', s.pSize);
// 字体页签：切换思源细黑再切回天真体
await page.evaluate(() => document.querySelector('#setBack').click());
await sleep(300);
await page.evaluate(() => document.querySelector('#goFont').click());
await sleep(400);
await page.screenshot({ path: shot('07-settings-font') });
await page.evaluate(() => document.querySelector('[data-font="default"]').click());
await sleep(2200);
s = await state();
ok(s.pFont.includes('CLReaderFont'), '字体切换到思源细黑真生效', s.pFont);
await page.evaluate(() => document.querySelector('[data-font="custom"]').click());
await sleep(2200);
s = await state();
ok(s.pFont.includes('CLCustomFont'), '字体切回天真体真生效', s.pFont);
// 关设置、关菜单
await page.mouse.click(20, 120);
await sleep(400);
await page.mouse.click(195, 422);
await sleep(500);

/* 目录抽屉跳转 */
await page.mouse.click(195, 422);
await sleep(500);
await page.click('#rToc');
await sleep(700);
const tocCount = await page.$$eval('.toc-item', els => els.length);
ok(tocCount > 1000, '目录抽屉打开', `${tocCount} 项`);
await page.screenshot({ path: shot('08-toc') });
const secBefore = (await state()).section;
await page.evaluate(() => {
  const toc = window.__jingpai.reader.toc;
  const idx = toc.findIndex(t => /第\s*10\s*章/.test(t.label));
  document.querySelectorAll('.toc-item')[idx].click();
});
await sleep(2200);
s = await state();
ok(s.section !== secBefore && /第\s*10\s*章/.test(s.chapter), '目录跳转到第10章', s.chapter);

/* 进度保存与恢复：回第1章第2页，刷新后恢复 */
await page.evaluate(i => window.__jingpai.reader.gotoToc(i), tocInfo.idx);
await sleep(2000);
await page.evaluate(() => window.__jingpai.reader.next());
await sleep(1600);
const savedLoc = await state();
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__jingpai?.reader && window.__jingpai?.loc, { timeout: 60000 });
await sleep(2200);
s = await state();
console.log('恢复', JSON.stringify({ saved: savedLoc.pageText, now: s.pageText, section: s.section }));
ok(s.section === savedLoc.section && s.page === savedLoc.page, '进度保存后刷新恢复', s.pageText);

/* ---------- 仿真卷页：跟手拖动 1/4、1/2、3/4、往回卷、回弹、点按、章界 ---------- */
const animState = () => page.evaluate(() => window.__jingpai.reader.animationState);
const waitReady = async dir => {
  await page.waitForFunction(d => {
    const a = window.__jingpai.reader.animationState;
    return a.phase === 'idle' && (d > 0 ? a.readyNext : a.readyPrev);
  }, { timeout: 30000 }, dir);
};
const waitPage = async (section, pg) => {
  await page.waitForFunction((sec, p) => {
    const l = window.__jingpai.loc;
    return l.section === sec && l.page === p && window.__jingpai.reader.animationState.phase === 'idle';
  }, { timeout: 30000 }, section, pg);
};
await page.evaluate(i => window.__jingpai.reader.gotoToc(i), tocInfo.idx);
await sleep(2000);
s = await state();
const ch1Section = s.section;
const readyT0 = Date.now();
await waitReady(1);
console.log('卷页快照预建等待', Date.now() - readyT0, 'ms', JSON.stringify(await animState()));
ok((await animState()).mode === 'simulation', '默认翻页方式为仿真');
// 拖动卷页：按住不放截 1/4、1/2、3/4
await page.mouse.move(360, 420);
await page.mouse.down();
await page.mouse.move(262, 420, { steps: 12 });
await sleep(350);
let a = await animState();
ok(a.overlay && a.phase === 'drag' && (await state()).page === 0, '卷页1/4：覆盖层出现且未换页', JSON.stringify(a));
await page.screenshot({ path: shot('09-curl-quarter') });
await page.mouse.move(165, 420, { steps: 12 });
await sleep(350);
const underScroll = await page.evaluate(() => [...document.querySelectorAll('.curl-layer iframe')]
  .filter(f => f.closest('.curl-layer').style.visibility === 'visible')
  .map(f => Math.round(f.contentDocument.documentElement.scrollLeft)));
ok(Math.max(...underScroll) >= 390, '卷页下层是下一页（克隆滚动未重置）', underScroll.join(','));
await page.screenshot({ path: shot('09-curl-half') });
await page.mouse.move(68, 420, { steps: 12 });
await sleep(350);
a = await animState();
ok(a.overlay && a.dx < -260, '卷页3/4：跟手位移', JSON.stringify(a));
await page.screenshot({ path: shot('09-curl-three-quarter') });
await page.mouse.up();
await waitPage(ch1Section, 1);
s = await state();
ok(s.page === 1 && !(await animState()).overlay, '松手过阈值完成翻页到第2页', s.pageText);
// 往回卷：上一页从左侧卷入
await waitReady(-1);
await page.mouse.move(30, 420);
await page.mouse.down();
await page.mouse.move(225, 420, { steps: 14 });
await sleep(350);
a = await animState();
ok(a.overlay && a.dir === -1 && (await state()).page === 1, '往回卷：上一页卷入中未换页', JSON.stringify(a));
await page.screenshot({ path: shot('09-curl-back') });
await page.mouse.up();
await waitPage(ch1Section, 0);
ok((await state()).page === 0, '往回卷松手回到第1页');
// 回弹：拖一小段停住再松手（速度归零、未过阈值）
await waitReady(1);
await page.mouse.move(360, 420);
await page.mouse.down();
await page.mouse.move(282, 420, { steps: 10 });
await sleep(400);
await page.mouse.up();
await sleep(45);
await page.screenshot({ path: shot('09-curl-rebound') });
await waitPage(ch1Section, 0);
ok((await state()).page === 0 && !(await animState()).overlay, '未过阈值回弹不换页');
// 点按右侧走同一卷页动画
await sleep(500);
await page.mouse.click(360, 420);
await waitPage(ch1Section, 1);
ok((await state()).page === 1, '点按右侧仿真翻页到第2页');
// 章界：本章末页卷到下一章首页，再卷回来到末页
await page.evaluate(sec => window.__jingpai.reader.gotoSection(sec, 1), ch1Section);
await page.waitForFunction(() => {
  const l = window.__jingpai.loc;
  return l.page === l.pageCount - 1 && window.__jingpai.reader.animationState.phase === 'idle';
}, { timeout: 30000 });
s = await state();
ok(s.page === s.pageCount - 1, '到本章末页', s.pageText);
await waitReady(1);
await page.mouse.move(360, 420);
await page.mouse.down();
await page.mouse.move(120, 420, { steps: 14 });
await sleep(300);
await page.mouse.up();
await waitPage(ch1Section + 1, 0);
s = await state();
ok(s.section === ch1Section + 1 && s.page === 0, '章界卷页到下一章首页', `${s.chapter} ${s.pageText}`);
await waitReady(-1);
await page.mouse.move(30, 420);
await page.mouse.down();
await page.mouse.move(270, 420, { steps: 14 });
await sleep(300);
await page.mouse.up();
await page.waitForFunction(sec => {
  const l = window.__jingpai.loc;
  return l.section === sec && l.page === l.pageCount - 1 && window.__jingpai.reader.animationState.phase === 'idle';
}, { timeout: 30000 }, ch1Section);
s = await state();
ok(s.section === ch1Section && s.page === s.pageCount - 1, '章界往回卷到上一章末页', s.pageText);

/* ---------- 翻页方式切换：滑动/覆盖/无动画/仿真，真生效并保存 ---------- */
await page.evaluate(i => window.__jingpai.reader.gotoToc(i), tocInfo.idx);
await sleep(2000);
async function setAnimViaUi(mode) {
  await page.evaluate(() => window.__jingpai.toggleMenu(true));
  await sleep(500);
  await page.click('#rSet');
  await sleep(500);
  await page.evaluate(() => document.querySelector('#goAnim').click());
  await sleep(400);
  await page.evaluate(m => document.querySelector(`[data-anim="${m}"]`).click(), mode);
  await sleep(400);
  const savedAnim = await page.evaluate(() => JSON.parse(localStorage.getItem('jingpaiSettings')).pageAnim);
  await page.mouse.click(20, 120);
  await sleep(400);
  await page.evaluate(() => window.__jingpai.toggleMenu(false));
  await sleep(500);
  return savedAnim;
}
ok(await setAnimViaUi('slide') === 'slide', '设置切换滑动并保存');
await waitReady(1);
await page.mouse.click(360, 420);
await waitPage(ch1Section, 1);
ok((await state()).page === 1, '滑动翻页真生效');
ok(await setAnimViaUi('cover') === 'cover', '设置切换覆盖并保存');
await waitReady(-1);
await page.mouse.click(30, 420);
await waitPage(ch1Section, 0);
ok((await state()).page === 0, '覆盖翻页真生效（上一页盖入）');
ok(await setAnimViaUi('none') === 'none', '设置切换无动画并保存');
await page.mouse.click(360, 420);
await sleep(600);
ok((await state()).page === 1, '无动画点按直接换页');
ok(await setAnimViaUi('simulation') === 'simulation', '设置切回仿真并保存');
await waitReady(-1);
await page.mouse.click(30, 420);
await waitPage(ch1Section, 0);
ok((await state()).page === 0, '切回仿真翻页真生效');

ok(errors.length === 0, '无 JS 错误', errors.join(' | ').slice(0, 300));
console.log(`\n结果 ${pass}/${pass + fail} 通过`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
