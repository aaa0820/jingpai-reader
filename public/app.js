// 专用精排阅读器原型（阅读页）：沉浸全屏、封面铺满、天真体正文、点中央唤出菜单、
// 设置浮卡三页签（主题/排版/字体）。引擎见 epub-reader.js（复用云端书库已实测引擎）。
// 原型阶段书和自备字体由本地 server.mjs 从用户私有文件直供（/private/*），不进项目目录；
// 以后接云端书库时换成书库接口地址即可。也可以在打开屏手动选本地 EPUB。
import { createEpubReader } from './epub-reader.js';
import { createShelf } from './shelf.js';
import { isNative, nativeKeepAwake, nativeImmersive, onVolumeKey, nativeSetVolumeKeys, nativeTtsSpeak, nativeTtsStop } from './native.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 字体预设：天真体参数照 Reeden 参考图第1章第2页实测对齐（21.4px/行高33/字距0.02em/段距5）
// 思源细黑预设照 Reeden 参考收紧（19px/行高32/字距0.01em/段距6，真机反馈旧值太疏散）
const FONT_PRESETS = {
  custom: { fs: 21.4, lhPx: 33, ls: 0.02, pm: 5 },
  default: { fs: 19, lhPx: 32, ls: 0.01, pm: 6 },
  system: { fs: 19.5, lhPx: 32, ls: 0.01, pm: 6 },
};
const FONTS = [
  { id: 'custom', name: '天真体超大字库', sub: '自备字体' },
  { id: 'default', name: '思源细黑', sub: '内置' },
  { id: 'system', name: '系统字体', sub: '跟随手机' },
];
const THEMES = [
  { bg: '#ececea', name: '浅灰白' }, { bg: '#fdfaf2', name: '米白' },
  { bg: '#ffffff', name: '纯白' }, { bg: '#e8f0e4', name: '护眼绿' },
  { bg: '#f3e8d8', name: '暖纸' }, { bg: '#2b2b2b', name: '深色' },
];

const settings = {
  mode: 'paginated', pageAnim: 'simulation', original: true, font: 'custom', bg: '#ececea', margin: 22,
  justify: false, indent: null, brightness: 1, night: false, prevBg: null,
  autoPage: false, autoSec: 15, volumeKeys: true, keepAwake: false, ttsRate: 1,
  fontUrl: '/private/font.ttf', defaultFontUrl: 'vendor/noto-sans-sc-350-subset.woff2',
  ...FONT_PRESETS.custom,
  ...JSON.parse(localStorage.getItem('jingpaiSettings') || '{}'),
};
let reader = null;      // 引擎实例
let loc = null;         // 最近一次 relocate
let bookTitle = '';
let clockTimer = null;
let saveTimer = null;
/* 阅读功能批状态：书签/划线笔记/统计按书持久化 */
const emptyStats = () => ({ totalSec: 0, days: {}, pages: 0, chars: 0, dayPages: {}, dayChars: {} });
let bookData = { bookmarks: [], highlights: [], stats: emptyStats() };
let lastStatsLoc = null; // {key, fraction} 上次定位，算翻页数/已读字数增量
let dataKey = '';
let statsTimer = null, autoTimer = null, wakeSentinel = null;
let currentSelection = null;
let shelf = null;          // 书架实例
let currentBook = null;    // { id, title, format } 书架打开时有值；私有样本直开为 null
let textReader = null;     // TXT/PDF 阅读状态
const HL_COLORS = [
  { id: 'yellow', name: '黄', css: 'rgba(255,224,130,.9)' },
  { id: 'green', name: '绿', css: 'rgba(170,230,170,.9)' },
  { id: 'blue', name: '蓝', css: 'rgba(165,205,255,.9)' },
  { id: 'pink', name: '粉', css: 'rgba(255,190,210,.95)' },
];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const todayStr = () => new Date().toLocaleDateString('sv-SE');
function fmtDur(sec) {
  sec = Math.floor(sec || 0);
  if (sec < 60) return `${sec}秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分钟`;
  return `${Math.floor(sec / 3600)}小时${Math.floor(sec % 3600 / 60)}分`;
}
function loadBookData() {
  dataKey = currentBook?.id ? `jingpaiData:${currentBook.id}` : `jingpaiData:${bookTitle}|${reader?.book?.uniqueId || ''}`;
  try {
    const raw = JSON.parse(localStorage.getItem(dataKey) || 'null');
    if (raw) bookData = { bookmarks: [], highlights: [], stats: emptyStats(), ...raw };
  } catch {}
  bookData.stats = { ...emptyStats(), ...(bookData.stats || {}) };
  lastStatsLoc = null;
}
function saveBookData() {
  if (dataKey) localStorage.setItem(dataKey, JSON.stringify(bookData));
}
function updateStatsRow() {
  const el = $('#rStats');
  if (!el) return;
  const pct = loc ? Math.round(loc.fraction * 100) : 0;
  el.textContent = `已读 ${pct}% · 累计 ${fmtDur(bookData.stats.totalSec)} · 今日 ${fmtDur(bookData.stats.days[todayStr()] || 0)}`;
}
function startStats() {
  clearInterval(statsTimer);
  let tick = 0;
  statsTimer = setInterval(() => {
    if ((!reader && !textReader) || document.hidden) return;
    bookData.stats.totalSec++;
    const d = todayStr();
    bookData.stats.days[d] = (bookData.stats.days[d] || 0) + 1;
    if (++tick % 10 === 0) saveBookData();
    updateStatsRow();
  }, 1000);
}

/* 翻页/字数统计：定位变化时累计页数与已读字数。
   字数口径：TXT 用全文真实字数；EPUB 按章节 XHTML 总字节估算
   （正文约占六成、中文 UTF-8 约 2.7 字节/字 => 总字节×0.22）；
   PDF 按每页约 800 字估算。只计向前推进的增量，单次跳转增量封顶，
   避免拖进度条把整本书算成已读。 */
function trackReading(fraction, key, totalCharsEst) {
  if (!bookData?.stats || !isFinite(fraction)) return;
  if (!lastStatsLoc) { lastStatsLoc = { key, fraction }; return; }
  const st = bookData.stats;
  const d = todayStr();
  if (key !== lastStatsLoc.key) {
    st.pages = (st.pages || 0) + 1;
    st.dayPages[d] = (st.dayPages[d] || 0) + 1;
  }
  const delta = fraction - lastStatsLoc.fraction;
  if (delta > 0 && totalCharsEst > 0) {
    const chars = Math.round(Math.min(delta, 0.02) * totalCharsEst);
    if (chars > 0) {
      st.chars = (st.chars || 0) + chars;
      st.dayChars[d] = (st.dayChars[d] || 0) + chars;
    }
  }
  lastStatsLoc = { key, fraction };
}
function toast(msg) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'toast'; el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}
function persistSettings() { localStorage.setItem('jingpaiSettings', JSON.stringify(settings)); }
function isDark(bg) {
  const n = parseInt((bg || '#ececea').slice(1), 16);
  return (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) < 110;
}

function cleanupReader() {
  clearInterval(clockTimer);
  clearInterval(statsTimer); clearTimeout(autoTimer);
  stopTts(true);
  wakeSentinel?.release?.().catch(() => {}); wakeSentinel = null;
  saveBookData();
  document.querySelectorAll('.toc,.search-wrap,.sel-menu,.note-wrap,.tts-panel,.set-wrap').forEach(el => el.remove());
  reader?.destroy(); reader = null; loc = null;
  syncVolumeKeys();
  textReader = null;
}
// 沉浸只在阅读页：主页保留状态栏/导航栏，进阅读开、回书架关。
// 开沉浸后等视口 resize 稳定再排版，避免分页按旧高度算完又跳版；
// 阅读外壳先渲染盖住书架，系统栏消失时只见阅读背景，不闪书架。
async function enterReaderImmersive() {
  if (!isNative()) return;
  const before = innerHeight;
  const resized = new Promise(r => {
    const t = setTimeout(r, 400);
    addEventListener('resize', function h() {
      if (innerHeight !== before) { clearTimeout(t); removeEventListener('resize', h); r(); }
    });
  });
  await nativeImmersive(true);
  await resized;
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}
async function showShelf() {
  cleanupReader();
  currentBook = null;
  if (shelf) { await shelf.refresh(); shelf.show({ name: 'home' }); }
  // 书架先盖住阅读页再恢复系统栏，视口收缩只影响书架自身安全区内边距
  if (isNative()) nativeImmersive(false);
}
const showOpenScreen = showShelf;

