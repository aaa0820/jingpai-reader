#!/usr/bin/env node
// 引用原文件模式实测：假原生桥模拟 SAF（持久授权后的 Uri 引用），
// 验：导入不复制本体（fileData 为空）、抽样指纹去重、打开读原文件、
// 原文件丢失提示+重新关联、旧副本转引用删副本、备份带引用恢复。
// 用法：SAMPLE=大样本.epub FONT=天真体.ttf node tests/ref-e2e.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, statSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, basename } from 'node:path';

const { SAMPLE, FONT } = process.env;
if (!SAMPLE || !FONT) { console.error('需要 SAMPLE/FONT'); process.exit(2); }
const PORT = 8805, BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗'} ${n} ${x}`); };

const FIX = new URL('../../cloud-library/tests/fixtures/', import.meta.url).pathname;
const txtPath = join(tmpdir(), 'jingpai-ref-test.txt');
writeFileSync(txtPath, '第一章 开始\n' + '引用模式测试正文。'.repeat(200) + '\n第二章 继续\n' + '正文。'.repeat(200));
const oldTxtPath = join(tmpdir(), '旧副本小说-王五.txt');
writeFileSync(oldTxtPath, '第一章 旧副本\n' + '旧版复制进 App 的书。'.repeat(100));

const refOf = (path, rel) => ({
  name: basename(path), size: statSync(path).size,
  lastModified: Math.round(statSync(path).mtimeMs),
  uri: 'content://jingpai.test/' + encodeURIComponent(rel || basename(path)),
  relativePath: rel || basename(path),
});
const sampleRef = refOf(SAMPLE, '精排/大样本.epub'); sampleRef.name = '大样本.epub';
const dupRef = { ...sampleRef, name: '大样本改名副本.epub', relativePath: '精排/大样本改名副本.epub',
  uri: 'content://jingpai.test/dup' };
const txtRef = refOf(txtPath, '小说/jingpai-ref-test.txt');
const pdfPath = FIX + '中国历史通史-吕思勉.pdf';
const pdfRef = refOf(pdfPath, '出版/中国历史通史-吕思勉.pdf');
const oldRef = refOf(oldTxtPath, '旧副本小说-王五.txt');

const uriToPath = new Map([
  [sampleRef.uri, SAMPLE], [dupRef.uri, SAMPLE], [txtRef.uri, txtPath],
  [pdfRef.uri, pdfPath], [oldRef.uri, oldTxtPath],
]);
const missing = new Set();
const deletedCopies = [];
let pickQueue = [];
let savedBackup = '';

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

