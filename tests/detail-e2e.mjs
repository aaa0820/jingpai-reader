#!/usr/bin/env node
// 详情页（Reeden 式）实测：渐变头/三栏/四页签/统计真算/目录跳章
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
const { SAMPLE, FONT } = process.env;
const PORT = 8801, BASE = `http://127.0.0.1:${PORT}`;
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
page.on('dialog', d => d.accept());
await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.evaluate(async () => {
  localStorage.clear();
  await new Promise(res => { const r = indexedDB.deleteDatabase('jingpai-library'); r.onsuccess = r.onerror = r.onblocked = res; });
});
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.shelf-empty');
await page.click('#emptyImport');
await page.waitForSelector('#importDrop');
const FIX = new URL('../../cloud-library/tests/fixtures/', import.meta.url).pathname;
const input = await page.$('#shFileInput');
await input.uploadFile(FIX + '斗破苍穹-天蚕土豆.epub', FIX + '斗破苍穹-天蚕土豆.txt');
await page.waitForFunction(() => document.querySelectorAll('.preview-item').length >= 2, { timeout: 150000 });
await page.click('#impCommit');
await page.waitForFunction(() => document.querySelector('.import-summary'), { timeout: 150000 });
// 种阅读记录：诸神愚戏读了3天
await page.evaluate(async () => {
  const shelf = window.__jingpai.shelf;
  const book = shelf.books.find(b => b.title.includes('斗破'));
  const today = new Date().toLocaleDateString('sv-SE');
  const d1 = new Date(Date.now() - 86400000 * 2).toLocaleDateString('sv-SE');
  const d2 = new Date(Date.now() - 86400000 * 35).toLocaleDateString('sv-SE');
  localStorage.setItem(`jingpaiData:${book.id}`, JSON.stringify({
    bookmarks: [],
    highlights: [{ id: 'h1', section: 5, text: '医生推了推眼镜', note: '伏笔', color: 'yellow', chapterTitle: '第1章 接生' }],
    stats: { totalSec: 37 + 3600 + 600, pages: 42, chars: 4789 + 30000 + 5000,
      days: { [today]: 37, [d1]: 3600, [d2]: 600 },
      dayChars: { [today]: 4789, [d1]: 30000, [d2]: 5000 },
      dayPages: { [today]: 3, [d1]: 30, [d2]: 9 } },
  }));
  await shelf.updateProgress(book.id, { format: 'epub', percent: 0.26, chapterTitle: '第1章 接生', position: { chapter: 5, page: 1 } });
  shelf.show({ name: 'shelf' }, { clear: true });
  shelf.show({ name: 'detail', id: book.id });
});
await page.waitForSelector('.bd-head');
await page.waitForFunction(() => { const t = document.querySelector('#bdTotalWords')?.textContent || ''; return t.includes('字') && !t.includes('统计中'); }, { timeout: 30000 }).catch(async e => { console.log('META TIMEOUT', await page.evaluate(() => document.body.innerText.slice(0,300)), errors); throw e; });
await sleep(800);
const head = await page.evaluate(() => document.querySelector('.bd-head').innerText.replace(/\s+/g, ' '));
console.log('详情头', head);
ok(head.includes('斗破苍穹') && head.includes('EPUB') && head.includes('阅读进度') && head.includes('读到 0.26%')
  && head.includes('总字数') && head.includes('阅读时长') && head.includes('继续阅读'), '渐变头+三栏+继续阅读', head.slice(0, 160));
const grid = await page.evaluate(() => document.querySelector('#bdStatsGrid').innerText.replace(/\s+/g, ' '));
console.log('统计网格', grid);
ok(grid.includes('已读章节') && grid.includes('累计时长') && grid.includes('阅读天数') && grid.includes('3 天')
  && grid.includes('单日阅读最久') && grid.includes('阅读字数') && grid.includes('39,789 字')
  && grid.includes('单日阅读字数最多') && grid.includes('30,000 字') && grid.includes('阅读速度')
  && grid.includes('笔记数量') && grid.includes('1 条') && grid.includes('1 个想法'), '统计两列网格真算', grid.slice(0, 200));