async function openBook(buffer, fallbackTitle = '', opts = {}) {
  currentBook = opts.bookId ? { id: opts.bookId, title: fallbackTitle, format: opts.format || 'epub' } : null;
  bookTitle = fallbackTitle;
  $('#app').innerHTML = `
  <div class="reader${isDark(settings.bg) ? ' on-dark' : ''}" id="reader" style="--reader-bg:${settings.bg}">
    <div class="reader-bar">
      <button class="back" id="rBack">‹ 返回</button>
      <span class="rt" id="rTitle">${esc(bookTitle)}</span>
      <span class="rch" id="rChapter"></span>
    </div>
    <div class="reader-body" id="rBody"><div class="boot">正在打开…</div></div>
    <div class="reader-header hide" id="rHeader"></div>
    <div class="reader-status"><span id="rClock"></span><span id="rPage"></span></div>
    <div class="reader-foot">
      <div class="stats-row" id="rStats"></div>
      <div class="progress-row"><span id="rPct">0%</span>
        <input type="range" id="rSeek" min="0" max="1000" value="0">
        <span id="rSeekCh"></span></div>
      <div class="menu-actions">
        <button id="rToc"><span class="mi">☰</span>目录</button>
        <button id="rSearch"><span class="mi">⌕</span>搜索</button>
        <button id="rPrev"><span class="mi">‹</span>上一页</button>
        <button id="rNext"><span class="mi">›</span>下一页</button>
        <button id="rTts"><span class="mi">▶</span>朗读</button>
        <button id="rSet"><span class="mi">Aa</span>设置</button>
      </div>
    </div>
  </div>`;
  $('#reader').classList.add('hide-header');
  updateClock();
  clockTimer = setInterval(updateClock, 20000);
  $('#rBack').onclick = async () => { await saveProgress(); showShelf(); };
  $('#rToc').onclick = () => showToc('toc');
  $('#rSearch').onclick = showSearch;
  $('#rTts').onclick = toggleTtsPanel;
  $('#rSet').onclick = () => showSettings('theme');
  $('#rPrev').onclick = () => reader?.turnAnimated(-1);
  $('#rNext').onclick = () => reader?.turnAnimated(1);
  const seek = $('#rSeek');
  seek.oninput = () => { $('#rPct').textContent = Math.round(seek.value / 10) + '%'; };
  seek.onchange = () => reader?.gotoFraction(seek.value / 1000);

  await enterReaderImmersive();
  const progressKey = currentBook?.id ? `jingpaiProgress:${currentBook.id}:${currentBook.format}` : 'jingpaiProgress';
  const saved = JSON.parse(localStorage.getItem(progressKey) || 'null');
  try {
    reader = await createEpubReader({
      root: $('#reader'), body: $('#rBody'), buffer, settings,
      saved, // 原型单书：直接恢复；接云端书架后按 bookId 分开存
      onTapCenter: toggleMenu,
      onPullDown: () => addBookmark(), // 下拉添加书签（见山式）
      onRelocate: onRelocate,
      onSelect: onSelectText,
      onHighlightTap: onHighlightTap,
      // 卷页克隆页的页眉页脚要与真页一致（时间、菜单唤出时隐藏）
      getChromeState: () => ({
        clock: $('#rClock')?.textContent || '',
        menuOpen: $('#reader')?.classList.contains('menu-open') || false,
      }),
    });
    syncVolumeKeys();
    bookTitle = reader.book.title || bookTitle;
    $('#rTitle').textContent = bookTitle;
    loadBookData();
    reader.setAnnotations(bookData.highlights);
    applyBrightness();
    if (settings.keepAwake) applyKeepAwake(true);
    startStats(); updateStatsRow(); scheduleAuto();
  } catch (e) {
    $('#rBody').innerHTML = `<div class="boot">打开失败：${esc(e.message)}</div>`;
  }
}

function onRelocate(l) {
  loc = l;
  trackReading(l.fraction, `${l.section}:${l.page}`, (reader?.book?.totalSize || 0) * 0.22);
  const r = $('#reader'); if (!r) return;
  r.classList.toggle('hide-status', !!l.fullbleed);
  const showHeader = !l.fullbleed && !l.fixed && (settings.mode === 'scroll' || l.page > 0);
  $('#rHeader').textContent = l.chapterTitle || '';
  r.classList.toggle('hide-header', !showHeader || !l.chapterTitle);
  $('#rChapter').textContent = l.chapterTitle || '';
  $('#rSeekCh').textContent = l.chapterTitle || '';
  $('#rPage').textContent = settings.mode === 'paginated'
    ? `${l.page + 1} / ${l.pageCount}` : `${Math.round(l.fraction * 100)}%`;
  if (document.activeElement !== $('#rSeek')) {
    $('#rSeek').value = Math.round(l.fraction * 1000);
    $('#rPct').textContent = Math.round(l.fraction * 100) + '%';
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveProgress, 800);
  updateStatsRow();
  scheduleAuto(); // 手动翻页/跳转后自动翻页重新计时
}
async function saveProgress() {
  if (textReader) return saveTextProgress();
  if (!loc) return;
  const key = currentBook?.id ? `jingpaiProgress:${currentBook.id}:${currentBook.format}` : 'jingpaiProgress';
  localStorage.setItem(key, JSON.stringify({
    title: bookTitle, chapter: loc.section, cfi: loc.cfi,
    within: loc.within, page: loc.page, fraction: loc.fraction,
  }));
  if (currentBook?.id && shelf) {
    await shelf.updateProgress(currentBook.id, {
      format: currentBook.format, percent: loc.fraction * 100,
      chapterTitle: loc.chapterTitle || '', position: { chapter: loc.section, page: loc.page },
    });
  }
}
function updateClock() {
  const el = $('#rClock');
  if (el) el.textContent = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}
function toggleMenu(force) {
  $('#reader')?.classList.toggle('menu-open', force);
  updateStatsRow();
  scheduleAuto(); // 菜单唤出时自动翻页暂停（tick 里也会拦）
}

/* ---------- 自动翻页 / 音量键 / 亮度 / 常亮 ---------- */
function panelsOpen() {
  return !!document.querySelector('.toc,.search-wrap,.set-wrap,.note-wrap,.sel-menu');
}
function scheduleAuto() {
  clearTimeout(autoTimer);
  if (!settings.autoPage || !reader) return;
  autoTimer = setTimeout(async () => {
    if (!settings.autoPage || !reader) return;
    const menuOpen = $('#reader')?.classList.contains('menu-open');
    if (document.hidden || menuOpen || panelsOpen() || tts.state === 'playing') { scheduleAuto(); return; }
    const moved = await reader.turnAnimated(1);
    if (!moved) { toast('已到书末，自动翻页停止'); settings.autoPage = false; persistSettings(); return; }
    scheduleAuto();
  }, Math.max(3, settings.autoSec || 15) * 1000);
}
onVolumeKey(dir => document.dispatchEvent(new KeyboardEvent('keydown',
  { key: dir > 0 ? 'VolumeDown' : 'VolumeUp' })));