await page.exposeFunction('__refPick', async () => ({ files: pickQueue.shift() || [], grantFailed: 0 }));
await page.exposeFunction('__refReadRange', async (uri, offset, length) => {
  if (missing.has(uri) || !uriToPath.has(uri)) throw new Error('原文件找不到了');
  const buf = readFileSync(uriToPath.get(uri)).subarray(offset, offset + length);
  return { base64: buf.toString('base64'), bytes: buf.length };
});
await page.exposeFunction('__refCheck', async uris => ({
  missing: uris.filter(u => missing.has(u) || !uriToPath.has(u)),
}));
await page.exposeFunction('__refUrl', async uri => ({
  url: !missing.has(uri) && uriToPath.get(uri) === SAMPLE
    ? '/private/book.epub'
    : '/__jingpai_ref__/' + encodeURIComponent(uri),
}));
await page.exposeFunction('__refDelete', async path => { deletedCopies.push(path); });
await page.exposeFunction('__refSave', async (name, content) => {
  savedBackup = content; return { saved: true, name };
});
await page.evaluateOnNewDocument(() => {
  window.Capacitor = {
    nativePromise: () => Promise.resolve(),
    addListener: () => Promise.resolve({ remove() {} }),
    convertFileSrc: p => '/__copy__/' + encodeURIComponent(p),
    Plugins: { JingpaiNative: {
      pickBooks: ({ folder }) => window.__refPick(folder),
      readRange: ({ uri, offset, length }) => window.__refReadRange(uri, offset, length),
      checkRefs: ({ uris }) => window.__refCheck(uris),
      refUrl: ({ uri }) => window.__refUrl(uri),
      deleteFile: ({ path }) => window.__refDelete(path),
      cleanupOrphans: async () => {},
      saveTextFile: ({ name, content }) => window.__refSave(name, content),
      setKeepAwake: async () => {}, setImmersive: async () => {},
      setVolumeKeys: async () => {}, ttsSpeak: async () => {}, ttsStop: async () => {},
      exitApp: async () => {},
      addListener: () => Promise.resolve({ remove() {} }),
    } },
  };
});
let interceptionOn = true;
await page.setRequestInterception(true);
page.on('request', req => {
  if (!interceptionOn) return;
  const url = req.url();
  if (url.includes('/__jingpai_ref__/')) {
    const uri = decodeURIComponent(url.split('/__jingpai_ref__/')[1]);
    if (missing.has(uri) || !uriToPath.has(uri)) {
      req.respond({ status: 404, contentType: 'text/plain', body: 'missing' });
    } else {
      req.respond({ status: 200, contentType: 'application/octet-stream',
        body: readFileSync(uriToPath.get(uri)) });
    }
  } else if (url.includes('/__copy__/')) {
    req.respond({ status: 200, contentType: 'text/plain', body: readFileSync(oldTxtPath) });
  } else req.continue();
});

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
const importText = await page.evaluate(() => document.body.innerText);
ok(importText.includes('引用原文件，不占双份空间') && importText.includes('删掉或移动原文件'),
  '导入页说明引用原文件');
mkdirSync(join(homedir(), 'workspace/your_files'), { recursive: true });
await page.screenshot({ path: join(homedir(), 'workspace/your_files/jingpai-ref-import.png') });

/* 文件夹整批引用导入（含改名重复本） */
pickQueue = [[sampleRef, txtRef, pdfRef, dupRef]];
const tParse0 = Date.now();
await page.click('#importDir');
await page.waitForFunction(() => document.body.innerText.includes('预览 4 本'), { timeout: 120000 });
console.log(`引用导入解析 4 本（含36MB样本）${Date.now() - tParse0} ms`);
const previewText = await page.evaluate(() => document.body.innerText);
ok(previewText.includes('重复 1'), '抽样指纹识别改名重复本', previewText.match(/待确认.*/)?.[0] || '');
await page.click('#impCommit');
await page.waitForFunction(() => document.querySelector('.import-summary'), { timeout: 60000 });
const summary = await page.evaluate(() => document.querySelector('.import-summary').innerText);
console.log('汇总', summary.replace(/\s+/g, ' '));
ok(/新增 3/.test(summary) && /重复跳过 1/.test(summary), '引用入库新增3重复1', summary);
const stored = await page.evaluate(async () => {
  const shelf = window.__jingpai.shelf;
  const fileDataCount = await new Promise(res => {
    const req = indexedDB.open('jingpai-library');
    req.onsuccess = () => {
      const c = req.result.transaction('fileData').objectStore('fileData').count();
      c.onsuccess = () => res(c.result); c.onerror = () => res(-1);
    };
    req.onerror = () => res(-1);
  });
  return { books: shelf.books.length, metas: shelf.fileMetas.map(f => ({
    source: f.source, refUri: !!f.refUri, relativePath: f.relativePath,
    nativePath: f.nativePath || null, fingerprint: !!f.fingerprint,
  })), fileDataCount };
});
console.log('入库记录', JSON.stringify(stored));
ok(stored.books === 3 && stored.metas.every(m => m.source === 'ref' && m.refUri && !m.nativePath),
  '只存引用记录不复制本体');
ok(stored.fileDataCount === 0, 'IndexedDB 无书籍本体', String(stored.fileDataCount));
ok(stored.metas.every(m => m.fingerprint && m.relativePath), '相对路径+抽样指纹齐全');

