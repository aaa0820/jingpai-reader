#!/usr/bin/env node
// 600 本量级硬指标实测：合成书（txt/epub/pdf 副本）+ 真实大样本，走真实导入 UI。
// 引用模式下解析只区间读（抽样指纹+OPF/封面），不全量 SHA-256、不整本读入。
// 量：解析预览/入库耗时、JS 堆、去重/合并/失败数、书架渲染与拼音搜索、
// 打开大精排 epub 首屏与连翻、进度/书签/划线持久化、备份导出→清数据→导入恢复。
// 用法：SAMPLE=大样本.epub FONT=天真体.ttf node tests/scale-e2e.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, copyFileSync, statSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const { SAMPLE, FONT } = process.env;
if (!SAMPLE || !FONT) { console.error('需要 SAMPLE/FONT'); process.exit(2); }
const PORT = 8803, BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗'} ${n} ${x}`); };

/* ---- 合成书生成（/tmp，不进项目） ---- */
const DIR = join(tmpdir(), 'jingpai-scale-fixtures');
rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true });
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zipStore(entries) { // entries: [[name, string]]
  const parts = [], central = []; let off = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text), nameBuf = Buffer.from(name), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(off, 42);
    central.push(cen, nameBuf);
    off += 30 + nameBuf.length + data.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cenBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cenBuf, end]);
}
const body = seed => Array.from({ length: 60 }, (_, i) =>
  `第${i + 1}章 测试章节${seed}-${i + 1}\n` + '这是合成测试正文，用来量导入与渲染性能。'.repeat(40) + '\n').join('\n');
