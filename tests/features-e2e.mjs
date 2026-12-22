#!/usr/bin/env node
// 阅读功能批实测：搜索/书签/划线笔记/选字菜单/朗读/自动翻页/音量键/亮度/夜间/常亮/排版细调/统计。
// 用法：SAMPLE=诸神.epub BOOK1=阴脉.epub BOOK2=大魏.epub FONT=天真体.ttf node tests/features-e2e.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';

const SAMPLE = process.env.SAMPLE, FONT = process.env.FONT;
if (!SAMPLE || !FONT) { console.error('需要 SAMPLE 和 FONT'); process.exit(2); }
mkdirSync(new URL('./screenshots', import.meta.url), { recursive: true });
const shot = n => new URL(`./screenshots/${n}.png`, import.meta.url).pathname;
let pass = 0, fail = 0;
const ok = (c, n, x = '') => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗'} ${n} ${x}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const exe = process.env.CHROME || `${homedir()}/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;

async function openBookPage(port, bookPath) {
  const server = spawn('node', ['server.mjs'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), SAMPLE: bookPath, FONT }, stdio: 'ignore',
  });
  await sleep(700);
  const browser = await puppeteer.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://127.0.0.1:${port}/?open=private`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.removeItem('jingpaiProgress');
    Object.keys(localStorage).filter(k => k.startsWith('jingpaiData:')).forEach(k => localStorage.removeItem(k));
    localStorage.setItem('jingpaiSettings', JSON.stringify({
      mode: 'paginated', pageAnim: 'simulation', original: true, font: 'custom', bg: '#ececea', margin: 22,
      fs: 21.4, lhPx: 33, ls: 0.02, pm: 5,
      fontUrl: '/private/font.ttf', defaultFontUrl: 'vendor/noto-sans-sc-350-subset.woff2',
    }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__jingpai?.reader && window.__jingpai?.loc, { timeout: 60000 });
  await sleep(1600);
  return { server, browser, page, errors };
}
const locOf = page => page.evaluate(() => ({ ...window.__jingpai.loc }));
async function gotoCh1(page) {
  const idx = await page.evaluate(() => window.__jingpai.reader.toc.findIndex(t => /第\s*1\s*章/.test(t.label)));
  await page.evaluate(i => window.__jingpai.reader.gotoToc(i), idx);
  await sleep(2100);
  return locOf(page);
}
async function selectText(page, needle) {
  return page.evaluate(n => {
    const doc = document.querySelector('#rBody iframe.epub-frame').contentDocument;
    const walker = doc.createTreeWalker(doc.body, 4);
    let node;
    while ((node = walker.nextNode())) {
      const at = node.textContent.indexOf(n);
      if (at >= 0) {
        const range = doc.createRange();
        range.setStart(node, at); range.setEnd(node, at + n.length);
        const sel = doc.getSelection();
        sel.removeAllRanges(); sel.addRange(range);
        return true;
      }
    }
    return false;
  }, needle);
}