// 原生音量键只在阅读页+开关开时拦截，其余时候照常调音量
function syncVolumeKeys() { nativeSetVolumeKeys(settings.volumeKeys && !!reader); }
document.addEventListener('keydown', e => {
  if (!reader || !settings.volumeKeys) return;
  if (/INPUT|TEXTAREA/.test(document.activeElement?.tagName || '')) return;
  if (panelsOpen()) return;
  // 网页原型：真机音量键一般不进 WebView，打包安卓时接原生按键走同一逻辑；
  // 这里键盘/模拟事件验证开关与翻页方向
  if (['VolumeUp', 'AudioVolumeUp', 'ArrowLeft'].includes(e.key)) { e.preventDefault(); reader.turnAnimated(-1); }
  else if (['VolumeDown', 'AudioVolumeDown', 'ArrowRight'].includes(e.key)) { e.preventDefault(); reader.turnAnimated(1); }
});
function applyBrightness() {
  const r = $('#reader');
  if (r) r.style.filter = settings.brightness < 1 ? `brightness(${settings.brightness})` : '';
}
async function applyKeepAwake(on) {
  if (isNative()) {
    try { return await nativeKeepAwake(on); }
    catch (e) { toast('屏幕常亮开启失败：' + (e.message || e)); return false; }
  }
  if (!on) { wakeSentinel?.release?.().catch(() => {}); wakeSentinel = null; return true; }
  try {
    if (!navigator.wakeLock?.request) throw new Error('不支持 WakeLock');
    wakeSentinel = await navigator.wakeLock.request('screen');
    wakeSentinel.addEventListener?.('release', () => { wakeSentinel = null; });
    return true;
  } catch (e) {
    toast('屏幕常亮开启失败：' + (e.message || e));
    return false;
  }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && settings.keepAwake && reader && !wakeSentinel) applyKeepAwake(true);
  if (document.hidden) saveBookData();
});

/* ---------- 目录抽屉三页签：目录 / 书签 / 笔记（不新增重复入口） ---------- */
function showToc(tab = 'toc') {
  if (!reader) return;
  toggleMenu(false);
  document.querySelector('.toc')?.remove();
  const cur = loc?.tocIndex ?? -1;
  let bodyHtml = '';
  if (tab === 'toc') {
    bodyHtml = reader.toc.map((t, i) => `<a href="#" data-i="${i}" class="${i === cur ? 'on' : ''}"
      style="padding-left:${6 + (t.depth || 0) * 16}px">${esc(t.label)}</a>`).join('');
  } else if (tab === 'bookmark') {
    bodyHtml = `<button class="drawer-add" id="bmAdd">＋ 添加书签（当前位置）</button>` +
      (bookData.bookmarks.length ? [...bookData.bookmarks].reverse().map(b => `
        <div class="drawer-item" data-bm="${b.id}">
          <div class="di-main"><div class="di-title">${esc(b.chapterTitle || '书签')} · 第${(b.page ?? 0) + 1}页</div>
          <div class="di-sub">${esc(b.excerpt || '')}</div></div>
          <button class="di-del" data-bm-del="${b.id}" aria-label="删除书签">✕</button>
        </div>`).join('') : '<div class="drawer-empty">还没有书签</div>');
  } else {
    bodyHtml = bookData.highlights.length ? [...bookData.highlights].reverse().map(h => `
      <div class="drawer-item" data-hl="${h.id}">
        <span class="hl-dot" style="background:${HL_COLORS.find(c => c.id === h.color)?.css || HL_COLORS[0].css}"></span>
        <div class="di-main"><div class="di-title">${esc(h.text.slice(0, 60))}</div>
        ${h.note ? `<div class="di-note">${esc(h.note)}</div>` : ''}
        <div class="di-sub">${esc(h.chapterTitle || '')}</div></div>
        <button class="di-del" data-hl-del="${h.id}" aria-label="删除划线">✕</button>
      </div>`).join('') : '<div class="drawer-empty">长按选字即可划线、加笔记</div>';
  }
  document.body.insertAdjacentHTML('beforeend', `<div class="toc" id="toc"><div class="toc-panel">
    <div class="seg drawer-seg">
      <button data-dtab="toc" class="${tab === 'toc' ? 'on' : ''}">目录</button>
      <button data-dtab="bookmark" class="${tab === 'bookmark' ? 'on' : ''}">书签</button>
      <button data-dtab="note" class="${tab === 'note' ? 'on' : ''}">笔记</button>
    </div>
    <div class="drawer-body">${bodyHtml}</div>
    </div></div>`);
  const panel = $('.toc-panel');
  if (tab === 'toc') panel.querySelector('a.on')?.scrollIntoView({ block: 'center' });
  panel.querySelectorAll('[data-dtab]').forEach(b => b.onclick = e => { e.stopPropagation(); showToc(b.dataset.dtab); });
  const addBtn = $('#bmAdd');
  if (addBtn) addBtn.onclick = e => { e.stopPropagation(); addBookmark(); showToc('bookmark'); };
  $('#toc').onclick = async e => {
    if (e.target.closest('[data-dtab]') || e.target.closest('#bmAdd')) return;
    const bmDel = e.target.closest('[data-bm-del]');
    if (bmDel) {
      bookData.bookmarks = bookData.bookmarks.filter(b => b.id !== bmDel.dataset.bmDel);
      saveBookData(); showToc('bookmark'); toast('书签已删除'); return;
    }
    const hlDel = e.target.closest('[data-hl-del]');
    if (hlDel) {
      bookData.highlights = bookData.highlights.filter(h => h.id !== hlDel.dataset.hlDel);
      saveBookData(); reader.setAnnotations(bookData.highlights);
      showToc('note'); toast('划线已删除'); return;
    }
    const a = e.target.closest('a[data-i]');
    if (a) { e.preventDefault(); reader.gotoToc(Number(a.dataset.i)); $('#toc').remove(); return; }
    const bm = e.target.closest('[data-bm]');
    if (bm) {
      const b = bookData.bookmarks.find(x => x.id === bm.dataset.bm);
      $('#toc').remove();
      if (b) await reader.gotoSection(b.section, b.within || 0);
      return;
    }
    const hl = e.target.closest('[data-hl]');
    if (hl) {
      const h = bookData.highlights.find(x => x.id === hl.dataset.hl);
      $('#toc').remove();
      if (h && !(await reader.gotoAnchor(h))) toast('这条划线定位不到了');
      return;
    }
    if (e.target === $('#toc')) $('#toc').remove();
  };
}
function addBookmark() {
  if (!reader || !loc) return null;
  const bm = {
    id: uid(), section: loc.section, page: loc.page, within: loc.within,
    cfi: loc.cfi, chapterTitle: loc.chapterTitle, excerpt: reader.pageExcerpt(),
    created: Date.now(),
  };
  bookData.bookmarks.push(bm);
  saveBookData();
  toast('书签已添加');
  return bm;
}

/* ---------- 书内全文搜索 ---------- */
function showSearch() {
  if (!reader) return;
  toggleMenu(false);
  document.querySelector('.search-wrap')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'search-wrap';
  wrap.innerHTML = `<div class="search-sheet">
    <div class="search-bar">
      <input id="searchInput" placeholder="搜全书…" enterkeyhint="search">
      <button class="chip on" id="searchGo">搜索</button>
      <button class="icon-btn" id="searchClose">✕</button>
    </div>
    <div class="search-status" id="searchStatus">输入关键词搜全书，点结果跳转并高亮</div>
    <div class="search-results" id="searchResults"></div>
  </div>`;
  document.body.appendChild(wrap);
  const input = $('#searchInput'), status = $('#searchStatus'), resultsEl = $('#searchResults');
  let lastResults = [];
  const renderResults = (results, done, total, finished, truncated) => {
    lastResults = results;
    status.textContent = finished
      ? (results.length ? `找到 ${results.length} 处${truncated ? '（只显示前 300 处）' : ''}` : '没找到')
      : `搜索中… ${done}/${total} 节，已找到 ${results.length} 处`;
    resultsEl.innerHTML = results.map((r, i) => `
      <button class="search-item" data-hit="${i}">
        <span class="si-ch">${esc(r.chapterTitle)}</span>
        <span class="si-ctx">${esc(r.context)}</span>
      </button>`).join('');
    resultsEl.querySelectorAll('[data-hit]').forEach(b => b.onclick = async () => {
      const hit = lastResults[Number(b.dataset.hit)];
      reader.cancelSearch();
      wrap.remove();
      if (!(await reader.gotoHit(hit))) toast('定位失败');
    });
  };
  const run = () => {
    const kw = input.value.trim();
    if (!kw) return;
    status.textContent = '搜索中…';
    reader.searchBook(kw, ({ results, done, total, finished, truncated }) =>
      renderResults(results, done, total, finished, truncated));
  };
  $('#searchGo').onclick = run;
  input.onkeydown = e => { if (e.key === 'Enter') run(); };
  let debounce = null;
  input.oninput = () => { clearTimeout(debounce); if (input.value.trim().length >= 2) debounce = setTimeout(run, 650); };
  $('#searchClose').onclick = () => { reader.cancelSearch(); wrap.remove(); };
  wrap.onclick = e => { if (e.target === wrap) { reader.cancelSearch(); wrap.remove(); } };
  setTimeout(() => input.focus(), 60);
}