const files = [];
for (let i = 0; i < 500; i++) { // 500 txt，约 55KB/本
  const p = join(DIR, i === 0 ? '合成小说000-李四.txt' : `合成小说${String(i).padStart(3, '0')}-作者${i % 80}.txt`);
  writeFileSync(p, body(i)); files.push(p);
}
for (let i = 0; i < 90; i++) { // 90 epub
  const title = `合成精排${String(i).padStart(3, '0')}`;
  const p = join(DIR, `${title}-作者${i % 30}.epub`);
  writeFileSync(p, zipStore([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ['OEBPS/content.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="id" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:scale-${i}</dc:identifier><dc:title>${title}</dc:title><dc:creator>作者${i % 30}</dc:creator><dc:language>zh</dc:language></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`],
    ['OEBPS/c1.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body><h1>第一章 开始</h1><p>${'合成精排正文。'.repeat(200)}</p></body></html>`],
  ]));
  files.push(p);
}
const FIX = new URL('../../cloud-library/tests/fixtures/', import.meta.url).pathname;
for (let i = 0; i < 5; i++) { // 5 份同内容 PDF（改名）→ 应 1 入库 4 重复
  const p = join(DIR, `合成PDF${i}-佚名.pdf`);
  copyFileSync(FIX + '中国历史通史-吕思勉.pdf', p); files.push(p);
}
// 同书多格式合并：与合成小说000同名同作者的 epub
const mergeP = join(DIR, '合成小说000-李四.epub');
writeFileSync(mergeP, zipStore([
  ['mimetype', 'application/epub+zip'],
  ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
  ['OEBPS/content.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="id" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:scale-merge</dc:identifier><dc:title>合成小说000</dc:title><dc:creator>李四</dc:creator><dc:language>zh</dc:language></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>'],
  ['OEBPS/c1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第一章</h1><p>合并测试</p></body></html>'],
]));
files.push(mergeP);
// 损坏 epub 1 本 + 真实大样本 1 本 + 大样本改名副本 1 本（重复）
const badP = join(DIR, '损坏合成书-佚名.epub'); writeFileSync(badP, 'not a zip at all'); files.push(badP);
files.push(SAMPLE);
const dupP = join(DIR, '大样本改名副本.epub'); copyFileSync(SAMPLE, dupP); files.push(dupP);
const totalMB = files.reduce((s, f) => s + statSync(f).size, 0) / 1e6;
console.log(`合成+真实共 ${files.length} 个文件，合计 ${totalMB.toFixed(1)} MB（真实样本 ${(statSync(SAMPLE).size / 1e6).toFixed(1)} MB ×2）`);

/* ---- 浏览器 ---- */
const server = spawn('node', ['server.mjs'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), SAMPLE, FONT }, stdio: 'ignore',
});
await sleep(700);
const exe = process.env.CHROME || `${homedir()}/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;
const browser = await puppeteer.launch({ executablePath: exe, args: ['--no-sandbox', '--enable-precise-memory-info'] });
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('dialog', d => d.accept());
const heap = () => page.evaluate(() => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : -1);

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

const tParse0 = Date.now();
const input = await page.$('#shFileInput');
await input.uploadFile(...files);
await page.waitForFunction(n => document.body.innerText.includes(`预览 ${n} 本`), { timeout: 600000 }, files.length);
const parseMs = Date.now() - tParse0;
const heapAfterParse = await heap();
const previewHead = await page.evaluate(() => document.querySelector('.sh-sec-head')?.innerText || '');
console.log(`解析预览 ${files.length} 本耗时 ${parseMs} ms，JS堆 ${heapAfterParse} MB，${previewHead.replace(/\n/g, ' ')}`);
ok(parseMs < 300000, '600本解析预览完成', `${parseMs}ms`);
ok(await page.evaluate(() => document.body.innerText.includes('引用原文件，不占双份空间')),
  '导入页引用原文件说明');
ok(await page.evaluate(() => window.__jingpai.shelf.fileMetas.length === 0),
  '预览阶段未入库');

const tCommit0 = Date.now();
await page.click('#impCommit');
await page.waitForFunction(() => document.querySelector('.import-summary'), { timeout: 600000 });
const commitMs = Date.now() - tCommit0;
const summary = await page.evaluate(() => document.querySelector('.import-summary').innerText.replace(/\s+/g, ' '));
const counts = await page.evaluate(() => ({
  books: window.__jingpai.shelf.books.length,
  fileMetas: window.__jingpai.shelf.fileMetas.length,
}));
console.log(`入库耗时 ${commitMs} ms，JS堆 ${await heap()} MB，汇总：${summary}，书 ${counts.books} 文件 ${counts.fileMetas}`);
ok(/重复跳过 [5-9]/.test(summary), '去重：PDF副本4+大样本副本1 被跳过', summary);
ok(/合并 [1-9]/.test(summary), '同书多格式合并', summary);
ok(/失败 1/.test(summary), '损坏本单本失败不中断', summary);
ok(counts.books >= 590, '入库书数 590+', JSON.stringify(counts));

/* 书架渲染 + 拼音搜索 + 加载更多滚动 */
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'shelf' }, { clear: true }));
await sleep(800);
const shelfInfo = await page.evaluate(() => ({
  cards: document.querySelectorAll('.book-card, .shelf-card, [data-book]').length,
  text: document.body.innerText.slice(0, 120).replace(/\n/g, ' '),
}));
console.log('书架首屏', JSON.stringify(shelfInfo), 'JS堆', await heap(), 'MB');
const tSearch0 = Date.now();
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'search' }, { clear: true }));
await sleep(300);
await page.type('#shelfSearch', 'hcxs042');
await sleep(600);
const searchInfo = await page.evaluate(() => document.body.innerText.slice(0, 200).replace(/\n/g, ' '));
console.log(`拼音搜索 hcxs042 耗时约 ${Date.now() - tSearch0} ms，结果：${searchInfo}`);
ok(searchInfo.includes('合成小说042'), '拼音首字母搜到目标书');

/* 打开真实大样本：首屏 + 连翻 */
await page.evaluate(() => {
  const shelf = window.__jingpai.shelf;
  const book = shelf.books.reduce((a, b) => {
    const size = shelf.fileMetas.filter(f => f.bookId === b.id).reduce((s, f) => s + f.size, 0);
    return size > a.size ? { book: b, size } : a;
  }, { book: null, size: 0 }).book;
  window.__scaleBookId = book.id;
  shelf.show({ name: 'detail', id: book.id }, { clear: true });
});
await sleep(1000);
const tOpen0 = Date.now();
await page.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find(b => /开始阅读|继续阅读/.test(b.innerText));
  btn?.click();
});
await page.waitForFunction(() => window.__jingpai?.reader && window.__jingpai?.loc, { timeout: 120000 });
const openMs = Date.now() - tOpen0;
await sleep(1500);
console.log(`打开大样本（书架→阅读首屏）${openMs} ms，JS堆 ${await heap()} MB`);
ok(openMs < 30000, '大样本打开首屏', `${openMs}ms`);
const tocIdx = await page.evaluate(() => window.__jingpai.reader.toc.findIndex(t => /第\s*2\s*章/.test(t.label)));
const tChap0 = Date.now();
await page.evaluate(i => window.__jingpai.reader.gotoToc(i), tocIdx);
await sleep(2000);
console.log(`跳第2章 ${Date.now() - tChap0} ms（含2s等待）`);
const turns = [];
for (let k = 0; k < 6; k++) {
  const t0 = Date.now();
  await page.evaluate(() => window.__jingpai.reader.turnAnimated(1));
  turns.push(Date.now() - t0);
  await sleep(450);
}
console.log('连翻6页每页耗时 ms', turns.join(','), 'JS堆', await heap(), 'MB');

/* 进度/书签/划线持久化 + 备份往返 */
await page.evaluate(() => window.__jingpai.addBookmark?.());
await sleep(500);
const before = await page.evaluate(() => ({
  loc: { section: window.__jingpai.loc.section, page: window.__jingpai.loc.page },
  data: JSON.parse(localStorage.getItem(`jingpaiData:${window.__scaleBookId}`) || '{}'),
}));
console.log('翻页后位置', JSON.stringify(before.loc), '书签数', before.data.bookmarks?.length || 0);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => document.querySelector('.shelf, .home-page'), { timeout: 30000 });
await sleep(1000);
const after = await page.evaluate(id => {
  const shelf = window.__jingpai.shelf;
  const book = shelf.books.find(b => b.id === id);
  return { books: shelf.books.length, progress: book?.progress,
    data: JSON.parse(localStorage.getItem(`jingpaiData:${id}`) || '{}') };
}, await page.evaluate(() => window.__scaleBookId).catch(() => null) || before.data && await page.evaluate(() => {
  const shelf = window.__jingpai.shelf;
  return shelf.books.reduce((a, b) => {
    const size = shelf.fileMetas.filter(f => f.bookId === b.id).reduce((s, f) => s + f.size, 0);
    return size > a.size ? { id: b.id, size } : a;
  }, { id: null, size: 0 }).id;
}));
console.log('刷新后书数', after.books, '进度', JSON.stringify(after.progress), '书签数', after.data.bookmarks?.length || 0);
ok(after.books >= 590 && (after.progress?.percent || 0) > 0, '刷新后书架与进度持久化');

/* 备份：截获导出 blob → 清掉该书进度数据 → 导入恢复 */
const backupText = await page.evaluate(async () => {
  let captured = null;
  const orig = URL.createObjectURL.bind(URL);
  URL.createObjectURL = blob => { captured = blob; return orig(blob); };
  window.__jingpai.shelf.show({ name: 'me' }, { clear: true });
  await new Promise(r => setTimeout(r, 600));
  document.querySelector('[data-me="sync"]')?.click();
  await new Promise(r => setTimeout(r, 600));
  document.querySelector('#backupExport')?.click();
  await new Promise(r => setTimeout(r, 600));
  URL.createObjectURL = orig;
  return captured ? await captured.text() : '';
});
console.log('备份文件大小', backupText.length, '字节');
ok(backupText.includes('"kind": "backup"') || backupText.includes('"kind":"backup"'), '备份导出生成');
if (backupText) {
  const backupPath = join(DIR, 'backup.json');
  writeFileSync(backupPath, backupText);
  const bookId = JSON.parse(backupText).books
    .map(b => ({ id: b.id, size: (b.files || []).reduce((s, f) => s + (f.size || 0), 0) }))
    .sort((a, b) => b.size - a.size)[0].id;
  await page.evaluate(id => {
    localStorage.removeItem(`jingpaiData:${id}`);
    const shelf = window.__jingpai.shelf;
    const book = shelf.books.find(b => b.id === id);
    if (book) { book.progress = null; }
  }, bookId);
  const fileInput = await page.$('#backupFile');
  if (fileInput) {
    await fileInput.uploadFile(backupPath);
    await sleep(2500);
    const restored = await page.evaluate(id => ({
      data: JSON.parse(localStorage.getItem(`jingpaiData:${id}`) || '{}'),
      progress: window.__jingpai.shelf.books.find(b => b.id === id)?.progress,
    }), bookId);
    console.log('备份恢复后书签数', restored.data.bookmarks?.length || 0, '进度', JSON.stringify(restored.progress));
    ok((restored.data.bookmarks?.length || 0) > 0 && (restored.progress?.percent || 0) > 0, '备份导入恢复进度与书签');
  } else ok(false, '备份导入入口存在');
}
ok(errors.length === 0, '无 JS 错误', errors.slice(0, 3).join(' | '));
console.log(`\n量级实测 ${pass}/${pass + fail} 通过`);
await browser.close(); server.kill();
process.exit(fail ? 1 : 0);