const tabs = await page.evaluate(() => [...document.querySelectorAll('[data-tab]')].map(b => b.textContent));
ok(tabs.join() === '统计,信息,笔记,目录', '四页签无书评/角色', tabs.join());
const sub = await page.evaluate(() => document.querySelector('#bdSubBody').innerText.replace(/\s+/g, ' '));
ok(sub.includes('月') && sub.includes('日') && !sub.includes('会员'), '按月日统计不限条数', sub.slice(0, 120));
await page.screenshot({ path: shot('18-detail-stats') });
// 日历/时间线
await page.click('[data-subtab="calendar"]'); await sleep(300);
ok(await page.evaluate(() => !!document.querySelector('.bd-cal-grid')), '日历子页签');
await page.screenshot({ path: shot('18-detail-calendar') });
await page.click('[data-subtab="timeline"]'); await sleep(300);
const tl = await page.evaluate(() => document.querySelectorAll('.bd-timeline-item').length);
ok(tl === 3, '时间线3条', String(tl));
// 信息页
await page.click('[data-tab="info"]'); await sleep(300);
const info = await page.evaluate(() => document.querySelector('#bdPanelBody').innerText.replace(/\s+/g, ' '));
ok(info.includes('分类') && info.includes('格式') && info.includes('删除这本书'), '信息页分类/格式/删除', info.slice(0, 120));
await page.screenshot({ path: shot('18-detail-info') });
// 笔记页
await page.click('[data-tab="notes"]'); await sleep(300);
const notes = await page.evaluate(() => document.querySelector('#bdPanelBody').innerText);
ok(notes.includes('医生推了推眼镜') && notes.includes('伏笔'), '笔记页列表');
// 目录页 + 跳章
await page.click('[data-tab="toc"]'); await sleep(300);
const tocCount = await page.evaluate(() => document.querySelectorAll('[data-toc-index]').length);
ok(tocCount >= 2, '目录章节列表', String(tocCount));
await page.screenshot({ path: shot('18-detail-toc') });
await page.evaluate(() => document.querySelectorAll('[data-toc-index]')[1].click());
await page.waitForFunction(() => window.__jingpai.loc?.section >= 1, { timeout: 30000 }).catch(async e => { console.log('LOC TIMEOUT', await page.evaluate(() => document.body.innerText.slice(0,300)), errors); throw e; });
await sleep(1200);
const loc = await page.evaluate(() => ({ section: window.__jingpai.loc?.section, ch: window.__jingpai.loc?.chapterTitle }));
ok(loc.section >= 1, '目录点章跳到该章', JSON.stringify(loc));
/* 阅读菜单：上下页去掉，只留目录/搜索/朗读/设置 */
await page.evaluate(() => window.__jingpai.toggleMenu(true));
await sleep(400);
const menuBtns = await page.evaluate(() =>
  [...document.querySelectorAll('.menu-actions button')].map(b => b.textContent.trim()));
ok(menuBtns.join() === '目录,夜间,设置', '阅读底栏目录/夜间/设置无上下页', menuBtns.join());
const topBtns = await page.evaluate(() => ['rBack','rBookmarkTop','rSearch','rTocTop','rTts']
  .map(id => !!document.getElementById(id)));
ok(topBtns.every(Boolean), '顶栏返回/书签/搜索/目录+悬浮朗读钮', topBtns.join());
const stats4 = await page.evaluate(() => document.querySelector('.r-stats4').innerText.replace(/\s+/g, ' '));
ok(stats4.includes('阅读时长') && stats4.includes('阅读进度') && stats4.includes('阅读速度') && stats4.includes('笔记'),
  '底栏四栏统计真数据', stats4);