/* ---------- 长按选字菜单 / 划线笔记 ---------- */
function hideSelMenu() { document.querySelector('.sel-menu')?.remove(); }
function selMenuEl(rect, innerHtml) {
  hideSelMenu();
  const el = document.createElement('div');
  el.className = 'sel-menu';
  el.innerHTML = innerHtml;
  document.body.appendChild(el);
  const w = el.offsetWidth, h = el.offsetHeight;
  const x = Math.max(8, Math.min(window.innerWidth - w - 8, rect.x + rect.width / 2 - w / 2));
  let y = rect.y - h - 12;
  if (y < 52) y = rect.y + rect.height + 12;
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  return el;
}
const colorDotsHtml = cur => HL_COLORS.map(c =>
  `<button class="hl-color ${cur === c.id ? 'on' : ''}" data-color="${c.id}" style="background:${c.css}" aria-label="划线${c.name}"></button>`).join('');
function onSelectText(sel) {
  if (!sel) {
    if (!document.querySelector('.note-wrap')) { currentSelection = null; hideSelMenu(); }
    return;
  }
  currentSelection = sel;
  const el = selMenuEl(sel.rect, `
    <div class="sel-colors">${colorDotsHtml('')}<span class="sel-hint">划线</span></div>
    <div class="sel-actions">
      <button data-act="copy">复制</button>
      <button data-act="note">笔记</button>
      <button data-act="dict">词典</button>
      <button data-act="translate">翻译</button>
      <button data-act="read">朗读</button>
    </div>`);
  el.querySelectorAll('[data-color]').forEach(b => b.onclick = () => addHighlight(b.dataset.color));
  el.querySelectorAll('[data-act]').forEach(b => b.onclick = () => selAction(b.dataset.act));
}
function addHighlight(color, note = '') {
  if (!currentSelection) return null;
  const ann = {
    id: uid(), ...currentSelection.anchor, color, note,
    chapterTitle: loc?.chapterTitle || '', created: Date.now(),
  };
  bookData.highlights.push(ann);
  saveBookData();
  reader.setAnnotations(bookData.highlights);
  reader.clearSelection();
  currentSelection = null;
  hideSelMenu();
  toast('已划线');
  return ann;
}
function onHighlightTap(id, rect) {
  const ann = bookData.highlights.find(h => h.id === id);
  if (!ann) return;
  const el = selMenuEl(rect, `
    <div class="sel-colors">${colorDotsHtml(ann.color)}</div>
    ${ann.note ? `<div class="sel-note-text">${esc(ann.note)}</div>` : ''}
    <div class="sel-actions">
      <button data-act="note">${ann.note ? '改笔记' : '加笔记'}</button>
      <button data-act="copy">复制</button>
      <button data-act="del">删除</button>
    </div>`);
  el.querySelectorAll('[data-color]').forEach(b => b.onclick = () => {
    ann.color = b.dataset.color; saveBookData(); reader.setAnnotations(bookData.highlights); hideSelMenu();
  });
  el.querySelector('[data-act="note"]').onclick = () => { hideSelMenu(); showNoteDialog(ann); };
  el.querySelector('[data-act="copy"]').onclick = () => copyText(ann.text);
  el.querySelector('[data-act="del"]').onclick = () => {
    bookData.highlights = bookData.highlights.filter(h => h.id !== id);
    saveBookData(); reader.setAnnotations(bookData.highlights); hideSelMenu(); toast('划线已删除');
  };
}
function showNoteDialog(ann) {
  document.querySelector('.note-wrap')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'note-wrap';
  wrap.innerHTML = `<div class="note-card">
    <div class="note-quote">${esc(ann.text.slice(0, 80))}</div>
    <textarea id="noteText" placeholder="写点笔记…">${esc(ann.note || '')}</textarea>
    <div class="note-btns">
      <button class="chip" id="noteCancel">取消</button>
      <button class="chip on" id="noteSave">保存</button>
    </div></div>`;
  document.body.appendChild(wrap);
  $('#noteCancel').onclick = () => wrap.remove();
  wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
  $('#noteSave').onclick = () => {
    ann.note = $('#noteText').value.trim();
    saveBookData();
    wrap.remove();
    toast('笔记已保存');
  };
  setTimeout(() => $('#noteText').focus(), 60);
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta);
    ta.select();
    const okCopy = document.execCommand?.('copy');
    ta.remove();
    toast(okCopy ? '已复制' : '复制失败，请手动复制');
  }
  hideSelMenu();
}
function openExternal(url, name) {
  if (!navigator.onLine) { toast(`没联网，${name}打不开`); return; }
  const w = window.open(url, '_blank', 'noopener');
  if (!w) toast(`${name}被浏览器拦截了`);
  hideSelMenu();
}
function selAction(act) {
  const text = currentSelection?.text || '';
  if (!text) return;
  if (act === 'copy') copyText(text);
  else if (act === 'note') {
    const ann = addHighlight('yellow');
    if (ann) showNoteDialog(ann);
  } else if (act === 'dict') {
    // 中文查汉典、英文查有道，都是免费网页词典
    if (/[\u4e00-\u9fff]/.test(text)) openExternal(`https://www.zdic.net/hans/${encodeURIComponent(text.slice(0, 20))}`, '汉典');
    else openExternal(`https://dict.youdao.com/result?word=${encodeURIComponent(text.slice(0, 40))}&lang=en`, '有道词典');
  } else if (act === 'translate') {
    // 百度翻译网页版
    openExternal(`https://fanyi.baidu.com/#auto/zh/${encodeURIComponent(text.slice(0, 500))}`, '百度翻译');
  } else if (act === 'read') {
    hideSelMenu();
    speakText(text);
  }
}