/* ================= 主样本全功能 ================= */
{
  const { server, browser, page, errors } = await openBookPage(8797, SAMPLE);
  try {
    let l = await gotoCh1(page);
    const ch1 = l.section;
    await page.evaluate(() => window.__jingpai.reader.next());
    await sleep(800);

    /* 统计行 + 菜单 */
    await page.evaluate(() => window.__jingpai.toggleMenu(true));
    await sleep(600);
    const stats = await page.$eval('.r-stats4', el => el.textContent);
    ok(/阅读时长/.test(stats) && /阅读进度/.test(stats) && /阅读速度/.test(stats) && /笔记/.test(stats), '底栏四栏统计', stats);
    await page.screenshot({ path: shot('11-menu-stats') });

    /* 全文搜索 */
    await page.click('#rSearch');
    await sleep(500);
    await page.type('#searchInput', '医生');
    const t0 = Date.now();
    await page.click('#searchGo');
    await page.waitForFunction(() => /^找到 \d+ 处/.test(document.querySelector('#searchStatus')?.textContent || ''), { timeout: 180000 });
    const searchStatus = await page.$eval('#searchStatus', el => el.textContent);
    const hitCount = await page.$$eval('.search-item', els => els.length);
    ok(hitCount > 0, '全文搜索出结果', `${searchStatus} 用时${Date.now() - t0}ms`);
    await page.screenshot({ path: shot('11-search') });
    // 点第1章的结果跳转高亮
    const clicked = await page.evaluate(() => {
      const items = [...document.querySelectorAll('.search-item')];
      const target = items.find(el => /第\s*1\s*章/.test(el.querySelector('.si-ch').textContent)) || items[0];
      target.click();
      return target.querySelector('.si-ch').textContent;
    });
    await sleep(1600);
    const searchMark = await page.evaluate(() =>
      document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelectorAll('mark.cl-search').length);
    l = await locOf(page);
    ok(searchMark > 0 && l.section === ch1, '搜索结果跳转并高亮', `${clicked} section=${l.section}`);

    /* 书签：添加/列表/跳转 */
    await page.evaluate(() => window.__jingpai.toggleMenu(true));
    await sleep(400);
    await page.click('#rToc');
    await sleep(500);
    await page.evaluate(() => document.querySelector('[data-dtab="notes"]').click());
    await sleep(400);
    await page.click('#bmAdd');
    await sleep(500);
    const bmCount = await page.$$eval('[data-bm]', els => els.length);
    ok(bmCount === 1, '书签添加并列表显示', `${bmCount} 条`);
    await page.screenshot({ path: shot('11-bookmarks') });
    await page.evaluate(() => document.querySelector('#toc').remove());
    const idx10 = await page.evaluate(() => window.__jingpai.reader.toc.findIndex(t => /第\s*10\s*章/.test(t.label)));
    await page.evaluate(i => window.__jingpai.reader.gotoToc(i), idx10);
    await sleep(2000);
    await page.evaluate(() => window.__jingpai.showToc('bookmark'));
    await sleep(500);
    await page.evaluate(() => document.querySelector('[data-bm]').click());
    await sleep(1800);
    l = await locOf(page);
    ok(l.section === ch1, '书签跳转回原位置', `section=${l.section}`);

    /* 选字菜单 + 划线 */
    await page.evaluate(() => window.__jingpai.reader.next());
    await sleep(700);
    ok(await selectText(page, '反复念叨'), '程序选字成功');
    await page.waitForSelector('.sel-menu', { timeout: 5000 });
    await sleep(400);
    await page.screenshot({ path: shot('11-selection') });
    // 复制/词典/翻译（桩捕获）
    await page.evaluate(() => {
      window.__copied = ''; window.__opened = '';
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { window.__copied = t; } } });
      window.open = url => { window.__opened = url; return {}; };
    });
    await page.evaluate(() => document.querySelector('.sel-menu [data-act="copy"]').click());
    await sleep(400);
    ok(await page.evaluate(() => window.__copied) === '反复念叨', '选字复制真生效');
    await selectText(page, '反复念叨');
    await page.waitForSelector('.sel-menu', { timeout: 5000 });
    await page.evaluate(() => document.querySelector('.sel-menu [data-act="dict"]').click());
    await sleep(300);
    const dictUrl = await page.evaluate(() => window.__opened);
    ok(dictUrl.includes('zdic.net'), '词典跳转汉典', dictUrl);
    await selectText(page, '反复念叨');
    await page.waitForSelector('.sel-menu', { timeout: 5000 });
    await page.evaluate(() => document.querySelector('.sel-menu [data-act="translate"]').click());
    await sleep(300);
    const trUrl = await page.evaluate(() => window.__opened);
    ok(trUrl.includes('fanyi.baidu.com'), '翻译跳转百度翻译', trUrl.slice(0, 60));
    // 划线
    await selectText(page, '反复念叨');
    await page.waitForSelector('.sel-menu', { timeout: 5000 });
    await page.evaluate(() => document.querySelector('.sel-menu [data-color="yellow"]').click());
    await sleep(800);
    const hlState = await page.evaluate(() => ({
      saved: window.__jingpai.bookData.highlights.length,
      marks: document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelectorAll('mark.cl-hl').length,
    }));
    ok(hlState.saved === 1 && hlState.marks >= 1, '划线保存并显示', JSON.stringify(hlState));
    await page.screenshot({ path: shot('11-highlight') });
    // 点划线加笔记
    await page.evaluate(() => {
      document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelector('mark.cl-hl').click();
    });
    await page.waitForSelector('.sel-menu', { timeout: 5000 });
    await page.evaluate(() => document.querySelector('.sel-menu [data-act="note"]').click());
    await page.waitForSelector('#noteText', { timeout: 5000 });
    await page.type('#noteText', '测试笔记：情绪稳定下来');
    await page.screenshot({ path: shot('11-note-edit') });
    await page.click('#noteSave');
    await sleep(500);
    const note = await page.evaluate(() => window.__jingpai.bookData.highlights[0]?.note);
    ok(note === '测试笔记：情绪稳定下来', '笔记保存', note);
    // 笔记列表
    await page.evaluate(() => window.__jingpai.showToc('note'));
    await sleep(600);
    const noteItems = await page.$$eval('[data-hl]', els => els.length);
    ok(noteItems === 1, '笔记列表显示', `${noteItems} 条`);
    await page.screenshot({ path: shot('11-notes') });
    await page.evaluate(() => document.querySelector('#toc').remove());

    /* 刷新持久化：划线/书签/统计恢复 */
    await sleep(1200); // 等统计落盘
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__jingpai?.reader && window.__jingpai?.loc, { timeout: 60000 });
    await sleep(2000);
    const persisted = await page.evaluate(() => ({
      hl: window.__jingpai.bookData.highlights.length,
      bm: window.__jingpai.bookData.bookmarks.length,
      note: window.__jingpai.bookData.highlights[0]?.note,
      totalSec: window.__jingpai.bookData.stats.totalSec,
    }));
    ok(persisted.hl === 1 && persisted.bm === 1 && persisted.note && persisted.totalSec > 0,
      '刷新后划线/书签/笔记/统计恢复', JSON.stringify(persisted));
    l = await locOf(page);
    if (l.section !== ch1 || l.page !== 1) {
      await gotoCh1(page);
      await page.evaluate(() => window.__jingpai.reader.next());
      await sleep(800);
    }
    const marksAfter = await page.evaluate(() =>
      document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelectorAll('mark.cl-hl').length);
    ok(marksAfter >= 1, '刷新后划线重新画出', `${marksAfter} 处`);

    /* 卷页克隆带划线 */
    await page.waitForFunction(() => window.__jingpai.reader.animationState.readyNext, { timeout: 30000 });
    await page.mouse.move(360, 420);
    await page.mouse.down();
    await page.mouse.move(165, 420, { steps: 12 });
    await sleep(400);
    const cloneMarks = await page.evaluate(() => [...document.querySelectorAll('.curl-layer iframe')]
      .filter(f => f.closest('.curl-layer').style.visibility === 'visible')
      .reduce((a, f) => a + (f.contentDocument?.querySelectorAll('mark.cl-hl').length || 0), 0));
    ok(cloneMarks >= 1, '卷页克隆层带划线', `${cloneMarks} 处`);
    await page.screenshot({ path: shot('11-curl-highlight') });
    await page.mouse.move(360, 420, { steps: 10 });
    await sleep(300);
    await page.mouse.up();
    await sleep(900);

    /* 朗读（桩语音引擎验状态机；真机声音未测） */
    await page.evaluate(() => {
      class FakeUtterance { constructor(text) { this.text = text; } }
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, value: FakeUtterance });
      const fake = {
        speaking: false, pending: false, paused: false, _timer: 0, lastText: '',
        cancel() { clearTimeout(this._timer); this.speaking = false; },
        pause() { this.paused = true; },
        resume() { this.paused = false; },
        speak(u) {
          this.lastText = u.text; this.speaking = true;
          clearTimeout(this._timer);
          this._timer = setTimeout(() => { this.speaking = false; u.onend && u.onend(); }, 160);
        },
      };
      Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: fake });
    });
    await page.evaluate(() => window.__jingpai.toggleMenu(true));
    await sleep(400);
    await page.click('#rTts');
    await sleep(500);
    await page.click('#ttsPlay');
    await page.waitForFunction(() => window.__jingpai.tts.state === 'playing' && window.__jingpai.tts.idx >= 1, { timeout: 10000 });
    const ttsInfo = await page.evaluate(() => ({
      state: window.__jingpai.tts.state, idx: window.__jingpai.tts.idx,
      total: window.__jingpai.tts.sentences.length,
      sentence: document.querySelector('#ttsSentence').textContent,
      hl: !!document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelector('.cl-tts-para')
        || document.querySelector('#rBody iframe.epub-frame').contentDocument.defaultView.CSS?.highlights?.has?.('cl-tts'),
    }));
    ok(ttsInfo.total > 5 && ttsInfo.idx >= 1, '朗读逐句推进', JSON.stringify(ttsInfo).slice(0, 160));
    ok(!!ttsInfo.hl, '朗读当前句高亮');
    await page.screenshot({ path: shot('11-tts') });
    await page.click('#ttsPlay'); // 暂停
    await sleep(400);
    ok(await page.evaluate(() => window.__jingpai.tts.state) === 'paused', '朗读暂停');
    // 语速调节（语速入口打开滑杆）
    await page.click('#ttsRateBtn');
    await sleep(300);
    await page.evaluate(() => {
      const el = document.querySelector('#ttsRate');
      el.value = '1.5'; el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await sleep(300);
    ok(await page.evaluate(() => window.__jingpai.settings.ttsRate) === 1.5, '朗读语速调节保存');
    await page.click('#ttsStop');
    await sleep(400);
    ok(await page.evaluate(() => window.__jingpai.tts.state) === 'idle', '朗读停止');
    await page.evaluate(() => { document.querySelector('.tts-panel')?.remove(); document.querySelector('.tts-mini')?.remove(); });

    /* 设置：亮度/夜间/常亮/自动/音量键 */
    await page.evaluate(() => window.__jingpai.showSettings('main'));
    await sleep(600);
    await page.evaluate(() => { document.querySelector('.set-panel').scrollTop = 9999; });
    await sleep(300);
    await page.screenshot({ path: shot('11-settings-more') });
    await page.evaluate(() => {
      const el = document.querySelector('#sBright');
      el.value = '0.6'; el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await sleep(300);
    const filter = await page.evaluate(() => document.querySelector('#reader').style.filter);
    ok(filter.includes('brightness(0.6)'), '亮度调节真生效', filter);
    await page.evaluate(() => {
      const el = document.querySelector('#sBright');
      el.value = '1'; el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.evaluate(() => document.querySelector('#goMore').click());
    await sleep(400);
    // 常亮：成功或明确失败提示都算真处理
    await page.evaluate(() => document.querySelector('#sAwake').click());
    await sleep(700);
    const awake = await page.evaluate(() => ({
      on: window.__jingpai.settings.keepAwake,
      toast: document.querySelector('.toast')?.textContent || '',
    }));
    ok(awake.on || /常亮开启失败/.test(awake.toast), '屏幕常亮真申请（或明确报错）', JSON.stringify(awake));
    if (awake.on) {
      await page.evaluate(() => document.querySelector('#sAwake').click());
      await sleep(400);
    }
    // 夜间模式
    await page.evaluate(() => document.querySelector('#sNight').click());
    await sleep(1800);
    const nightBg = await page.evaluate(() => window.__jingpai.settings.bg);
    ok(nightBg === '#2b2b2b', '夜间模式切换深色背景', nightBg);
    await page.evaluate(() => { document.querySelector('.set-wrap')?.remove(); window.__jingpai.toggleMenu(false); });
    await sleep(500);
    await page.screenshot({ path: shot('11-night') });
    await page.evaluate(() => window.__jingpai.showSettings('more'));
    await sleep(500);
    await page.evaluate(() => document.querySelector('#sNight').click());
    await sleep(1800);
    const dayBg = await page.evaluate(() => window.__jingpai.settings.bg);
    ok(dayBg === '#ececea', '夜间关恢复原背景', dayBg);
    // 音量键开关 + 模拟按键
    await page.evaluate(() => { document.querySelector('.set-wrap')?.remove(); window.__jingpai.toggleMenu(false); });
    await sleep(400);
    l = await locOf(page);
    const pageBefore = l.page;
    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'VolumeDown', bubbles: true })));
    await page.waitForFunction(p => window.__jingpai.loc.page === p + 1, { timeout: 15000 }, pageBefore);
    ok(true, '音量键下翻页（模拟按键）', `${pageBefore} -> ${pageBefore + 1}`);
    await page.evaluate(() => window.__jingpai.showSettings('more'));
    await sleep(500);
    await page.evaluate(() => document.querySelector('#sVolume').click());
    await sleep(300);
    await page.evaluate(() => document.querySelector('.set-wrap')?.remove());
    const pageBefore2 = (await locOf(page)).page;
    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'VolumeDown', bubbles: true })));
    await sleep(900);
    ok((await locOf(page)).page === pageBefore2, '音量键开关关后不翻页');
    await page.evaluate(() => { window.__jingpai.settings.volumeKeys = true; });

    /* 自动翻页：菜单开暂停、关菜单推进 */
    await page.evaluate(() => window.__jingpai.showSettings('more'));
    await sleep(500);
    await page.evaluate(() => document.querySelector('#sAuto').click());
    await sleep(300);
    ok(await page.evaluate(() => window.__jingpai.settings.autoPage), '自动翻页开关保存');
    await page.evaluate(() => {
      window.__jingpai.settings.autoSec = 2;
      document.querySelector('.set-wrap')?.remove();
      window.__jingpai.toggleMenu(true);
      window.__jingpai.scheduleAuto();
    });
    const autoPageBefore = (await locOf(page)).page;
    await sleep(3200);
    ok((await locOf(page)).page === autoPageBefore, '菜单唤出时自动翻页暂停');
    await page.evaluate(() => window.__jingpai.toggleMenu(false));
    await page.waitForFunction(p => window.__jingpai.loc.page !== p, { timeout: 12000 }, autoPageBefore);
    ok(true, '关菜单后自动翻页推进');
    await page.evaluate(() => {
      window.__jingpai.settings.autoPage = false;
      window.__jingpai.settings.autoSec = 15;
      window.__jingpai.scheduleAuto();
    });

    /* 排版细调：两端对齐/首行缩进 */
    await gotoCh1(page);
    await page.evaluate(() => window.__jingpai.showSettings('layout'));
    await sleep(600);
    await page.evaluate(() => { document.querySelector('.set-panel').scrollTop = 9999; });
    await sleep(300);
    await page.screenshot({ path: shot('11-settings-layout2') });
    await page.evaluate(() => document.querySelector('#sJustify').click());
    await sleep(1800);
    const align = await page.evaluate(() => {
      const p = document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelector('p');
      return getComputedStyle(p).textAlign;
    });
    ok(align === 'justify', '两端对齐真生效', align);
    await page.evaluate(() => document.querySelector('[data-indent="0"]').click());
    await sleep(1800);
    const indent0 = await page.evaluate(() => {
      const p = document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelector('p');
      return getComputedStyle(p).textIndent;
    });
    ok(indent0 === '0px', '首行缩进无真生效', indent0);
    await page.evaluate(() => document.querySelector('[data-indent="2"]').click());
    await sleep(1800);
    const indent2 = await page.evaluate(() => {
      const p = document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelector('p');
      return parseFloat(getComputedStyle(p).textIndent);
    });
    ok(indent2 > 30, '首行缩进2字真生效', `${indent2}px`);
    await page.evaluate(() => {
      document.querySelector('[data-indent="book"]').click();
      document.querySelector('#sJustify').click();
    });
    await sleep(1800);
    await page.evaluate(() => document.querySelector('.set-wrap')?.remove());

    ok(errors.length === 0, '主样本无 JS 错误', errors.join(' | ').slice(0, 300));
  } catch (e) {
    fail++; console.log('✗ 主样本异常', e.message);
  } finally {
    await browser.close(); server.kill();
  }
}

