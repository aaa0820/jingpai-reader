#!/usr/bin/env node
// 书架+本地导入全流程实测：三本精排样本 + 云端书库测试书（分类/合并/重复/待确认/损坏）。
// 用法：SAMPLE=诸神.epub BOOK1=阴脉.epub BOOK2=大魏.epub FONT=天真体.ttf node tests/shelf-e2e.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { mkdirSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';

const { SAMPLE, BOOK1, BOOK2, FONT } = process.env;
if (!SAMPLE || !BOOK1 || !BOOK2 || !FONT) { console.error('需要 SAMPLE/BOOK1/BOOK2/FONT'); process.exit(2); }
const PORT = 8799, BASE = `http://127.0.0.1:${PORT}`;
mkdirSync(new URL('./screenshots', import.meta.url), { recursive: true });
const shot = n => new URL(`./screenshots/${n}.png`, import.meta.url).pathname;
const FIX = new URL('../../cloud-library/tests/fixtures/', import.meta.url).pathname;
const OWN = new URL('./fixtures-shelf/', import.meta.url).pathname;
// 重复文件：同内容改名（按 SHA-256 内容去重应识别）
copyFileSync(FIX + '纳斯达克指数投资指南.epub', '/tmp/改名后的投资书.epub');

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
page.on('dialog', d => d.accept());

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
await page.waitForFunction(() => document.querySelector('.shelf-empty'), { timeout: 20000 });
ok(true, '空书架首页（不平铺、导入入口）');

/* 导入：三样本 + 测试书一批 */
await page.click('#emptyImport');
await page.waitForSelector('#importDrop');
const files = [
  SAMPLE, BOOK1, BOOK2,
  FIX + '斗破苍穹-天蚕土豆.epub', FIX + '斗破苍穹-天蚕土豆.txt',
  FIX + '纳斯达克指数投资指南.epub', '/tmp/改名后的投资书.epub',
  FIX + '中国历史通史-吕思勉.pdf', FIX + '无名手稿-佚名.txt',
  OWN + '测试GBK书-佚名.txt', OWN + '损坏的书.epub',
];
const input = await page.$('#shFileInput');
await input.uploadFile(...files);
await page.waitForFunction(() => document.querySelectorAll('.preview-item').length >= 11, { timeout: 120000 });
await sleep(600);
const preview = await page.evaluate(() => [...document.querySelectorAll('.preview-item')].map(el => ({
  title: el.querySelector('.imp-title').value,
  cat: el.querySelector('.imp-cat').value,
  note: el.querySelector('.imp-fields p').textContent,
  checked: el.querySelector('.imp-check').checked,
})));
console.log('预览', JSON.stringify(preview, null, 1));
const byTitle = t => preview.filter(p => p.title.includes(t));
ok(byTitle('诸神愚戏').length === 1 && byTitle('阴脉先生').length === 1 && byTitle('大魏芳华').length === 1, '三本样本解析出书名');
ok(byTitle('斗破苍穹').every(p => p.cat === '网络小说|玄幻'), '斗破自动分类玄幻', JSON.stringify(byTitle('斗破苍穹').map(p => p.cat)));
ok(byTitle('斗破苍穹').some(p => p.note.includes('合并')), '同书多格式合并提示');
ok(byTitle('纳斯达克').filter(p => p.note.includes('已有相同文件')).length === 1, '改名重复文件按内容识别');
ok(byTitle('中国历史通史').length === 1, 'PDF 解析出书名');
ok(byTitle('无名手稿')[0]?.cat === '待确认|', '认不出进待确认');
ok(byTitle('损坏的书')[0]?.note.includes('解析失败'), '损坏文件单本报错不中断');
await page.screenshot({ path: shot('13-import-preview') });