/* ---------- 朗读（Web Speech 系统语音，不挑发音人，语速默认跟随系统=1） ---------- */
const tts = { state: 'idle', sentences: [], idx: 0, chapterSection: -1 };
function speakText(text) {
  if (isNative()) { nativeTtsSpeak(text, settings.ttsRate || 1, null,
    m => toast('朗读出错：' + m)); return; }
  if (!window.speechSynthesis) { toast('这台设备不支持朗读'); return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'zh-CN'; // 不指定 voice，用系统默认发音人
  u.rate = settings.ttsRate || 1;
  speechSynthesis.speak(u);
}
function toggleTtsPanel() {
  if (document.querySelector('.tts-panel')) { stopTts(); document.querySelector('.tts-panel').remove(); return; }
  toggleMenu(false);
  const panel = document.createElement('div');
  panel.className = 'tts-panel';
  panel.innerHTML = `
    <div class="tts-head"><span id="ttsTitle">朗读 · ${esc(loc?.chapterTitle || '')}</span>
      <button class="icon-btn" id="ttsClose">✕</button></div>
    <div class="tts-sentence" id="ttsSentence">点播放从本章开头读</div>
    <div class="tts-controls">
      <button id="ttsPrev" aria-label="上一句">⏮</button>
      <button id="ttsPlay" class="tts-play" aria-label="播放/暂停">▶</button>
      <button id="ttsStop" aria-label="停止">⏹</button>
      <button id="ttsNext" aria-label="下一句">⏭</button>
    </div>
    <div class="set-row"><span class="lab">语速</span>
      <input type="range" id="ttsRate" min="0.5" max="2" step="0.1" value="${settings.ttsRate || 1}">
      <span class="val" id="ttsRateVal">${(settings.ttsRate || 1).toFixed(1)}x</span></div>`;
  document.body.appendChild(panel);
  $('#ttsClose').onclick = () => { stopTts(); panel.remove(); };
  $('#ttsPlay').onclick = () => {
    if (tts.state === 'playing') pauseTts();
    else if (tts.state === 'paused') resumeTts();
    else startTts();
  };
  $('#ttsStop').onclick = () => stopTts();
  $('#ttsPrev').onclick = () => jumpSentence(-1);
  $('#ttsNext').onclick = () => jumpSentence(1);
  $('#ttsRate').oninput = e => {
    settings.ttsRate = Number(e.target.value);
    $('#ttsRateVal').textContent = settings.ttsRate.toFixed(1) + 'x';
    persistSettings();
    if (tts.state === 'playing') speakCurrent(); // 新语速重读当前句
  };
}
function updateTtsPanel() {
  const play = $('#ttsPlay'), sent = $('#ttsSentence'), title = $('#ttsTitle');
  if (play) play.textContent = tts.state === 'playing' ? '⏸' : '▶';
  if (sent) sent.textContent = tts.sentences[tts.idx] || '点播放从本章开头读';
  if (title) title.textContent = `朗读 · ${loc?.chapterTitle || ''}`;
}
function startTts() {
  if (!isNative() && !window.speechSynthesis) { toast('这台设备不支持朗读'); return; }
  tts.sentences = reader.chapterSentences();
  tts.chapterSection = reader.sectionIndex;
  tts.idx = 0;
  if (!tts.sentences.length) { toast('本章没有可读的文字'); return; }
  tts.state = 'playing';
  scheduleAuto();
  speakCurrent();
}
function speakCurrent() {
  if (tts.state !== 'playing') return;
  const text = tts.sentences[tts.idx];
  if (!text) { nextChapterTts(); return; }
  updateTtsPanel();
  reader.highlightSentence(tts.idx);
  if (isNative()) {
    nativeTtsSpeak(text, settings.ttsRate || 1,
      () => { if (tts.state === 'playing') { tts.idx++; speakCurrent(); } },
      m => { if (tts.state === 'playing') { toast('朗读出错：' + m); stopTts(); } });
    return;
  }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'zh-CN';
  u.rate = settings.ttsRate || 1;
  u.onend = () => { if (tts.state === 'playing') { tts.idx++; speakCurrent(); } };
  u.onerror = e => {
    if (tts.state === 'playing' && e.error !== 'canceled' && e.error !== 'interrupted') {
      toast('朗读出错：' + e.error);
      stopTts();
    }
  };
  speechSynthesis.speak(u);
}
async function nextChapterTts() {
  if (reader.sectionIndex >= reader.book.sections.length - 1) {
    toast('全书读完了');
    stopTts();
    return;
  }
  await reader.gotoSection(reader.sectionIndex + 1, 0);
  tts.sentences = reader.chapterSentences();
  tts.chapterSection = reader.sectionIndex;
  tts.idx = 0;
  if (tts.state === 'playing') speakCurrent();
}
function pauseTts() {
  if (isNative()) nativeTtsStop(); // 原生 TTS 无暂停，停在当前句，继续时重读本句
  else speechSynthesis?.pause();
  tts.state = 'paused';
  updateTtsPanel();
}
function resumeTts() {
  if (isNative()) { tts.state = 'playing'; updateTtsPanel(); speakCurrent(); return; }
  speechSynthesis?.resume();
  tts.state = 'playing';
  updateTtsPanel();
  // 个别浏览器 pause 后 resume 不续读，兜底重读当前句
  setTimeout(() => {
    if (tts.state === 'playing' && window.speechSynthesis && !speechSynthesis.speaking && !speechSynthesis.pending) {
      speakCurrent();
    }
  }, 600);
}
function stopTts(silent = false) {
  if (tts.state === 'idle' && silent) return;
  tts.state = 'idle';
  if (isNative()) nativeTtsStop();
  window.speechSynthesis?.cancel();
  reader?.clearSentenceHighlight();
  updateTtsPanel();
  scheduleAuto();
}
function jumpSentence(delta) {
  if (!tts.sentences.length) { startTts(); return; }
  tts.idx = Math.max(0, Math.min(tts.sentences.length - 1, tts.idx + delta));
  if (tts.state === 'idle') tts.state = 'playing';
  if (tts.state === 'paused') { tts.state = 'playing'; }
  speakCurrent();
}

/* ---------- 设置浮卡三页签 ---------- */
let setTab = 'theme';
function showSettings(tab = setTab) {
  setTab = tab;
  document.querySelector('.set-wrap')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'set-wrap'; wrap.id = 'setWrap';
  wrap.innerHTML = `<div class="set-card">
    <div class="seg">
      <button data-tab="theme" class="${tab === 'theme' ? 'on' : ''}">主题</button>
      <button data-tab="layout" class="${tab === 'layout' ? 'on' : ''}">排版</button>
      <button data-tab="font" class="${tab === 'font' ? 'on' : ''}">字体</button>
    </div>
    <div class="set-body" id="setBody"></div>
  </div>`;
  document.body.appendChild(wrap);
  wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
  wrap.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => showSettings(b.dataset.tab));
  ({ theme: renderThemeTab, layout: renderLayoutTab, font: renderFontTab })[tab]();
}

async function applySettings(rerender = true) {
  persistSettings();
  const r = $('#reader');
  if (r) {
    r.style.setProperty('--reader-bg', settings.bg);
    r.classList.toggle('on-dark', isDark(settings.bg));
  }
  if (rerender && reader) await reader.applySettings(settings);
}
let applyTimer = null;
function applySoon() {
  persistSettings();
  clearTimeout(applyTimer);
  applyTimer = setTimeout(() => applySettings(true), 320);
}