/* 打开大样本读原文件（关拦截：大 body 经 puppeteer 拦截会 ERR_FAILED；
   丢失时 refUrl 指回拦截路径，本地服务器 404 同样触发 REF_MISSING） */
interceptionOn = false;
await page.setRequestInterception(false);
const sampleBookId = await page.evaluate(() => {
  const shelf = window.__jingpai.shelf;
  const meta = shelf.fileMetas.reduce((a, f) => f.size > (a?.size || 0) ? f : a, null);
  window.__sampleBookId = meta.bookId;
  shelf.show({ name: 'detail', id: meta.bookId }, { clear: true });
  return meta.bookId;
});
await sleep(800);
const detailText = await page.evaluate(() => document.body.innerText);
await page.evaluate(() => [...document.querySelectorAll('[data-tab]')]
  .find(b => b.dataset.tab === 'info')?.click());
await sleep(400);
const infoText = await page.evaluate(() => document.body.innerText);
ok(infoText.includes('引用原文件') && infoText.includes('精排/大样本.epub'), '详情标来源与相对路径');
const tOpen0 = Date.now();
await page.evaluate(() => document.querySelector('#detailRead')?.click());
try {
  await page.waitForFunction(() => window.__jingpai?.reader && window.__jingpai?.loc, { timeout: 60000 });
} catch (e) {
  console.log('打开超时现场', await page.evaluate(() => document.body.innerText.slice(0, 500)),
    'errors', errors.slice(0, 5));
  throw e;
}
const openMs = Date.now() - tOpen0;
console.log(`引用打开大样本首屏 ${openMs} ms（上一批复制模式 940 ms）`);
ok(openMs < 30000, '引用打开大样本', `${openMs}ms`);
await page.evaluate(id => window.__jingpai.shelf.updateProgress(id,
  { percent: 42, format: 'epub', position: { chapter: 1, page: 2 } }), sampleBookId);

/* 原文件丢失 → 提示 → 重新关联 */
missing.add(sampleRef.uri);
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'shelf' }, { clear: true }));
await page.evaluate(() => window.__jingpai.shelf.checkMissingRefs());
await sleep(600);
const shelfText = await page.evaluate(() => document.body.innerText);
ok(shelfText.includes('原文件丢失'), '书架标原文件丢失、书不消失');
await page.evaluate(id => window.__jingpai.shelf.show({ name: 'detail', id }, { clear: true }), sampleBookId);
await sleep(600);
await page.evaluate(() => document.querySelector('#detailRead')?.click());
await page.waitForFunction(() => document.body.innerText.includes('原文件找不到了'), { timeout: 30000 });
ok(true, '打开丢失书给重新关联入口');
missing.delete(sampleRef.uri);
pickQueue = [[sampleRef, txtRef, pdfRef]];
await page.evaluate(() => [...document.querySelectorAll('.sheet-item')]
  .find(b => b.innerText.includes('重新选择文件夹'))?.click());
await page.waitForFunction(() => window.__jingpai?.reader && window.__jingpai?.loc, { timeout: 120000 });
await sleep(800);
const afterRelink = await page.evaluate(id => {
  const shelf = window.__jingpai.shelf;
  const meta = shelf.fileMetas.find(f => f.bookId === id);
  const book = shelf.books.find(b => b.id === id);
  return { missing: !!meta.missing, percent: book.progress?.percent };
}, sampleBookId);
ok(!afterRelink.missing && afterRelink.percent !== undefined, '重新关联恢复阅读且进度记录保留',
  JSON.stringify(afterRelink));