/* 待确认批量改类后入库 */
await page.click('#impSelPending');
await page.evaluate(() => {
  const sel = document.querySelector('#impBatchCat');
  sel.value = '网络小说|悬疑';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
});
await sleep(300);
await page.click('#impSelAll');
await sleep(300);
await page.click('#impCommit');
await page.waitForFunction(() => document.querySelector('.import-summary'), { timeout: 120000 });
const summary = await page.evaluate(() => document.querySelector('.import-summary').textContent.replace(/\s+/g, ' '));
console.log('汇总', summary);
ok(/新增 \d+ 本/.test(summary) && summary.includes('重复跳过 1') && summary.includes('失败 1'), '导入汇总新增/重复/失败', summary);
const lib = await page.evaluate(() => ({
  books: window.__jingpai.shelf.books.map(b => `${b.title}|${b.top}/${b.sub}`),
  files: window.__jingpai.shelf.fileMetas.length,
}));
console.log('书库', JSON.stringify(lib));
ok(lib.books.filter(t => t.startsWith('斗破苍穹')).length === 1, '斗破 epub+txt 合并为一本');
ok(lib.books.length === 8, '入库 8 本（3样本+斗破+纳指+历史+无名+GBK）', String(lib.books.length));

/* 首页（见山式大封面） */
await page.click('#impGoHome');
await sleep(2600);
const home = await page.evaluate(() => ({
  text: document.querySelector('#shelfScroll').innerText.replace(/\s+/g, ' ').slice(0, 220),
  hero: document.querySelectorAll('.hero-slide').length,
  heroCover: !!document.querySelector('.cover.hero'),
  bottom: document.querySelectorAll('.bottom-capsule button').length,
  nav: [...document.querySelectorAll('.bottom-capsule button')].map(b => b.innerText.replace(/\s/g, '')),
  allBooks: !!document.querySelector('#allBooksEntry'),
}));
console.log('首页', JSON.stringify(home));
ok(home.bottom === 4 && home.nav.join() === '首页,书架,统计,我的', '底栏四项毛玻璃胶囊', home.nav.join());
ok(home.hero === 0 && home.text.includes('首页') && home.text.includes('还没有阅读记录') && !home.allBooks, '首页=阅读历史（没读过不进首页，空状态提示去书架）', home.text.slice(0, 80));
await page.screenshot({ path: shot('13-home-added') });

