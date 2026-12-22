#!/usr/bin/env node
// 两本精排样本本地实测（只在本机直供，不上传、不进仓库）。
// 用法：BOOK1=/path/a.epub BOOK2=/path/b.epub FONT=/path/font.ttf node tests/samples-e2e.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';

const FONT = process.env.FONT;
const BOOKS = [
  { slug: 'yinmai', path: process.env.BOOK1 },
  { slug: 'dawei', path: process.env.BOOK2 },
].filter(b => b.path);
if (!FONT || !BOOKS.length) { console.error('需要 BOOK1/BOOK2 和 FONT 环境变量'); process.exit(2); }
mkdirSync(new URL('./screenshots', import.meta.url), { recursive: true });
const shot = n => new URL(`./screenshots/${n}.png`, import.meta.url).pathname;
let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗'} ${n} ${x}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const exe = process.env.CHROME || `${homedir()}/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;

let port = 8795;
for (const book of BOOKS) {
  const PORT = port++;
  const server = spawn('node', ['server.mjs'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT), SAMPLE: book.path, FONT }, stdio: 'ignore',
  });
  await sleep(700);
  const browser = await puppeteer.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const state = () => page.evaluate(() => {
    const l = window.__jingpai.loc;
    const f = document.querySelector('#rBody iframe.epub-frame');
    const d = f?.contentDocument;
    const p = d?.querySelector('p');
    return {
      section: l.section, page: l.page, pageCount: l.pageCount, fullbleed: l.fullbleed, fixed: l.fixed,
      chapter: l.chapterTitle, title: window.__jingpai.reader.book.title,
      header: document.querySelector('#rHeader').textContent,
      headerDisplay: getComputedStyle(document.querySelector('#rHeader')).display,
      pageText: document.querySelector('#rPage').textContent,
      pFont: p ? getComputedStyle(p).fontFamily : '',
      fontsLoaded: d ? [...d.fonts].filter(x => x.status === 'loaded').map(x => x.family) : [],
      imgs: d ? d.images.length : 0,
      text: (d?.body?.innerText || '').slice(0, 80).replace(/\s+/g, ' '),
    };
  });
  try {
    const t0 = Date.now();
    await page.goto(`http://127.0.0.1:${PORT}/?open=private`, { waitUntil: 'domcontentloaded' });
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
    let s = await state();
    console.log(`\n== ${book.slug} 打开 ${Date.now() - t0}ms`, JSON.stringify(s));
    ok(!!s.title, `${book.slug} 打开并解析书名`, s.title);
    await page.screenshot({ path: shot(`10-${book.slug}-cover`) });

    const tocInfo = await page.evaluate(() => {
      const toc = window.__jingpai.reader.toc;
      return {
        count: toc.length,
        head: toc.slice(0, 15).map(t => t.label),
        intro: toc.findIndex(t => /制作|序言|前言|楔子/.test(t.label)),
        brief: toc.findIndex(t => /内容简介|^简介$/.test(t.label)),
        ch1: toc.findIndex(t => /第\s*1\s*章/.test(t.label)),
      };
    });
    console.log(book.slug, '目录', JSON.stringify(tocInfo));
    if (tocInfo.intro >= 0 && tocInfo.intro !== tocInfo.ch1) {
      await page.evaluate(i => window.__jingpai.reader.gotoToc(i), tocInfo.intro);
      await sleep(2200);
      s = await state();
      console.log(book.slug, '简介/制作页', JSON.stringify(s));
      await page.screenshot({ path: shot(`10-${book.slug}-intro`) });
    }
    // 第1章
    const chIdx = tocInfo.ch1 >= 0 ? tocInfo.ch1 : Math.min(6, tocInfo.count - 1);
    const t1 = Date.now();
    await page.evaluate(i => window.__jingpai.reader.gotoToc(i), chIdx);
    await sleep(2200);
    s = await state();
    console.log(book.slug, `第1章打开 ${Date.now() - t1}ms`, JSON.stringify(s));
    ok(s.page === 0, `${book.slug} 第1章第1页`, `${s.chapter} ${s.pageText}`);
    ok(s.pFont.includes('CLCustomFont'), `${book.slug} 正文天真体真加载`, s.pFont.slice(0, 40));
    ok(s.fontsLoaded.length > 0, `${book.slug} 内嵌/自备字体有真加载`, s.fontsLoaded.join(','));
    await page.screenshot({ path: shot(`10-${book.slug}-ch1-p1`) });
    const ch1Section = s.section;
    // 仿真卷页在这本上：拖到一半截图，松手到第2页
    await page.waitForFunction(() => window.__jingpai.reader.animationState.readyNext, { timeout: 30000 });
    await page.mouse.move(360, 420);
    await page.mouse.down();
    await page.mouse.move(165, 420, { steps: 12 });
    await sleep(350);
    const a = await page.evaluate(() => window.__jingpai.reader.animationState);
    ok(a.overlay && a.phase === 'drag', `${book.slug} 仿真卷页拖动中`, JSON.stringify(a));
    await page.screenshot({ path: shot(`10-${book.slug}-curl-half`) });
    await page.mouse.up();
    await page.waitForFunction(sec => {
      const l = window.__jingpai.loc;
      return l.section === sec && l.page === 1 && window.__jingpai.reader.animationState.phase === 'idle';
    }, { timeout: 30000 }, ch1Section);
    s = await state();
    ok(s.page === 1 && s.headerDisplay !== 'none', `${book.slug} 卷页到第2页且页眉显示`, `${s.header} ${s.pageText}`);
    await page.screenshot({ path: shot(`10-${book.slug}-ch1-p2`) });
    if (tocInfo.brief >= 0) {
      await page.evaluate(i => window.__jingpai.reader.gotoToc(i), tocInfo.brief);
      await sleep(2200);
      s = await state();
      console.log(book.slug, '简介页', JSON.stringify(s));
      await page.screenshot({ path: shot(`10-${book.slug}-brief`) });
    }
    // 找一页词条/卡牌/图文精排页：扫前 40 节（跳过封面），找图片多或含词条关键词的
    const fancy = await page.evaluate(async () => {
      const r = window.__jingpai.reader;
      let best = null;
      for (let i = 1; i < Math.min(40, r.book.sections.length); i++) {
        try {
          const doc = await r.book.sectionDoc(i);
          const text = doc.body?.textContent || '';
          const imgs = doc.querySelectorAll('img,svg').length;
          const kw = /词条|卡牌|技能|属性|人物卡|设定/.test(text) ? 5 : 0;
          const score = imgs + kw;
          if (!best || score > best.score) best = { i, score, imgs, kw: !!kw, text: text.slice(0, 60).replace(/\s+/g, ' ') };
        } catch {}
      }
      return best;
    });
    console.log(book.slug, '精排页候选', JSON.stringify(fancy));
    if (fancy && fancy.score > 0) {
      await page.evaluate(i => window.__jingpai.reader.gotoSection(i, 0), fancy.i);
      await sleep(2200);
      s = await state();
      console.log(book.slug, '精排页', JSON.stringify(s));
      await page.screenshot({ path: shot(`10-${book.slug}-fancy`) });
      ok(true, `${book.slug} 精排页截图`, `section ${fancy.i} imgs ${s.imgs}`);
    }
    ok(errors.length === 0, `${book.slug} 无 JS 错误`, errors.join(' | ').slice(0, 300));
  } catch (e) {
    fail++;
    console.log(`✗ ${book.slug} 异常`, e.message);
  } finally {
    await browser.close();
    server.kill();
  }
}
console.log(`\n结果 ${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