function renderThemeTab() {
  $('#setBody').innerHTML = `
    <div class="bg-dots">${THEMES.map(t =>
      `<button class="bg-dot ${settings.bg === t.bg ? 'on' : ''}" data-bg="${t.bg}"
        style="background:${t.bg}" aria-label="${t.name}"></button>`).join('')}</div>
    <div class="theme-name" id="themeName">${THEMES.find(t => t.bg === settings.bg)?.name || ''}</div>
    <div class="set-row"><span class="lab">模式</span>
      <button class="chip ${settings.mode === 'paginated' ? 'on' : ''}" data-mode="paginated">分页</button>
      <button class="chip ${settings.mode === 'scroll' ? 'on' : ''}" data-mode="scroll">滚动</button></div>
    <div class="set-row"><span class="lab">翻页</span>
      <div class="chip-row">
      <button class="chip ${settings.pageAnim === 'simulation' ? 'on' : ''}" data-anim="simulation">仿真</button>
      <button class="chip ${settings.pageAnim === 'slide' ? 'on' : ''}" data-anim="slide">滑动</button>
      <button class="chip ${settings.pageAnim === 'cover' ? 'on' : ''}" data-anim="cover">覆盖</button>
      <button class="chip ${settings.pageAnim === 'none' ? 'on' : ''}" data-anim="none">无动画</button>
      </div></div>
    ${sliderRow('sBright', '亮度', 0.3, 1, 0.05, settings.brightness, v => Math.round(v * 100) + '%')}
    <div class="set-row"><span class="lab" style="width:auto">夜间模式</span>
      <button class="switch ${settings.night ? 'on' : ''}" id="sNight" aria-label="夜间模式"></button></div>
    <div class="set-row"><span class="lab" style="width:auto">自动翻页</span>
      <button class="switch ${settings.autoPage ? 'on' : ''}" id="sAuto" aria-label="自动翻页"></button></div>
    ${sliderRow('sAutoSec', '间隔', 5, 60, 1, settings.autoSec, v => v + '秒')}
    <div class="set-row"><span class="lab" style="width:auto">音量键翻页</span>
      <button class="switch ${settings.volumeKeys ? 'on' : ''}" id="sVolume" aria-label="音量键翻页"></button></div>
    <div class="set-row"><span class="lab" style="width:auto">屏幕常亮</span>
      <button class="switch ${settings.keepAwake ? 'on' : ''}" id="sAwake" aria-label="屏幕常亮"></button></div>`;
  document.querySelectorAll('.bg-dot').forEach(b => b.onclick = () => {
    settings.bg = b.dataset.bg;
    settings.night = isDark(settings.bg); // 背景与夜间模式同一状态，不重复入口
    if (!settings.night) settings.prevBg = settings.bg;
    document.querySelector('#sNight')?.classList.toggle('on', settings.night);
    document.querySelectorAll('.bg-dot').forEach(x => x.classList.toggle('on', x === b));
    $('#themeName').textContent = THEMES.find(t => t.bg === settings.bg)?.name || '';
    applySettings(true); // 正文颜色随深浅背景切换，需要重渲染
  });
  document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
    settings.mode = b.dataset.mode;
    document.querySelectorAll('[data-mode]').forEach(x => x.classList.toggle('on', x === b));
    applySettings(true);
  });
  document.querySelectorAll('[data-anim]').forEach(b => b.onclick = () => {
    settings.pageAnim = b.dataset.anim;
    document.querySelectorAll('[data-anim]').forEach(x => x.classList.toggle('on', x === b));
    persistSettings();
    reader?.setPageAnim(settings.pageAnim); // 只换翻页方式，不重排版不丢页
  });
  $('#sBright').oninput = e => {
    settings.brightness = Number(e.target.value);
    $('#sBrightVal').textContent = Math.round(settings.brightness * 100) + '%';
    persistSettings(); applyBrightness();
  };
  $('#sNight').onclick = async () => {
    settings.night = !settings.night;
    if (settings.night) {
      if (!isDark(settings.bg)) settings.prevBg = settings.bg;
      settings.bg = '#2b2b2b';
    } else {
      settings.bg = settings.prevBg && !isDark(settings.prevBg) ? settings.prevBg : '#ececea';
    }
    await applySettings(true);
    showSettings('theme');
  };
  $('#sAuto').onclick = () => {
    settings.autoPage = !settings.autoPage;
    $('#sAuto').classList.toggle('on', settings.autoPage);
    persistSettings(); scheduleAuto();
    toast(settings.autoPage ? `自动翻页已开（${settings.autoSec}秒）` : '自动翻页已关');
  };
  $('#sAutoSec').oninput = e => {
    settings.autoSec = Number(e.target.value);
    $('#sAutoSecVal').textContent = settings.autoSec + '秒';
    persistSettings(); scheduleAuto();
  };
  $('#sVolume').onclick = () => {
    settings.volumeKeys = !settings.volumeKeys;
    $('#sVolume').classList.toggle('on', settings.volumeKeys);
    persistSettings();
    syncVolumeKeys();
  };
  $('#sAwake').onclick = async () => {
    const want = !settings.keepAwake;
    const okAwake = await applyKeepAwake(want);
    settings.keepAwake = want && okAwake;
    $('#sAwake').classList.toggle('on', settings.keepAwake);
    persistSettings();
  };
}

function sliderRow(id, label, min, max, step, value, fmt) {
  return `<div class="set-row"><span class="lab">${label}</span>
    <input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}">
    <span class="val" id="${id}Val">${fmt(value)}</span></div>`;
}
function renderLayoutTab() {
  $('#setBody').innerHTML = `
    <div class="set-row"><span class="lab" style="width:auto">原版式</span>
      <span style="color:#aaa;font-size:13px">${settings.original ? '照参考排版' : '已手动调整'}</span>
      <button class="switch ${settings.original ? 'on' : ''}" id="sOriginal" aria-label="原版式"></button></div>
    ${sliderRow('sFs', '字号', 15, 27, 0.2, settings.fs, v => Number(v).toFixed(1))}
    ${sliderRow('sLh', '行距', 26, 46, 1, settings.lhPx, v => v + 'px')}
    ${sliderRow('sMargin', '边距', 10, 40, 1, settings.margin, v => v + 'px')}
    ${sliderRow('sPm', '段距', 0, 20, 1, settings.pm, v => v + 'px')}
    ${sliderRow('sLs', '字距', 0, 0.16, 0.01, settings.ls, v => Number(v).toFixed(2))}
    <div class="set-row"><span class="lab" style="width:auto">两端对齐</span>
      <button class="switch ${settings.justify ? 'on' : ''}" id="sJustify" aria-label="两端对齐"></button></div>
    <div class="set-row"><span class="lab">缩进</span>
      <div class="chip-row">
      <button class="chip ${settings.indent === null ? 'on' : ''}" data-indent="book">原书</button>
      <button class="chip ${settings.indent === 0 ? 'on' : ''}" data-indent="0">无</button>
      <button class="chip ${settings.indent === 1 ? 'on' : ''}" data-indent="1">1字</button>
      <button class="chip ${settings.indent === 2 ? 'on' : ''}" data-indent="2">2字</button>
      </div></div>`;
  $('#sOriginal').onclick = () => {
    settings.original = !settings.original;
    if (settings.original) Object.assign(settings, FONT_PRESETS[settings.font], { margin: 22, justify: false, indent: null });
    applySettings(true).then(() => showSettings('layout'));
  };
  const bind = (id, key, fmt) => {
    $(id).oninput = e => {
      settings[key] = Number(e.target.value);
      settings.original = false; // 手动调了就不再是原版式预设
      document.querySelector('#sOriginal')?.classList.remove('on');
      $(id + 'Val').textContent = fmt(settings[key]);
      applySoon();
    };
  };
  bind('#sFs', 'fs', v => v.toFixed(1));
  bind('#sLh', 'lhPx', v => v + 'px');
  bind('#sMargin', 'margin', v => v + 'px');
  bind('#sPm', 'pm', v => v + 'px');
  bind('#sLs', 'ls', v => v.toFixed(2));
  $('#sJustify').onclick = () => {
    settings.justify = !settings.justify;
    $('#sJustify').classList.toggle('on', settings.justify);
    applySettings(true);
  };
  document.querySelectorAll('[data-indent]').forEach(b => b.onclick = () => {
    settings.indent = b.dataset.indent === 'book' ? null : Number(b.dataset.indent);
    document.querySelectorAll('[data-indent]').forEach(x => x.classList.toggle('on', x === b));
    applySettings(true);
  });
}