/* 书架页（Reeden 式网格）+ 分类下拉 */
await page.click('[data-nav="shelf"]');
await sleep(1200);
const shelfPage = await page.evaluate(() => ({
  title: document.querySelector('.shelf-title')?.innerText.replace(/\s/g, ''),
  search: document.querySelector('#shSearchBtn')?.innerText.replace(/\s+/g, ' '),
  cards: document.querySelectorAll('.book-card').length,
  progress: [...document.querySelectorAll('.bc-progress')].map(e => e.textContent),
}));
console.log('书架', JSON.stringify(shelfPage));
ok(shelfPage.title.includes('全部') && shelfPage.search.includes('搜索 8 本书'), '书架全部标题+搜索胶囊', JSON.stringify(shelfPage));
ok(shelfPage.cards === 8 && shelfPage.progress.every(t => t === '未读过'), '三列网格+未读过进度文案');
await page.screenshot({ path: shot('13-shelf') });
/* 长按封面出菜单（详情/改分类/删除），每本下面无…钮 */
await page.evaluate(() => document.querySelector('.book-card')
  .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' })));
await sleep(750);
const longPress = await page.evaluate(() => ({
  sheet: document.querySelector('.sheet-wrap')?.innerText.replace(/\s+/g, ' ') || '',
  moreBtns: document.querySelectorAll('.bc-more').length,
}));
ok(longPress.moreBtns === 0 && longPress.sheet.includes('详情') && longPress.sheet.includes('删除'),
  '长按封面出菜单、无…钮', longPress.sheet.slice(0, 60));
await page.evaluate(() => document.querySelector('.sheet-item.cancel')?.click());
await sleep(400);
await page.click('#catDropdown');
await sleep(500);
await page.screenshot({ path: shot('13-category-dropdown') });
await page.evaluate(() => [...document.querySelectorAll('#catPanel [data-cat]')]
  .find(b => b.dataset.cat === '网络小说|玄幻')?.click());
await sleep(700);
const cat = await page.evaluate(() => ({
  title: document.querySelector('.shelf-title')?.innerText.replace(/\s/g, ''),
  text: document.querySelector('#shelfScroll').innerText.replace(/\s+/g, ' ').slice(0, 160),
}));
ok(cat.title.includes('玄幻') && cat.text.includes('斗破苍穹'), '分类下拉切玄幻有斗破', JSON.stringify(cat));
await page.evaluate(() => { // 切回全部，后面搜索/详情走全量
  document.querySelector('#catDropdown').click();
  document.querySelector('#catPanel [data-cat="|"]').click();
});
await sleep(600);

/* 搜索拼音首字母 */
await page.click('#shSearchBtn');
await page.waitForSelector('#shelfSearch');
await page.type('#shelfSearch', 'dp');
await sleep(700);
const search = await page.evaluate(() => document.querySelector('#searchOut').innerText.replace(/\s+/g, ' '));
ok(search.includes('斗破苍穹'), '拼音首字母 dp 搜到斗破', search.slice(0, 80));
await page.screenshot({ path: shot('13-search') });

/* 详情 + 多格式切换 + TXT 阅读 */
await page.evaluate(() => document.querySelector('#searchOut [data-book]')?.click());
await sleep(700);
const detail = await page.evaluate(() => document.querySelector('#shelfScroll').innerText.replace(/\s+/g, ' ').slice(0, 220));
console.log('详情', detail);
ok(detail.includes('EPUB') && detail.includes('TXT') && detail.includes('继续阅读') || detail.includes('开始阅读'), '详情多格式+阅读入口');
await page.screenshot({ path: shot('13-detail') });
await page.evaluate(() => document.querySelector('[data-tab="info"]').click());
await sleep(300);
await page.evaluate(() => document.querySelector('[data-read-format="txt"]')?.click());
await sleep(600);
await page.evaluate(() => document.querySelector('#detailRead').click());
await page.waitForFunction(() => window.__jingpai.textReader?.chapters.length >= 2, { timeout: 20000 });
await sleep(600);
await page.evaluate(() => window.__jingpai.toggleMenu(true));
await sleep(400);
await page.click('#rNextCh');
await sleep(600);
const txt = await page.evaluate(() => document.querySelector('#rBody').innerText.replace(/\s+/g, ' ').slice(0, 120));
ok(txt.includes('斗之力'), 'TXT 章节识别打开阅读', txt);
await page.evaluate(() => window.__jingpai.toggleMenu(true));
await sleep(400);
await page.evaluate(() => document.querySelector('#rBack').click());
await sleep(900);
const cont = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 300));
ok(cont.includes('继续阅读') && cont.includes('斗破苍穹'), '阅读返回进来处详情', cont.slice(0, 100));