/* ================= 另两本抽测：搜索/书签/划线 ================= */
const others = [
  { slug: 'yinmai', path: process.env.BOOK1, kw: '阴脉' },
  { slug: 'dawei', path: process.env.BOOK2, kw: '大魏' },
].filter(b => b.path);
let port = 8801;
for (const book of others) {
  const { server, browser, page, errors } = await openBookPage(port++, book.path);
  try {
    const l = await gotoCh1(page);
    // 搜索抽测（只等首批结果，不等全书搜完）
    const searchRes = await page.evaluate(async kw => {
      return await new Promise(resolve => {
        let settled = false;
        window.__jingpai.reader.searchBook(kw, ({ results, finished }) => {
          if ((results.length > 0 || finished) && !settled) {
            settled = true;
            window.__jingpai.reader.cancelSearch();
            resolve({ count: results.length, first: results[0]?.chapterTitle || '' });
          }
        });
        setTimeout(() => { if (!settled) { settled = true; resolve({ count: -1 }); } }, 60000);
      });
    }, book.kw);
    ok(searchRes.count > 0, `${book.slug} 全文搜索抽测`, JSON.stringify(searchRes));
    // 书签 + 划线抽测
    await page.evaluate(() => window.__jingpai.addBookmark());
    const bm = await page.evaluate(() => window.__jingpai.bookData.bookmarks.length);
    ok(bm === 1, `${book.slug} 书签抽测`);
    const needle = await page.evaluate(() => {
      const doc = document.querySelector('#rBody iframe.epub-frame').contentDocument;
      const p = [...doc.querySelectorAll('p')].find(el => (el.innerText || '').trim().length > 12);
      return p ? p.innerText.replace(/\s+/g, '').slice(0, 6) : '';
    });
    ok(!!needle && await selectText(page, needle), `${book.slug} 选字抽测`, needle);
    await page.waitForSelector('.sel-menu', { timeout: 5000 });
    await page.evaluate(() => document.querySelector('.sel-menu [data-color="green"]').click());
    await sleep(800);
    const marks = await page.evaluate(() =>
      document.querySelector('#rBody iframe.epub-frame').contentDocument.querySelectorAll('mark.cl-hl').length);
    ok(marks >= 1, `${book.slug} 划线抽测`, `${marks} 处`);
    await page.screenshot({ path: shot(`11-${book.slug}-features`) });
    ok(errors.length === 0, `${book.slug} 无 JS 错误`, errors.join(' | ').slice(0, 200));
  } catch (e) {
    fail++; console.log(`✗ ${book.slug} 异常`, e.message);
  } finally {
    await browser.close(); server.kill();
  }
}

console.log(`\n结果 ${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