function renderFontTab() {
  $('#setBody').innerHTML = `
    <div class="font-search"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#999" stroke-width="2.4" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="7"/><path d="M16 16 L21.5 21.5"/></svg>
      <input id="fontSearch" placeholder="搜索 ${FONTS.length} 个字体">
      <button class="plus" id="fontUpload" aria-label="上传字体">＋</button>
      <input type="file" id="fontFile" accept=".ttf,.otf,.woff,.woff2" hidden></div>
    <button class="font-import" id="fontImportBtn">导入自备字体（天真体等 ttf/otf/woff）</button>
    <div id="fontList"></div>`;
  const drawList = kw => {
    const list = FONTS.filter(f => !kw || f.name.includes(kw));
    $('#fontList').innerHTML = list.length ? list.map(f => `
      <button class="font-item" data-font="${f.id}">
        <span class="fname">${esc(f.name)}<div class="fsub">${esc(f.sub)}</div></span>
        ${settings.font === f.id ? '<span class="check">✓</span>' : ''}
      </button>`).join('') : '<div class="font-empty">没有这个字体</div>';
    document.querySelectorAll('[data-font]').forEach(b => b.onclick = async () => {
      settings.font = b.dataset.font;
      Object.assign(settings, FONT_PRESETS[settings.font]);
      settings.original = true;
      drawList($('#fontSearch').value.trim());
      await applySettings(true);
      toast(`已切换字体：${FONTS.find(f => f.id === settings.font).name}`);
    });
  };
  drawList('');
  $('#fontSearch').oninput = e => drawList(e.target.value.trim());
  $('#fontUpload').onclick = () => $('#fontFile').click();
  $('#fontImportBtn').onclick = () => $('#fontFile').click();
  $('#fontFile').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    if (f.size > 30 * 1024 * 1024) { toast('字体文件超过 30MB'); return; }
    // 自备字体存本机 IndexedDB，刷新后还在；不上传任何地方。
    // saveFont 导入时做 vhea 修正（天真体原文件 WebView 拒载），界面用修正后的 Blob
    const fixed = shelf ? await shelf.saveFont(f, f.name.replace(/\.(ttf|otf|woff2?)$/i, '')).catch(() => f) : f;
    settings.fontUrl = URL.createObjectURL(fixed);
    settings.font = 'custom';
    Object.assign(settings, FONT_PRESETS.custom);
    settings.original = true;
    FONTS[0] = { id: 'custom', name: f.name.replace(/\.(ttf|otf|woff2?)$/i, ''), sub: '自备字体（本地）' };
    drawList('');
    await applySettings(true);
    toast('自备字体已生效并保存（只在本机）');
  };
}

/* ---------- TXT / PDF 阅读（复用云端书库实现思路） ---------- */
function readerShell(title) {
  $('#app').innerHTML = `
  <div class="reader${isDark(settings.bg) ? ' on-dark' : ''}" id="reader" style="--reader-bg:${settings.bg}">
    <div class="reader-bar">
      <button class="back" id="rBack">‹ 返回</button>
      <span class="rt">${esc(title)}</span><span class="rch" id="rChapter"></span>
    </div>
    <div class="reader-body" id="rBody"><div class="boot">正在打开…</div></div>
    <div class="reader-header hide" id="rHeader"></div>
    <div class="reader-status"><span id="rClock"></span><span id="rPage"></span></div>
    <div class="reader-foot">
      <div class="stats-row" id="rStats"></div>
      <div class="progress-row"><span id="rPct">0%</span>
        <input type="range" id="rSeek" min="0" max="1000" value="0"><span id="rSeekCh"></span></div>
      <div class="menu-actions">
        <button id="rToc"><span class="mi">☰</span>目录</button>
        <button id="rPrev"><span class="mi">‹</span>上一章</button>
        <button id="rNext"><span class="mi">›</span>下一章</button>
        <button id="rSet"><span class="mi">Aa</span>设置</button>
      </div>
    </div>
  </div>`;
  updateClock();
  clockTimer = setInterval(updateClock, 20000);
  $('#rBack').onclick = async () => { await saveProgress(); showShelf(); };
  $('#rBody').addEventListener('click', e => {
    if (e.target.closest('a,button') || window.getSelection()?.toString()) return;
    const r = $('#rBody').getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    if (x > 0.3 && x < 0.7) toggleMenu();
    else if (textReader) gotoTextChapter(textReader.chapter + (x < 0.3 ? -1 : 1));
  });
  // 下拉添加书签（TXT/PDF 同样支持）
  let pullY = null;
  $('#rBody').addEventListener('touchstart', e => { pullY = e.touches[0].clientY; }, { passive: true });
  $('#rBody').addEventListener('touchend', e => {
    if (pullY === null) return;
    const dy = e.changedTouches[0].clientY - pullY;
    pullY = null;
    if (dy > 90 && $('#rBody').scrollTop <= 2) addTextBookmark();
  }, { passive: true });
}
function textFraction() {
  const t = textReader; if (!t?.chapters.length) return 0;
  const body = $('#rBody');
  const within = t.format === 'txt' && body && body.scrollHeight > body.clientHeight
    ? body.scrollTop / (body.scrollHeight - body.clientHeight) : 0;
  return Math.min(1, (t.chapter + within) / t.chapters.length);
}
function updateTextChrome() {
  const t = textReader; if (!t) return;
  const ch = t.chapters[t.chapter];
  const frac = textFraction();
  $('#rChapter').textContent = ch?.title || '';
  $('#rSeekCh').textContent = ch?.title || '';
  $('#rHeader').textContent = t.format === 'txt' ? (ch?.title || '') : '';
  $('#reader').classList.toggle('hide-header', t.format !== 'txt' || !ch?.title);
  $('#rPage').textContent = t.format === 'pdf' ? `${t.chapter + 1} / ${t.chapters.length}` : `${Math.round(frac * 100)}%`;
  if (document.activeElement !== $('#rSeek')) {
    $('#rSeek').value = Math.round(frac * 1000);
    $('#rPct').textContent = Math.round(frac * 100) + '%';
  }
  loc = { section: t.chapter, page: 0, pageCount: 1, within: frac, fraction: frac,
    chapterTitle: ch?.title || '', tocIndex: t.chapter, fullbleed: false, fixed: t.format === 'pdf' };
  trackReading(frac, `${t.format}:${t.chapter}`,
    t.format === 'txt' ? (t.totalChars || 0) : t.chapters.length * 800);
  updateStatsRow();
}
async function saveTextProgress() {
  const t = textReader; if (!t || !currentBook?.id) return;
  const frac = textFraction();
  const key = `jingpaiProgress:${currentBook.id}:${currentBook.format}`;
  localStorage.setItem(key, JSON.stringify({ chapter: t.chapter, scroll: $('#rBody')?.scrollTop || 0, fraction: frac }));
  if (shelf) await shelf.updateProgress(currentBook.id, {
    format: currentBook.format, percent: frac * 100,
    chapterTitle: t.chapters[t.chapter]?.title || '', position: { chapter: t.chapter },
  });
}
function addTextBookmark() {
  const t = textReader; if (!t) return;
  bookData.bookmarks.push({ id: uid(), section: t.chapter, page: 0, within: textFraction(),
    chapterTitle: t.chapters[t.chapter]?.title || '',
    excerpt: ($('#rBody')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60), created: Date.now() });
  saveBookData();
  toast('书签已添加');
}
async function gotoTextChapter(n, scroll = 0) {
  const t = textReader; if (!t?.chapters.length) return;
  t.chapter = Math.max(0, Math.min(t.chapters.length - 1, n));
  if (t.format === 'pdf') { await renderPdfPage(); }
  else {
    const ch = t.chapters[t.chapter];
    $('#rBody').innerHTML = `<div class="chapter"><h2>${esc(ch.title)}</h2>${ch.html}</div>`;
    $('#rBody').scrollTop = scroll;
  }
  updateTextChrome();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveTextProgress, 600);
}
async function renderPdfPage() {
  const t = textReader;
  const page = await t.pdfDoc.getPage(t.chapter + 1);
  const width = Math.min(680, $('#rBody').clientWidth - 24);
  const vp0 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: width / vp0.width * (window.devicePixelRatio || 1) });
  const canvas = document.createElement('canvas');
  canvas.className = 'pdf-page';
  canvas.width = vp.width; canvas.height = vp.height;
  canvas.style.width = width + 'px';
  $('#rBody').innerHTML = '';
  $('#rBody').appendChild(canvas);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  $('#rBody').scrollTop = 0;
}
function showTextToc() {
  const t = textReader; if (!t) return;
  toggleMenu(false);
  document.querySelector('.toc')?.remove();
  document.body.insertAdjacentHTML('beforeend', `<div class="toc" id="toc"><div class="toc-panel">
    <div class="seg drawer-seg">
      <button data-dtab="toc" class="on">目录</button>
      <button data-dtab="bookmark">书签</button>
    </div>
    <div class="drawer-body" id="textDrawerBody"></div></div></div>`);
  const draw = tab => {
    const body = $('#textDrawerBody');
    document.querySelectorAll('[data-dtab]').forEach(b => b.classList.toggle('on', b.dataset.dtab === tab));
    if (tab === 'toc') {
      body.innerHTML = t.chapters.map((c, i) =>
        `<a href="#" data-i="${i}" class="${i === t.chapter ? 'on' : ''}">${esc(c.title)}</a>`).join('');
      body.querySelector('a.on')?.scrollIntoView({ block: 'center' });
    } else {
      body.innerHTML = `<button class="drawer-add" id="bmAdd">＋ 添加书签（当前位置）</button>` +
        (bookData.bookmarks.length ? [...bookData.bookmarks].reverse().map(b => `
          <div class="drawer-item" data-bm="${b.id}"><div class="di-main">
            <div class="di-title">${esc(b.chapterTitle || '书签')}</div>
            <div class="di-sub">${esc(b.excerpt || '')}</div></div>
            <button class="di-del" data-bm-del="${b.id}">✕</button></div>`).join('')
          : '<div class="drawer-empty">还没有书签，下拉也能添加</div>');
      $('#bmAdd').onclick = e => { e.stopPropagation(); addTextBookmark(); draw('bookmark'); };
    }
  };
  draw('toc');
  $('#toc').onclick = e => {
    const tab = e.target.closest('[data-dtab]');
    if (tab) { draw(tab.dataset.dtab); return; }
    const del = e.target.closest('[data-bm-del]');
    if (del) { bookData.bookmarks = bookData.bookmarks.filter(b => b.id !== del.dataset.bmDel); saveBookData(); draw('bookmark'); return; }
    const a = e.target.closest('a[data-i]');
    if (a) { e.preventDefault(); gotoTextChapter(Number(a.dataset.i)); $('#toc').remove(); return; }
    const bm = e.target.closest('[data-bm]');
    if (bm) {
      const b = bookData.bookmarks.find(x => x.id === bm.dataset.bm);
      $('#toc').remove();
      if (b) gotoTextChapter(b.section);
      return;
    }
    if (e.target === $('#toc')) $('#toc').remove();
  };
}
async function openTextBook(buffer, book, format) {
  currentBook = { id: book.id, title: book.title, format };
  bookTitle = book.title;
  readerShell(book.title);
  await enterReaderImmersive();
  const saved = JSON.parse(localStorage.getItem(`jingpaiProgress:${book.id}:${format}`) || 'null');
  try {
    if (format === 'txt') {
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
      catch { text = new TextDecoder('gbk').decode(buffer); }
      const re = /^[\s　]*(第[0-9零一二三四五六七八九十百千两]+[章节卷回部集].{0,40}|Chapter\s+\d+.{0,40})$/gim;
      const chapters = [];
      let last = 0, lastTitle = '开始', m;
      const push = (title, body) => {
        const paras = body.split(/\n+/).map(x => x.trim()).filter(Boolean);
        if (paras.length) chapters.push({ title, html: paras.map(x => `<p>${esc(x)}</p>`).join('') });
      };
      while ((m = re.exec(text))) {
        if (m.index > last) push(lastTitle, text.slice(last, m.index));
        lastTitle = m[1].trim(); last = m.index + m[0].length;
      }
      push(lastTitle, text.slice(last));
      if (!chapters.length) push(book.title, text);
      textReader = { format, chapter: saved?.chapter || 0, totalChars: text.length,
        chapters: chapters.flatMap(c => {
          if (c.html.length < 60000) return [c];
          const paras = c.html.split('</p>'); const out = [];
          for (let i = 0; i < paras.length; i += 120)
            out.push({ title: c.title + (out.length ? `（${out.length + 1}）` : ''), html: paras.slice(i, i + 120).join('</p>') });
          return out;
        }) };
    } else {
      const pdfjs = await import('./vendor/pdf.min.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', location.href).href;
      const doc = await pdfjs.getDocument({ data: buffer }).promise;
      textReader = { format, chapter: saved?.chapter || 0, pdfDoc: doc,
        chapters: Array.from({ length: doc.numPages }, (_, i) => ({ title: `第 ${i + 1} 页` })) };
    }
  } catch (e) {
    $('#rBody').innerHTML = `<div class="boot">打开失败：${esc(e.message)}</div>`;
    return;
  }
  loadBookData();
  applyBrightness();
  if (settings.keepAwake) applyKeepAwake(true);
  startStats(); updateStatsRow();
  $('#rToc').onclick = showTextToc;
  $('#rPrev').onclick = () => gotoTextChapter(textReader.chapter - 1);
  $('#rNext').onclick = () => gotoTextChapter(textReader.chapter + 1);
  $('#rPrev').textContent = format === 'pdf' ? '‹ 上一页' : '‹ 上一章';
  $('#rNext').textContent = format === 'pdf' ? '› 下一页' : '› 下一章';
  $('#rSet').onclick = () => showSettings('theme');
  const seek = $('#rSeek');
  seek.oninput = () => { $('#rPct').textContent = Math.round(seek.value / 10) + '%'; };
  seek.onchange = () => gotoTextChapter(Math.floor(seek.value / 1000 * textReader.chapters.length));
  $('#rBody').onscroll = () => {
    updateTextChrome();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveTextProgress, 900);
  };
  await gotoTextChapter(textReader.chapter, saved?.scroll || 0);
}