/* 样本 EPUB 阅读 + 下拉书签 */
// 详情页无底栏（照 Reeden），先返回再进书架
await page.evaluate(() => document.querySelector('#detailBack')?.click());
await sleep(600);
await page.evaluate(() => document.querySelector('[data-nav="shelf"]')?.click());
await sleep(900);
const capsule = await page.evaluate(() => document.querySelector('#continueCapsule')?.innerText.replace(/\s+/g, ' ') || '');
ok(capsule.includes('继续阅读') && capsule.includes('斗破苍穹'), '书架悬浮继续阅读胶囊', capsule);
await page.screenshot({ path: shot('13-shelf-continue') });
await page.evaluate(() => {
  const b = window.__jingpai.shelf.books.find(x => x.title.includes('诸神愚戏'));
  document.querySelector(`.book-card[data-book="${b.id}"]`)?.click();
});
await sleep(700);
await page.click('#detailRead');
await page.waitForFunction(() => window.__jingpai.reader && window.__jingpai.loc, { timeout: 60000 });
await sleep(1500);
const idx = await page.evaluate(() => window.__jingpai.reader.toc.findIndex(t => /第\s*1\s*章/.test(t.label)));
await page.evaluate(i => window.__jingpai.reader.gotoToc(i), idx);
await sleep(1800);
const before = await page.evaluate(() => window.__jingpai.bookData.bookmarks.length);
// 模拟下拉手势（pointer 事件打进 iframe 文档）
await page.evaluate(() => {
  const doc = document.querySelector('#rBody iframe.epub-frame').contentDocument;
  const fire = (type, x, y) => doc.dispatchEvent(new PointerEvent(type,
    { pointerId: 7, clientX: x, clientY: y, bubbles: true, pointerType: 'touch', isPrimary: true }));
  fire('pointerdown', 195, 200);
  fire('pointermove', 197, 300);
  fire('pointerup', 197, 310);
});
await sleep(600);
const after = await page.evaluate(() => window.__jingpai.bookData.bookmarks.length);
ok(after === before + 1, '下拉添加书签', `${before} -> ${after}`);
await page.evaluate(() => window.__jingpai.toggleMenu(true));
await sleep(400);
await page.evaluate(() => document.querySelector('#rBack').click());
await sleep(1200);
await page.screenshot({ path: shot('13-home') });

/* PDF 阅读 */
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'search' }));
await page.waitForSelector('#shelfSearch');
await page.type('#shelfSearch', '中国历史');
await sleep(700);
await page.evaluate(() => document.querySelector('#searchOut [data-book]')?.click());
await sleep(600);
await page.click('#detailRead');
await page.waitForFunction(() => document.querySelector('#rBody canvas.pdf-page'), { timeout: 30000 });
ok(true, 'PDF 逐页渲染打开');
await page.evaluate(() => window.__jingpai.toggleMenu(true));
await sleep(400);
await page.evaluate(() => document.querySelector('#rBack').click());
await sleep(800);

/* GBK TXT */
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'search' }));
await page.waitForSelector('#shelfSearch');
await page.type('#shelfSearch', 'GBK');
await sleep(700);
await page.evaluate(() => document.querySelector('#searchOut [data-book]')?.click());
await sleep(600);
await page.click('#detailRead');
await page.waitForFunction(() => window.__jingpai.textReader?.chapters.length >= 2, { timeout: 20000 });
await page.evaluate(() => window.__jingpai.toggleMenu(true));
await sleep(400);
await page.click('#rNextCh');
await sleep(500);
const gbk = await page.evaluate(() => document.querySelector('#rBody').innerText.replace(/\s+/g, ' ').slice(0, 120));
ok(gbk.includes('GBK编码的正文'), 'GBK TXT 兜底解码', gbk);
await page.evaluate(() => window.__jingpai.toggleMenu(true));
await sleep(400);
await page.evaluate(() => document.querySelector('#rBack').click());
await sleep(800);

/* 刷新持久化 */
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__jingpai.shelf?.books.length === 8, { timeout: 30000 });
await sleep(800);
const persisted = await page.evaluate(() => ({
  books: window.__jingpai.shelf.books.length,
  cont: document.querySelector('#shelfScroll').innerText.includes('继续阅读'),
  bm: Object.keys(localStorage).filter(k => k.startsWith('jingpaiData:')).length,
}));
ok(persisted.books === 8 && persisted.cont, '刷新后书架/继续阅读还在', JSON.stringify(persisted));