/* 旧副本转引用 */
await page.evaluate(async (oldSize) => {
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('jingpai-library');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const put = (store, val) => new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(val);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
  await put('books', { id: 'oldcopybook', title: '旧副本小说', author: '王五', description: '',
    subjects: [], top: '待确认', sub: '', hasCover: false, pinyin: 'jiufuben',
    createdAt: Date.now(), lastReadAt: 0, firstReadAt: 0, progress: null });
  await put('fileMeta', { id: 'oldcopyfile', bookId: 'oldcopybook', format: 'txt',
    name: '旧副本小说-王五.txt', size: oldSize, addedAt: Date.now(),
    nativePath: '/data/books/oldcopy.txt' });
}, statSync(oldTxtPath).size);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__jingpai?.shelf?.books?.length >= 4, { timeout: 30000 });
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'import' }, { clear: true }));
await sleep(400);
pickQueue = [[oldRef]];
await page.click('#importDir');
await page.waitForFunction(() => document.body.innerText.includes('转引用'), { timeout: 60000 });
ok(true, '预览标旧副本转引用');
await page.evaluate(() => document.querySelector('#impCommit')?.click());
try {
  await page.waitForFunction(() => document.querySelector('.import-summary')?.innerText.includes('转引用 1'),
    { timeout: 30000 });
} catch (e) {
  console.log('迁移超时现场', await page.evaluate(() => document.body.innerText.slice(-800)), errors);
  throw e;
}
const migrated = await page.evaluate(() => {
  const f = window.__jingpai.shelf.fileMetas.find(x => x.id === 'oldcopyfile');
  return { source: f.source, refUri: !!f.refUri, nativePath: f.nativePath || null };
});
ok(migrated.source === 'ref' && migrated.refUri && !migrated.nativePath
  && deletedCopies.includes('/data/books/oldcopy.txt'),
  '转引用后删 App 内副本回收空间', JSON.stringify({ migrated, deletedCopies }));

/* 备份带引用：清库后导入恢复 */
await page.evaluate(id => window.__jingpai.shelf.updateProgress(id,
  { percent: 42, format: 'epub', position: { chapter: 1, page: 2 } }), sampleBookId);
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'me' }, { clear: true }));
await sleep(500);
await page.evaluate(() => document.querySelector('[data-me="sync"]')?.click());
await sleep(500);
await page.evaluate(() => document.querySelector('#backupExport')?.click());
await sleep(800);
ok(savedBackup.includes('"relativePath"') && savedBackup.includes('content://jingpai.test'),
  '备份带引用信息', `${savedBackup.length} 字节`);
const backupPath = join(tmpdir(), 'jingpai-ref-backup.json');
writeFileSync(backupPath, savedBackup);
await page.evaluate(async () => {
  localStorage.clear();
  await new Promise(res => { const r = indexedDB.deleteDatabase('jingpai-library'); r.onsuccess = r.onerror = r.onblocked = res; });
});
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.shelf-empty', { timeout: 30000 });
await page.evaluate(() => window.__jingpai.shelf.show({ name: 'me' }, { clear: true }));
await sleep(500);
await page.evaluate(() => document.querySelector('[data-me="sync"]')?.click());
await sleep(500);
const backupInput = await page.$('#backupFile');
await backupInput.uploadFile(backupPath);
await page.waitForFunction(() => window.__jingpai.shelf.books.length >= 4, { timeout: 60000 });
const restored = await page.evaluate(() => {
  const shelf = window.__jingpai.shelf;
  const book = shelf.books.reduce((a, b) => {
    const size = shelf.fileMetas.filter(f => f.bookId === b.id).reduce((s, f) => s + f.size, 0);
    return size > a.size ? { book: b, size } : a;
  }, { book: null, size: 0 }).book;
  return { books: shelf.books.length, percent: book?.progress?.percent,
    refs: shelf.fileMetas.filter(f => f.source === 'ref').length };
});
ok(restored.books >= 4 && restored.percent === 42 && restored.refs >= 4,
  '备份导入重建引用书+进度', JSON.stringify(restored));

const realErrors = errors.filter(e => !e.includes('404'));
ok(realErrors.length === 0, '无 JS 错误（丢失书的 404 除外）', realErrors.slice(0, 3).join(' | '));
console.log(`\n引用模式实测 ${pass}/${pass + fail} 通过`);
await browser.close(); server.kill();
process.exit(fail ? 1 : 0);