/* ---------- 启动：书架为家；?open=private 为本地样本直开（自动化回归用） ---------- */
shelf = createShelf({
  root: $('#app'),
  toast,
  settings,
  persistSettings,
  fontName: () => FONTS.find(f => f.id === settings.font)?.name || '思源细黑',
  async setCustomFont(file, name) {
    const fixed = await shelf.saveFont(file, name); // 含 vhea 修正，见 font-fix.js
    settings.fontUrl = URL.createObjectURL(fixed);
    settings.font = 'custom';
    Object.assign(settings, FONT_PRESETS.custom);
    settings.original = true;
    FONTS[0] = { id: 'custom', name, sub: '自备字体（本地）' };
    persistSettings();
  },
  async clearCustomFont() {
    await shelf.clearFont();
    settings.font = 'default';
    Object.assign(settings, FONT_PRESETS.default);
    persistSettings();
  },
  async openReader(book, meta, blob) {
    const buffer = await blob.arrayBuffer();
    if (meta.format === 'epub') openBook(buffer, book.title, { bookId: book.id, format: 'epub' });
    else openTextBook(buffer, book, meta.format);
  },
});
(async () => {
  if (isNative()) nativeImmersive(false); // 主页不沉浸，进阅读页才开
  // 本机保存的自备字体优先（天真体）；没有则用原型直供地址
  let hasSavedFont = false;
  try {
    const savedFont = await shelf.loadFont();
    if (savedFont) {
      hasSavedFont = true;
      settings.fontUrl = URL.createObjectURL(savedFont.blob);
      FONTS[0] = { id: 'custom', name: savedFont.name, sub: '自备字体（本地）' };
    }
  } catch {}
  // App 内没有原型直供字体：未导入自备字体时默认思源细黑，导入后自动切自备
  if (isNative() && !hasSavedFont) {
    FONTS[0] = { id: 'custom', name: '自备字体', sub: '未导入，点下方上传' };
    if (settings.font === 'custom') {
      settings.font = 'default';
      Object.assign(settings, FONT_PRESETS.default);
    }
  }
  if (new URLSearchParams(location.search).get('open') === 'private') {
    try {
      const r = await fetch('/private/book.epub');
      if (!r.ok) throw new Error('no private book');
      openBook(await r.arrayBuffer(), '');
      return;
    } catch {}
  }
  shelf.init().catch(e => console.error('书架初始化失败', e));
})();

// 供本地自动化测试读取状态（不影响正常使用）
window.__jingpai = {
  get reader() { return reader; }, get loc() { return loc; }, settings, toggleMenu, showSettings,
  get bookData() { return bookData; }, get tts() { return tts; },
  showToc, showSearch, addBookmark, toggleTtsPanel, startTts, stopTts, scheduleAuto,
  get shelf() { return shelf; }, get currentBook() { return currentBook; },
  get textReader() { return textReader; }, showShelf,
};