/* 统计独立页（Readest 式四卡）+ 我的 */
await page.evaluate(() => document.querySelector('[data-nav="stats"]')?.click());
await sleep(900);
const stats = await page.evaluate(() => ({
  text: document.querySelector('#shelfScroll').innerText.replace(/\s+/g, ' '),
  bars: document.querySelectorAll('.bar-col').length,
  actCells: document.querySelectorAll('.act-months .act-cell:not(.empty)').length,
}));
console.log('统计', stats.text.slice(0, 320), 'bars', stats.bars, 'act', stats.actCells);
ok(stats.text.includes('阅读统计') && stats.text.includes('阅读时长') && stats.text.includes('日均'), '统计时长卡周/月/年+日均');
ok(stats.bars === 7, '周柱状图7柱', String(stats.bars));
ok(stats.actCells >= 365, '活动卡全年热力格', String(stats.actCells));
ok(stats.text.includes('概览') && stats.text.includes('今日阅读速度') && stats.text.includes('当前连续天数'), '概览卡速度/连续天数');
ok(stats.text.includes('全部时间') && stats.text.includes('页数') && stats.text.includes('按书籍统计'), '全部时间卡页数/按书籍入口');
await page.screenshot({ path: shot('13-stats') });
// 月/年切换 + 箭头
await page.evaluate(() => document.querySelector('[data-period="month"]')?.click());
await sleep(400);
const monthBars = await page.evaluate(() => document.querySelectorAll('.bar-col').length);
ok(monthBars >= 28, '月柱状图按日', String(monthBars));
await page.evaluate(() => document.querySelector('[data-period="year"]')?.click());
await sleep(400);
const yearBars = await page.evaluate(() => document.querySelectorAll('.bar-col').length);
ok(yearBars === 12, '年柱状图12月', String(yearBars));
await page.evaluate(() => document.querySelector('#periodPrev')?.click());
await sleep(400);
const prevYear = await page.evaluate(() => document.querySelector('.stat-range')?.innerText);
ok(/\d{4} 年/.test(prevYear) && !prevYear.startsWith(String(new Date().getFullYear())), '年份箭头切上一年', prevYear);
await page.evaluate(() => document.querySelector('[data-period="week"]')?.click());
await sleep(400);
// 读书日历 + 按书籍统计子页
await page.evaluate(() => document.querySelector('#goCalendar')?.click());
await sleep(600);
const cal = await page.evaluate(() => document.querySelector('#shelfScroll').innerText.replace(/\s+/g, ' ').slice(0, 200));
ok(cal.includes('读书日历') && /\d{4}-\d{2}-\d{2}/.test(cal), '读书日历每天记录', cal.slice(0, 100));
await page.screenshot({ path: shot('13-stats-calendar') });
await page.click('#calBack');
await sleep(500);
await page.evaluate(() => document.querySelector('#goBookStats')?.click());
await sleep(700);
const bs = await page.evaluate(() => document.querySelector('#shelfScroll').innerText.replace(/\s+/g, ' ').slice(0, 260));
ok(bs.includes('按书籍统计') && bs.includes('诸神愚戏'), '按书籍统计列表', bs.slice(0, 120));
await page.screenshot({ path: shot('13-stats-books') });
await page.click('#bsBack');
await sleep(500);
await page.evaluate(() => document.querySelector('[data-nav="me"]')?.click());
await sleep(900);
const me = await page.evaluate(() => document.querySelector('#shelfScroll').innerText.replace(/\s+/g, ' ').slice(0, 260));
console.log('我的', me);
ok(me.includes('8') && me.includes('占用空间') && me.includes('笔记') && me.includes('存储管理') && !me.includes('热力图'), '我的分组列表，统计不重复', me.slice(0, 120));
await page.screenshot({ path: shot('13-me') });

/* 600 本量级：分页渲染 */
await page.evaluate(() => window.__jingpai.shelf.debugSeed(600));
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'list', top: '', sub: '', title: '全部藏书' }));
await sleep(900);
const big = await page.evaluate(() => ({
  cards: document.querySelectorAll('.book-card').length,
  more: document.querySelector('#loadMore')?.textContent || '',
}));
console.log('600本', JSON.stringify(big));
ok(big.cards <= 48 && big.more.includes('608'), '600本分页渲染不全画', JSON.stringify(big));
await page.screenshot({ path: shot('13-all-books') });

ok(errors.length === 0, '无 JS 错误', errors.slice(0, 3).join(' | '));
console.log(`\n书架实测 ${pass}/${pass + fail} 通过`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