const chBtns = await page.evaluate(() => [document.querySelector('#rPrevCh')?.textContent, document.querySelector('#rNextCh')?.textContent]);
ok(chBtns.join() === '上一章,下一章', '上一章+滑杆+下一章', chBtns.join());
await page.screenshot({ path: shot('18-reader-menu') });
/* 设置面板（Reeden 式） */
await page.click('#rSet'); await sleep(500);
const setText = await page.evaluate(() => document.querySelector('.set-panel').innerText.replace(/\s+/g, ' '));
ok(setText.includes('暗') && setText.includes('字体') && setText.includes('排版')
  && setText.includes('阅读主题') && setText.includes('淡绿') && setText.includes('纸白')
  && setText.includes('经典仿真') && setText.includes('更多设置'), '设置面板滑杆/主题色卡/入口', setText.slice(0, 160));
await page.screenshot({ path: shot('18-reader-settings') });
await page.evaluate(() => document.querySelector('[data-bg="#e8f0e4"]').click()); await sleep(600);
const bgNow = await page.evaluate(() => window.__jingpai.settings.bg);
ok(bgNow === '#e8f0e4', '主题色卡真生效', bgNow);
await page.click('#goFont'); await sleep(400);
ok(await page.evaluate(() => document.querySelector('.set-panel').innerText.includes('导入自备字体')),
  '字体入口含导入');
await page.click('#setBack'); await sleep(300);
await page.evaluate(() => document.querySelector('.set-wrap').click()); await sleep(300);
/* 目录面板（Reeden 式） */
await page.evaluate(() => window.__jingpai.showToc('toc')); await sleep(500);
const tocText = await page.evaluate(() => document.querySelector('.toc-panel').innerText.replace(/\s+/g, ' ').slice(0, 220));
ok(tocText.includes('斗破苍穹') && tocText.includes('信息') && tocText.includes('目录')
  && tocText.includes('笔记') && tocText.includes('统计') && tocText.includes('已读')
  && !tocText.includes('AI') && !tocText.includes('书评'), '目录面板页签+已读章数', tocText);
await page.screenshot({ path: shot('18-reader-toc') });
await page.evaluate(() => document.querySelector('.toc').remove()); await sleep(300);
await page.evaluate(() => window.__jingpai.toggleMenu(true)); await sleep(300);
/* 返回逻辑逐条 */
const back = () => page.evaluate(() => window.__jingpai.handleBack());
ok(await back() === 'menu', '阅读菜单开着先关菜单不退页');
await page.evaluate(() => window.__jingpai.showToc('toc')); await sleep(300);
ok(await back() === 'panel', '目录抽屉开着先关抽屉');
ok(await back() === 'reader', '阅读返回进来处');
await sleep(600);
const afterReader = await page.evaluate(() => document.querySelector('.bd-head') ? 'detail' : document.body.innerText.slice(0, 60));
ok(afterReader === 'detail', '从详情进阅读返回详情', afterReader);
ok(await back() === 'shelf', '详情返回书架（进来处）');
await sleep(400);
// 统计子页返回统计
await page.evaluate(() => { document.querySelector('[data-nav="stats"]').click(); });
await sleep(400);
await page.evaluate(() => document.querySelector('#goCalendar').click()); await sleep(300);
const sb = await back(); ok(sb === 'stats', '统计子页返回统计', sb);
await sleep(300);
// 书架菜单先关
await page.evaluate(() => { document.querySelector('[data-nav="shelf"]').click(); });
await sleep(400);
await page.click('#shelfMore'); await sleep(300);
ok(await back() === 'sheet', '书架菜单开着先关菜单');
// 首页双击退出提示
await page.evaluate(() => { document.querySelector('[data-nav="home"]').click(); });
await sleep(400);
ok(await back() === 'exit-hint', '首页返回不误退（提示再按一次）');
const toastText = await page.evaluate(() => document.querySelector('.toast')?.textContent || '');
ok(toastText.includes('再按一次退出'), '双击退出提示', toastText);
ok(errors.length === 0, '无 JS 错误', errors.join('; '));
console.log(`\n详情实测 ${pass}/${pass + fail}`);
await browser.close(); server.kill();
process.exit(fail ? 1 : 0);
