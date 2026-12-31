// 专用精排阅读器原型（阅读页）：沉浸全屏、封面铺满、天真体正文、点中央唤出菜单、
// 设置浮卡三页签（主题/排版/字体）。引擎见 epub-reader.js（复用云端书库已实测引擎）。
// 原型阶段书和自备字体由本地 server.mjs 从用户私有文件直供（/private/*），不进项目目录；
// 以后接云端书库时换成书库接口地址即可。也可以在打开屏手动选本地 EPUB。
import { createEpubReader } from './epub-reader.js';
import { createShelf } from './shelf.js';
import { isNative, nativeKeepAwake, nativeImmersive, onVolumeKey, nativeSetVolumeKeys, nativeTtsSpeak, nativeTtsStop, onBackButton, nativeExitApp } from './native.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 字体预设：2026-12-22 用户对比图定版，正文放大一档（《大魏芳华》第1章约14页）
const FONT_PRESETS = {
  custom: { fs: 23, lhPx: 36, ls: 0.02, pm: 5 },
  default: { fs: 21, lhPx: 34, ls: 0.01, pm: 6 },
  system: { fs: 21.5, lhPx: 34, ls: 0.01, pm: 6 },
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
  appearance: 'light', accent: '#333333',
  translateEngine: 'baidu', translateEngineName: '百度翻译',
  dictEngine: 'auto', dictEngineName: '汉典 / 有道（自动）',
  autoPage: false, autoSec: 15, volumeKeys: true, keepAwake: false, ttsRate: 1,
  fontUrl: '/private/font.ttf', defaultFontUrl: 'vendor/noto-sans-sc-350-subset.woff2',
  ...FONT_PRESETS.custom,
  ...JSON.parse(localStorage.getItem('jingpaiSettings') || '{}'),
};
let reader = null;      // 引擎实例
let pendingTtsBookId = null;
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
  const st = bookData.stats;
  const dur = $('#rStatDur'); if (!dur) return;
  dur.textContent = fmtDur(st.totalSec).replace('分钟', ' 分钟').replace('秒', ' 秒').replace('小时', ' 小时');
  const pct = loc ? loc.fraction * 100 : 0;
  $('#rStatPct').textContent = (pct >= 10 ? pct.toFixed(1) : pct.toFixed(2)) + ' %';
  $('#rStatSpeed').textContent = (st.totalSec >= 20 && st.chars > 0
    ? Math.round(st.chars / (st.totalSec / 60)) : 0) + ' 字/分钟';
  $('#rStatNotes').textContent = (bookData.highlights?.length || 0) + ' 条';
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
const APP_VERSION = '1.0.17';
function applyAppearance() {
  const dark = settings.appearance === 'dark' ||
    (settings.appearance === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.appearance = dark ? 'dark' : 'light';
  document.documentElement.style.setProperty('--accent', settings.accent || '#1c7fe0');
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  if (settings.appearance === 'system') applyAppearance();
});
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
  document.querySelectorAll('.toc,.search-wrap,.sel-menu,.note-wrap,.tts-panel,.tts-mini,.set-wrap').forEach(el => el.remove());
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
/* 全 App 返回：系统返回键与界面返回钮一致。
   阅读页先关菜单/抽屉/弹窗，再回进来处（首页/书架/详情）；
   书架侧走导航栈，首页双击退出。 */
let lastExitPress = 0;
async function handleBack() {
  if (reader || textReader) {
    const zoom = document.querySelector('#epubZoom,#epubPopup');
    if (zoom) { zoom.remove(); return 'zoom'; }
    if (document.querySelector('.tts-full')) { collapseTts(); return 'tts'; }
    const panel = document.querySelector('.toc,.search-wrap,.set-wrap,.note-wrap,.sel-menu');
    if (panel) { panel.remove(); return 'panel'; }
    if ($('#reader')?.classList.contains('menu-open')) { toggleMenu(false); return 'menu'; }
    await saveProgress();
    await showShelf();
    return 'reader';
  }
  const r = shelf ? shelf.goBack() : 'exit';
  if (r === 'exit') {
    const now = Date.now();
    if (now - lastExitPress < 2000) { nativeExitApp(); return 'exit'; }
    lastExitPress = now;
    toast('再按一次退出');
    return 'exit-hint';
  }
  return r;
}
async function showShelf() {
  cleanupReader();
  currentBook = null;
  if (shelf) await shelf.returnFromReader();
  // 书架先盖住阅读页再恢复系统栏，视口收缩只影响书架自身安全区内边距
  if (isNative()) nativeImmersive(false);
}
const showOpenScreen = showShelf;

/* 阅读界面（照 Reeden 参考图）：顶栏左返回、右书签/搜索/目录；
   底栏四栏统计 + 上一章/滑杆/下一章 + 目录/夜间/设置，朗读右下悬浮耳机钮 */
const RICONS = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12H4M10 6l-6 6 6 6"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M6 3.5h12V21l-6-4.2L6 21Z"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>',
  menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  toc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/></svg>',
  headphone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4.5" height="7" rx="2"/><rect x="16.5" y="14" width="4.5" height="7" rx="2"/></svg>',
};
function readerChromeHtml() {
  return `
  <div class="reader${isDark(settings.bg) ? ' on-dark' : ''}" id="reader" style="--reader-bg:${settings.bg}">
    <div class="reader-bar">
      <button class="r-icon-btn" id="rBack" aria-label="返回">${RICONS.back}</button>
      <span class="r-bar-spacer"></span>
      <button class="r-icon-btn" id="rBookmarkTop" aria-label="书签">${RICONS.bookmark}</button>
      <button class="r-icon-btn" id="rSearch" aria-label="搜索">${RICONS.search}</button>
    </div>
    <div class="reader-body" id="rBody"><div class="boot">正在打开…</div></div>
    <div class="reader-header hide" id="rHeader"></div>
    <div class="reader-status"><span id="rClock"></span><span id="rPage"></span></div>
    <div class="reader-foot">
      <button class="tts-fab" id="rTts" aria-label="朗读">${RICONS.headphone}</button>
      <div class="r-stats4">
        <div><b id="rStatDur">0 秒</b><span>阅读时长</span></div>
        <div><b id="rStatPct">0%</b><span>阅读进度</span></div>
        <div><b id="rStatSpeed">0 字/分钟</b><span>阅读速度</span></div>
        <div><b id="rStatNotes">0 条</b><span>笔记</span></div>
      </div>
      <div class="progress-row">
        <button class="r-ch-btn" id="rPrevCh">上一章</button>
        <input type="range" id="rSeek" min="0" max="1000" value="0">
        <button class="r-ch-btn" id="rNextCh">下一章</button>
      </div>
      <div class="menu-actions">
        <button id="rToc"><span class="mi">${RICONS.toc}</span>目录</button>
        <button id="rNight"><span class="mi">${RICONS.moon}</span>夜间</button>
        <button id="rSet"><span class="mi">${RICONS.gear}</span>设置</button>
      </div>
    </div>
  </div>`;
}
async function toggleNight() {
  settings.night = !settings.night;
  if (settings.night) {
    if (!isDark(settings.bg)) settings.prevBg = settings.bg;
    settings.bg = '#2b2b2b';
  } else {
    settings.bg = settings.prevBg && !isDark(settings.prevBg) ? settings.prevBg : '#ececea';
  }
  await applySettings(true);
  toast(settings.night ? '夜间模式' : '白昼模式');
}
function bindReaderChrome({ onSeek, onPrevCh, onNextCh, onBookmark, onSearch }) {
  updateClock();
  clearInterval(clockTimer);
  clockTimer = setInterval(updateClock, 20000);
  $('#rBack').onclick = () => showShelf();
  $('#rBookmarkTop').onclick = onBookmark;
  $('#rSearch').onclick = onSearch;
  $('#rToc').onclick = () => showToc('toc');
  $('#rNight').onclick = toggleNight;
  $('#rSet').onclick = () => showSettings('main');
  $('#rTts').onclick = toggleTtsPanel;
  $('#rPrevCh').onclick = onPrevCh;
  $('#rNextCh').onclick = onNextCh;
  const seek = $('#rSeek');
  const paintSeek = () => seek.style.setProperty('--fill', (seek.value / 10) + '%');
  paintSeek();
  seek.oninput = () => { paintSeek(); $('#rStatPct').textContent = (seek.value / 10).toFixed(seek.value % 10 ? 1 : 0) + ' %'; };
  seek.onchange = () => onSeek(seek.value / 1000);
  updateStatsRow();
}

async function openBook(buffer, fallbackTitle = '', opts = {}) {
  currentBook = opts.bookId ? { id: opts.bookId, title: fallbackTitle, format: opts.format || 'epub', ...(opts.bookInfo || {}) } : null;
  bookTitle = fallbackTitle;
  $('#app').innerHTML = readerChromeHtml();
  $('#reader').classList.add('hide-header');
  bindReaderChrome({
    onSeek: f => reader?.gotoFraction(f),
    onPrevCh: () => gotoChapterDelta(-1),
    onNextCh: () => gotoChapterDelta(1),
    onBookmark: () => { const bm = addBookmark(); toast(bm ? '书签已添加' : '还没定位到位置'); },
    onSearch: showSearch,
  });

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
    if (opts.targetSection != null) await reader.gotoSection(opts.targetSection, 0);
    bookTitle = reader.book.title || bookTitle;
    loadBookData();
    reader.setAnnotations(bookData.highlights);
    applyBrightness();
    if (settings.keepAwake) applyKeepAwake(true);
    startStats(); updateStatsRow(); scheduleAuto();
    if (pendingTtsBookId && currentBook?.id === pendingTtsBookId) {
      pendingTtsBookId = null;
      openTtsFull('focus').then(() => startTts());
    }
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
  $('#rPage').textContent = settings.mode === 'paginated'
    ? `${l.page + 1} / ${l.pageCount}` : `${Math.round(l.fraction * 100)}%`;
  if (document.activeElement !== $('#rSeek')) {
    $('#rSeek').value = Math.round(l.fraction * 1000); $('#rSeek').style.setProperty('--fill', (l.fraction * 100) + '%');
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
async function gotoChapterDelta(delta) {
  if (textReader) return gotoTextChapter(textReader.chapter + delta);
  if (!reader) return;
  const cur = loc?.tocIndex ?? 0;
  const target = reader.toc[Math.max(0, Math.min(reader.toc.length - 1, cur + delta))];
  if (target) await reader.gotoSection(target.index, 0);
}
function tocItems() {
  if (reader) return reader.toc.map(t => ({ label: t.label, index: t.index, depth: t.depth || 0 }));
  if (textReader) return textReader.chapters.map((c, i) => ({ label: c.title, index: i, depth: 0 }));
  return [];
}
function curTocPos() {
  if (reader) return loc?.tocIndex ?? 0;
  if (textReader) return textReader.chapter;
  return 0;
}
async function gotoTocPos(i) {
  const items = tocItems();
  const t = items[i];
  if (!t) return;
  if (reader) await reader.gotoToc(i);
  else if (textReader) await gotoTextChapter(t.index);
}
function bookMetaCached() {
  if (!currentBook?.id) return null;
  try { return JSON.parse(localStorage.getItem(`jingpaiBookMeta:${currentBook.id}:${currentBook.format}`) || 'null'); }
  catch { return null; }
}
function fmtWordsR(n) {
  n = Math.round(n || 0);
  return n >= 10000 ? (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万字' : n + ' 字';
}
function fmtSizeR(n) {
  if (!n) return '';
  return n > 1e6 ? (n / 1e6).toFixed(2) + ' MB' : Math.round(n / 1e3) + ' KB';
}
/* 目录面板（照 Reeden 参考图）：小封面+书名/作者/进度·总字数·格式·大小，
   页签 信息/目录/笔记/统计，已读 x/y 章，当前章灰底高亮 */
function showToc(tab = 'toc') {
  if (!reader && !textReader) return;
  if (tab === 'bookmark' || tab === 'note') tab = 'notes';
  toggleMenu(false);
  document.querySelector('.toc')?.remove();
  const items = tocItems();
  const cur = curTocPos();
  const meta = bookMetaCached();
  const totalChars = meta?.totalChars
    || (reader ? Math.round((reader.book?.totalSize || 0) * 0.22)
      : textReader?.format === 'txt' ? textReader.totalChars : (textReader?.chapters.length || 0) * 800);
  const pct = loc ? loc.fraction * 100 : 0;
  const info = currentBook || {};
  let bodyHtml = '';
  if (tab === 'toc') {
    bodyHtml = `<div class="toc-read-line">已读 ${Math.min(cur + 1, items.length)} / ${items.length} 章</div>
      <div class="toc-list">${items.map((t, i) => `
        <button class="toc-item ${i === cur ? 'on' : ''}" data-i="${i}"
          style="padding-left:${18 + t.depth * 16}px">${esc(t.label)}</button>`).join('')}</div>`;
  } else if (tab === 'info') {
    bodyHtml = `<div class="toc-info">
      ${info.description ? `<h3>简介</h3><p>${esc(info.description)}</p>` : ''}
      <h3>信息</h3>
      <div class="toc-info-row"><span>作者</span><b>${esc(info.author || '佚名')}</b></div>
      <div class="toc-info-row"><span>分类</span><b>${esc(info.category || '—')}</b></div>
      <div class="toc-info-row"><span>格式</span><b>${esc((info.format || '').toUpperCase())}${info.size ? ' · ' + fmtSizeR(info.size) : ''}</b></div>
      <div class="toc-info-row"><span>总字数</span><b>${meta && !meta.estimated ? '' : '约 '}${fmtWordsR(totalChars)}</b></div>
      <div class="toc-info-row"><span>章节</span><b>${items.length} 章</b></div>
      <div class="toc-info-row"><span>阅读进度</span><b>${pct.toFixed(2)}%</b></div>
    </div>`;
  } else if (tab === 'notes') {
    const hl = bookData.highlights || [], bm = bookData.bookmarks || [];
    bodyHtml = `<button class="drawer-add" id="bmAdd">＋ 添加书签（当前位置）</button>` +
      (hl.length || bm.length ? `
        ${[...hl].reverse().map(h => `
          <div class="drawer-item" data-hl="${h.id}">
            <span class="hl-dot" style="background:${HL_COLORS.find(c => c.id === h.color)?.css || HL_COLORS[0].css}"></span>
            <div class="di-main"><div class="di-title">${esc((h.text || '').slice(0, 60))}</div>
            ${h.note ? `<div class="di-note">${esc(h.note)}</div>` : ''}
            <div class="di-sub">${esc(h.chapterTitle || '')}</div></div>
            <button class="di-del" data-hl-del="${h.id}" aria-label="删除划线">✕</button>
          </div>`).join('')}
        ${[...bm].reverse().map(b => `
          <div class="drawer-item" data-bm="${b.id}">
            <div class="di-main"><div class="di-title">🔖 ${esc(b.chapterTitle || '书签')}</div>
            <div class="di-sub">${esc(b.excerpt || '')}</div></div>
            <button class="di-del" data-bm-del="${b.id}" aria-label="删除书签">✕</button>
          </div>`).join('')}`
        : '<div class="drawer-empty">还没有笔记，长按选字即可划线</div>');
  } else {
    const st = bookData.stats;
    const days = Object.keys(st.days || {}).filter(k => st.days[k] > 0);
    const speed = st.totalSec >= 20 && st.chars > 0 ? Math.round(st.chars / (st.totalSec / 60)) : 0;
    const cell = (l, v, sub) => `<div class="bd-cell"><span class="bd-cell-label">${l}</span><b>${v}</b><span class="bd-cell-sub">${sub}</span></div>`;
    bodyHtml = `<div class="bd-grid toc-stats">
      ${cell('已读章节', `${Math.min(cur + 1, items.length)} 章`, `共 ${items.length} 章`)}
      ${cell('累计时长', fmtDur(st.totalSec), days.length ? `${days.sort()[0].replaceAll('-', '/')} 开始阅读` : '还没开始读')}
      ${cell('阅读天数', `${days.length} 天`, '')}
      ${cell('阅读字数', `${(st.chars || 0).toLocaleString()} 字`, `共约 ${fmtWordsR(totalChars)}`)}
      ${cell('阅读速度', `${speed} 字/分钟`, '')}
      ${cell('笔记数量', `${(bookData.highlights || []).length} 条`, `${(bookData.highlights || []).filter(h => h.note).length} 个想法`)}
    </div>`;
  }
  document.body.insertAdjacentHTML('beforeend', `<div class="toc" id="toc"><div class="toc-panel">
    <div class="toc-head">
      <div class="toc-cover">${info.coverUrl ? `<img src="${info.coverUrl}" alt="" onerror="this.remove()">` : esc((bookTitle || '书').slice(0, 1))}</div>
      <div class="toc-head-main">
        <div class="toc-book-title">${esc(bookTitle)} <span>›</span></div>
        <div class="toc-book-sub">${esc(info.author || '佚名')}</div>
        <div class="toc-book-sub">${pct > 0 ? '已读 ' + pct.toFixed(2) + '%' : '未读过'} · ${fmtWordsR(totalChars)}${info.format ? ' · ' + esc(info.format.toUpperCase()) : ''}${info.size ? ' · ' + fmtSizeR(info.size) : ''}</div>
      </div>
    </div>
    <div class="toc-tabs">${[['info', '信息'], ['toc', '目录'], ['notes', '笔记'], ['stats', '统计']]
      .map(([k, n]) => `<button data-dtab="${k}" class="${tab === k ? 'on' : ''}">${n}</button>`).join('')}</div>
    <div class="drawer-body">${bodyHtml}</div>
    </div></div>`);
  const panel = $('.toc-panel');
  if (tab === 'toc') panel.querySelector('.toc-item.on')?.scrollIntoView({ block: 'center' });
  panel.querySelectorAll('[data-dtab]').forEach(b => b.onclick = e => { e.stopPropagation(); showToc(b.dataset.dtab); });
  const addBtn = $('#bmAdd');
  if (addBtn) addBtn.onclick = e => {
    e.stopPropagation();
    if (reader) addBookmark(); else addTextBookmark();
    showToc('notes');
  };
  $('#toc').onclick = async e => {
    if (e.target.closest('[data-dtab]') || e.target.closest('#bmAdd')) return;
    const bmDel = e.target.closest('[data-bm-del]');
    if (bmDel) {
      bookData.bookmarks = bookData.bookmarks.filter(b => b.id !== bmDel.dataset.bmDel);
      saveBookData(); showToc('notes'); toast('书签已删除'); return;
    }
    const hlDel = e.target.closest('[data-hl-del]');
    if (hlDel) {
      bookData.highlights = bookData.highlights.filter(h => h.id !== hlDel.dataset.hlDel);
      saveBookData(); reader?.setAnnotations(bookData.highlights);
      showToc('notes'); toast('划线已删除'); return;
    }
    const item = e.target.closest('[data-i]');
    if (item) { await gotoTocPos(Number(item.dataset.i)); $('#toc').remove(); return; }
    const bm = e.target.closest('[data-bm]');
    if (bm) {
      const b = bookData.bookmarks.find(x => x.id === bm.dataset.bm);
      $('#toc').remove();
      if (b && reader) await reader.gotoSection(b.section, b.within || 0);
      else if (b) await gotoTextChapter(b.section);
      return;
    }
    const hl = e.target.closest('[data-hl]');
    if (hl) {
      const h = bookData.highlights.find(x => x.id === hl.dataset.hl);
      $('#toc').remove();
      if (h && reader && !(await reader.gotoAnchor(h))) toast('这条划线定位不到了');
      else if (h && textReader) await gotoTextChapter(h.section || 0);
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
      <button data-act="word">生词</button>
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
    const q = encodeURIComponent(text.slice(0, 40));
    const eng = settings.dictEngine || 'auto';
    if (eng === 'youdao' || (eng === 'auto' && !/[\u4e00-\u9fff]/.test(text)))
      openExternal(`https://dict.youdao.com/result?word=${q}&lang=en`, '有道词典');
    else if (eng === 'baidu')
      openExternal(`https://hanyu.baidu.com/s?wd=${q}`, '百度汉语');
    else openExternal(`https://www.zdic.net/hans/${encodeURIComponent(text.slice(0, 20))}`, '汉典');
  } else if (act === 'translate') {
    const q = encodeURIComponent(text.slice(0, 500));
    const eng = settings.translateEngine || 'baidu';
    if (eng === 'google') openExternal(`https://translate.google.com/?sl=auto&tl=zh-CN&text=${q}&op=translate`, 'Google 翻译');
    else if (eng === 'bing') openExternal(`https://www.bing.com/translator/?to=zh-Hans&text=${q}`, '必应翻译');
    else openExternal(`https://fanyi.baidu.com/#auto/zh/${q}`, '百度翻译');
  } else if (act === 'word') {
    const word = text.trim().slice(0, 60);
    let words = [];
    try { words = JSON.parse(localStorage.getItem('jingpaiWords') || '[]'); } catch {}
    if (words.some(w => w.word === word)) toast('生词里已经有了');
    else {
      words.unshift({ word, bookTitle, at: Date.now() });
      localStorage.setItem('jingpaiWords', JSON.stringify(words));
      toast('已收藏到生词');
    }
    hideSelMenu();
  } else if (act === 'read') {
    hideSelMenu();
    speakText(text);
  }
}

/* ---------- 朗读（Web Speech 系统语音，不挑发音人，语速默认跟随系统=1） ---------- */
const tts = { state: 'idle', sentences: [], idx: 0, chapterSection: -1, tab: 'focus', timerMin: 0, timerEnd: 0, timerId: 0, timerTick: 0 };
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
/* 朗读界面（照 Reeden 参考）：阅读页当前句下划线高亮 + 左下悬浮迷你播放器
   （圆形封面/暂停/关闭，点封面进全屏）；全屏专注页封面取色背景、专注/文稿分段，
   原文回阅读页，语速可调，定时关闭，上下句，文稿跟读高亮。
   多角色/发音人按用户规矩不做：声音只用系统默认。 */
const TICONS = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5Z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/></svg>',
  prev: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2.4v14H6Z"/><path d="M20 5.5v13L9.5 12Z"/></svg>',
  next: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M15.6 5H18v14h-2.4Z"/><path d="M4 5.5v13L14.5 12Z"/></svg>',
  toc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/></svg>',
  timer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="13" r="7.5"/><path d="M12 9.5V13l2.5 1.6M9.5 2.8h5"/></svg>',
  chevD: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 9 7 7 7-7"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/></svg>',
};
const ttsCoverUrl = () => currentBook?.coverUrl || '';
let ttsBgCache = { url: '', color: '' };
async function ttsBgColor() {
  const url = ttsCoverUrl();
  if (!url) return '#3a3f4a';
  if (ttsBgCache.url === url) return ttsBgCache.color;
  try {
    const img = new Image(); img.src = url; await img.decode();
    const c = document.createElement('canvas'); c.width = 24; c.height = 32;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0, 24, 32);
    const d = g.getImageData(0, 0, 24, 32).data;
    let r = 0, gg = 0, b = 0, w = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [R, G, B] = [d[i], d[i + 1], d[i + 2]];
      const weight = 0.25 + (Math.max(R, G, B) - Math.min(R, G, B)) / 255;
      r += R * weight; gg += G * weight; b += B * weight; w += weight;
    }
    // 提饱和再压暗，作专注页背景（参考图深红底）
    let [R, G, B] = [r / w, gg / w, b / w];
    const gray = 0.299 * R + 0.587 * G + 0.114 * B;
    const f = v => Math.max(0, Math.min(255, Math.round((gray + (v - gray) * 1.5) * 0.62)));
    ttsBgCache = { url, color: `rgb(${f(R)},${f(G)},${f(B)})` };
  } catch { ttsBgCache = { url, color: '#3a3f4a' }; }
  return ttsBgCache.color;
}
function loadTtsSentences() {
  if (!reader) return false;
  if (tts.chapterSection !== reader.sectionIndex || !tts.sentences.length) {
    tts.sentences = reader.chapterSentences();
    tts.chapterSection = reader.sectionIndex;
    tts.idx = Math.min(tts.idx, Math.max(0, tts.sentences.length - 1));
  }
  return tts.sentences.length > 0;
}
function ensureTtsMini() {
  let mini = document.querySelector('.tts-mini');
  if (mini) return mini;
  mini = document.createElement('div');
  mini.className = 'tts-mini';
  mini.innerHTML = `
    <button class="tts-mini-cover" id="ttsMiniOpen" aria-label="打开朗读页">${ttsCoverUrl() ? `<img src="${ttsCoverUrl()}" alt="">` : esc((bookTitle || '书').slice(0, 1))}</button>
    <button class="tts-mini-btn" id="ttsMiniPlay" aria-label="播放/暂停">${TICONS.pause}</button>
    <button class="tts-mini-btn small" id="ttsMiniClose" aria-label="关闭朗读">${TICONS.close}</button>`;
  document.body.appendChild(mini);
  mini.querySelector('#ttsMiniOpen').onclick = () => openTtsFull(tts.tab || 'focus');
  mini.querySelector('#ttsMiniPlay').onclick = toggleTtsPlay;
  mini.querySelector('#ttsMiniClose').onclick = () => { stopTts(); };
  return mini;
}
function toggleTtsPlay() {
  if (tts.state === 'playing') pauseTts();
  else if (tts.state === 'paused') resumeTts();
  else startTts();
}
function toggleTtsPanel() {
  if (document.querySelector('.tts-full')) { collapseTts(); return; }
  openTtsFull('focus');
}
function collapseTts() { // 收起/原文：回阅读页，朗读继续，迷你播放器悬浮
  document.querySelector('.tts-full')?.remove();
  updateTtsPanel();
}
function closeTtsAll() { stopTts(); document.querySelector('.tts-full')?.remove(); updateTtsPanel(); }
async function openTtsFull(tab = 'focus') {
  if (!reader) { toast('这种格式暂不支持朗读'); return; }
  toggleMenu(false);
  loadTtsSentences();
  tts.tab = tab;
  document.querySelector('.tts-full')?.remove();
  const el = document.createElement('div');
  el.className = 'tts-full tts-panel';
  const cover = ttsCoverUrl();
  el.innerHTML = `
    <div class="tts-full-top">
      <button class="tts-top-btn" id="ttsCollapse" aria-label="收起">${TICONS.chevD}</button>
      <div class="tts-seg">
        <button data-ttab="focus" class="${tab === 'focus' ? 'on' : ''}">专注</button>
        <button data-ttab="script" class="${tab === 'script' ? 'on' : ''}">文稿</button>
      </div>
      <button class="tts-top-btn" id="ttsStop" aria-label="关闭朗读">${TICONS.close}</button>
    </div>
    <div class="tts-focus" ${tab !== 'focus' ? 'hidden' : ''}>
      <div class="tts-cover">${cover ? `<img src="${cover}" alt="">` : `<span>${esc(bookTitle || '书')}</span>`}</div>
      <div class="tts-book">${esc(bookTitle || '')}</div>
      <div class="tts-chapter" id="ttsTitle">${esc(loc?.chapterTitle || '')}</div>
      <div class="tts-sentence" id="ttsSentence">${esc(tts.sentences[tts.idx] || '点播放从本章开头读')}</div>
    </div>
    <div class="tts-script" ${tab !== 'script' ? 'hidden' : ''}>
      ${tts.sentences.map((s, i) => `<p data-tsent="${i}" class="${i === tts.idx ? 'on' : ''}">${esc(s)}</p>`).join('') || '<p>本章没有可读的文字</p>'}
    </div>
    <div class="tts-opts">
      <button id="ttsOriginal">原文</button>
      <button id="ttsRateBtn">语速 ${(settings.ttsRate || 1).toFixed(1)}x</button>
      <button id="ttsVoiceBtn">声音</button>
      <button id="ttsSetBtn">${TICONS.gear}<span>设置</span></button>
    </div>
    <div class="tts-progress">
      <div class="tts-bar"><i id="ttsBarFill"></i></div>
      <div class="tts-progress-text" id="ttsProgressText"></div>
    </div>
    <div class="tts-bottom">
      <button class="tts-bot-btn" id="ttsTocBtn">${TICONS.toc}<span>目录</span></button>
      <button class="tts-bot-btn big" id="ttsPrev" aria-label="上一句">${TICONS.prev}</button>
      <button class="tts-play-main" id="ttsPlay" aria-label="播放/暂停">${tts.state === 'playing' ? TICONS.pause : TICONS.play}</button>
      <button class="tts-bot-btn big" id="ttsNext" aria-label="下一句">${TICONS.next}</button>
      <button class="tts-bot-btn" id="ttsTimerBtn">${TICONS.timer}<span id="ttsTimerLabel">定时</span></button>
    </div>
    <div class="tts-sheet" id="ttsSheet" hidden></div>`;
  document.body.appendChild(el);
  el.style.background = `linear-gradient(180deg, ${await ttsBgColor()} 0%, #17181c 88%)`;
  el.querySelector('#ttsCollapse').onclick = collapseTts;
  el.querySelector('#ttsStop').onclick = closeTtsAll;
  el.querySelector('#ttsOriginal').onclick = collapseTts;
  el.querySelectorAll('[data-ttab]').forEach(b => b.onclick = () => openTtsFull(b.dataset.ttab));
  el.querySelector('#ttsPlay').onclick = toggleTtsPlay;
  el.querySelector('#ttsPrev').onclick = () => jumpSentence(-1);
  el.querySelector('#ttsNext').onclick = () => jumpSentence(1);
  el.querySelector('#ttsTocBtn').onclick = () => { collapseTts(); showToc('toc'); };
  el.querySelector('#ttsRateBtn').onclick = () => showTtsSheet('rate');
  el.querySelector('#ttsSetBtn').onclick = () => showTtsSheet('rate');
  el.querySelector('#ttsVoiceBtn').onclick = () => showTtsSheet('voice');
  el.querySelector('#ttsTimerBtn').onclick = () => showTtsSheet('timer');
  el.querySelectorAll('[data-tsent]').forEach(p => p.onclick = () => {
    tts.idx = Number(p.dataset.tsent);
    tts.state = 'playing';
    speakCurrent();
  });
  updateTtsPanel();
  el.querySelector('.tts-script p.on')?.scrollIntoView({ block: 'center' });
}
function showTtsSheet(kind) {
  const sheet = $('#ttsSheet');
  if (!sheet) return;
  if (!sheet.hidden && sheet.dataset.kind === kind) { sheet.hidden = true; return; }
  sheet.dataset.kind = kind;
  sheet.hidden = false;
  if (kind === 'rate') {
    sheet.innerHTML = `<div class="tts-sheet-row"><span>语速</span>
      <input type="range" id="ttsRate" min="0.5" max="2" step="0.1" value="${settings.ttsRate || 1}">
      <b id="ttsRateVal">${(settings.ttsRate || 1).toFixed(1)}x</b></div>
      <div class="tts-sheet-note">声音用系统默认发音人，跟随手机朗读设置</div>`;
    sheet.querySelector('#ttsRate').oninput = e => {
      settings.ttsRate = Number(e.target.value);
      $('#ttsRateVal').textContent = settings.ttsRate.toFixed(1) + 'x';
      const btn = $('#ttsRateBtn'); if (btn) btn.textContent = `语速 ${settings.ttsRate.toFixed(1)}x`;
      persistSettings();
      if (tts.state === 'playing') speakCurrent(); // 新语速重读当前句
    };
  } else if (kind === 'voice') {
    sheet.innerHTML = `<div class="tts-sheet-note big">声音：系统默认发音人<br>在手机系统设置里换朗读引擎/发音人，这里自动跟随</div>`;
  } else {
    const mins = [0, 5, 10, 15, 30, 60];
    sheet.innerHTML = `<div class="tts-timer-opts">${mins.map(m =>
      `<button data-timer="${m}" class="${(tts.timerMin || 0) === m ? 'on' : ''}">${m ? m + '分钟' : '不定时'}</button>`).join('')}</div>`;
    sheet.querySelectorAll('[data-timer]').forEach(b => b.onclick = () => {
      setTtsTimer(Number(b.dataset.timer));
      sheet.hidden = true;
    });
  }
}
function setTtsTimer(min) {
  clearTimeout(tts.timerId); clearInterval(tts.timerTick);
  tts.timerMin = min;
  tts.timerEnd = min ? Date.now() + min * 60000 : 0;
  if (min) {
    tts.timerId = setTimeout(() => { toast('定时到，朗读已停止'); stopTts(); }, min * 60000);
    tts.timerTick = setInterval(updateTtsPanel, 1000);
    toast(`${min} 分钟后停止朗读`);
  } else toast('已取消定时');
  updateTtsPanel();
}
function updateTtsPanel() {
  const playing = tts.state === 'playing';
  const play = $('#ttsPlay');
  if (play) play.innerHTML = playing ? TICONS.pause : TICONS.play;
  const sent = $('#ttsSentence');
  if (sent) sent.textContent = tts.sentences[tts.idx] || '点播放从本章开头读';
  const title = $('#ttsTitle');
  if (title) title.textContent = loc?.chapterTitle || '';
  const total = tts.sentences.length;
  const fill = $('#ttsBarFill');
  if (fill) fill.style.width = total ? `${Math.round((tts.idx + (playing ? 0.5 : 0)) / total * 100)}%` : '0%';
  const pt = $('#ttsProgressText');
  if (pt) pt.textContent = total ? `第 ${Math.min(tts.idx + 1, total)} / ${total} 句` : '';
  const tl = $('#ttsTimerLabel');
  if (tl) {
    if (tts.timerEnd && tts.timerEnd > Date.now()) {
      const s = Math.ceil((tts.timerEnd - Date.now()) / 1000);
      tl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    } else tl.textContent = '定时';
  }
  document.querySelectorAll('.tts-script p[data-tsent]').forEach(p => {
    const on = Number(p.dataset.tsent) === tts.idx;
    if (on && !p.classList.contains('on')) p.scrollIntoView({ block: 'center', behavior: 'smooth' });
    p.classList.toggle('on', on);
  });
  // 迷你播放器：朗读中且全屏页没开时悬浮在阅读页左下
  const showMini = tts.state !== 'idle' && !document.querySelector('.tts-full');
  const mini = showMini ? ensureTtsMini() : document.querySelector('.tts-mini');
  if (mini) {
    mini.style.display = showMini ? 'flex' : 'none';
    const mp = mini.querySelector('#ttsMiniPlay');
    if (mp) mp.innerHTML = playing ? TICONS.pause : TICONS.play;
  }
}
function startTts() {
  if (!isNative() && !window.speechSynthesis) { toast('这台设备不支持朗读'); return; }
  if (!loadTtsSentences()) { toast('本章没有可读的文字'); return; }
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
  clearTimeout(tts.timerId); clearInterval(tts.timerTick); tts.timerMin = 0; tts.timerEnd = 0;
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

/* 设置面板（照 Reeden 参考图）：底部大面板，亮度/字号/间距大滑杆，
   字体/排版入口，阅读主题色卡横排，翻页方式+更多设置；子页收现有功能不丢 */
let setTab = 'main';
const READER_THEMES = [
  { bg: '#e8f0e4', name: '淡绿' }, { bg: '#f7ead0', name: '淡黄' },
  { bg: '#ffffff', name: '纯白' }, { bg: '#ececea', name: '纸白' },
  { bg: '#f9e8e4', name: '淡粉' }, { bg: '#f3e8d8', name: '暖纸' },
  { bg: '#2b2b2b', name: '深色' },
];
const ANIM_NAMES = { simulation: '经典仿真', slide: '滑动', cover: '覆盖', none: '无动画' };
const thumbLeft = pct => `calc(24px + (100% - 48px) * ${pct / 100})`; // 圆钮不溢出滑杆两端
function bigSlider(id, left, right, min, max, step, value, thumbText) {
  const pct = (value - min) / (max - min) * 100;
  return `<div class="big-slider" id="${id}Wrap">
    <span class="bs-left">${left}</span>
    <input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}">
    <span class="bs-thumb" id="${id}Thumb" style="left:${thumbLeft(pct)}">${thumbText}</span>
    <span class="bs-right">${right}</span>
  </div>`;
}
function bindBigSlider(id, fmt, onInput) {
  const input = document.querySelector('#' + id);
  const thumb = document.querySelector('#' + id + 'Thumb');
  const sync = () => {
    const pct = (input.value - input.min) / (input.max - input.min) * 100;
    thumb.style.left = thumbLeft(pct);
    thumb.textContent = fmt(Number(input.value));
  };
  input.oninput = () => { sync(); onInput(Number(input.value)); };
  sync();
}
function showSettings(tab = 'main') {
  if (tab === 'theme') tab = 'main';
  setTab = tab;
  document.querySelector('.set-wrap')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'set-wrap'; wrap.id = 'setWrap';
  wrap.innerHTML = `<div class="set-panel">
    ${tab !== 'main' ? `<div class="set-sub-head">
      <button id="setBack" aria-label="返回">←</button>
      <b>${{ font: '字体', layout: '排版', anim: '翻页方式', more: '更多设置' }[tab] || ''}</b>
      <span></span></div>` : ''}
    <div class="set-body" id="setBody"></div>
  </div>`;
  document.body.appendChild(wrap);
  wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
  const back = wrap.querySelector('#setBack');
  if (back) back.onclick = () => showSettings('main');
  ({ main: renderSetMain, layout: renderLayoutTab, font: renderFontTab,
     anim: renderAnimTab, more: renderMoreTab })[tab]();
}
function renderSetMain() {
  $('#setBody').innerHTML = `
    ${bigSlider('sBright', '暗', '', 0.3, 1, 0.01, settings.brightness, Math.round(settings.brightness * 100))}
    <div class="set-slider-row">
      ${bigSlider('sFsMain', '小', '大', 15, 27, 0.2, settings.fs, settings.fs.toFixed(1))}
      <button class="set-entry" id="goFont">字体 <span>›</span></button>
    </div>
    <div class="set-slider-row">
      ${bigSlider('sLhMain', '紧', '松', 26, 46, 1, settings.lhPx, '间距')}
      <button class="set-entry" id="goLayout">排版 <span>›</span></button>
    </div>
    <div class="set-theme-head">
      <div><b>阅读主题</b><p>当前为${settings.night ? '夜间' : '白昼'}模式</p></div>
    </div>
    <div class="theme-cards">${READER_THEMES.map(t => `
      <button class="theme-card ${settings.bg === t.bg ? 'on' : ''}" data-bg="${t.bg}"
        style="background:${t.bg};color:${isDark(t.bg) ? '#ddd' : '#333'}">${t.name}
        ${settings.bg === t.bg ? '<i>✓</i>' : ''}</button>`).join('')}
    </div>
    <div class="set-two">
      <button class="set-big-entry" id="goAnim">${ANIM_NAMES[settings.pageAnim] || '经典仿真'} <span>›</span></button>
      <button class="set-big-entry" id="goMore">更多设置 <span>›</span></button>
    </div>`;
  bindBigSlider('sBright', v => Math.round(v * 100), v => {
    settings.brightness = v; persistSettings(); applyBrightness();
  });
  bindBigSlider('sFsMain', v => v.toFixed(1), v => {
    settings.fs = v; settings.original = false; applySoon();
  });
  bindBigSlider('sLhMain', () => '间距', v => {
    settings.lhPx = v; settings.original = false; applySoon();
  });
  $('#goFont').onclick = () => showSettings('font');
  $('#goLayout').onclick = () => showSettings('layout');
  $('#goAnim').onclick = () => showSettings('anim');
  $('#goMore').onclick = () => showSettings('more');
  document.querySelectorAll('.theme-card').forEach(b => b.onclick = async () => {
    settings.bg = b.dataset.bg;
    settings.night = isDark(settings.bg);
    if (!settings.night) settings.prevBg = settings.bg;
    await applySettings(true);
    renderSetMain();
  });
}
function renderAnimTab() {
  $('#setBody').innerHTML = `
    <div class="set-row"><span class="lab">模式</span>
      <button class="chip ${settings.mode === 'paginated' ? 'on' : ''}" data-mode="paginated">分页</button>
      <button class="chip ${settings.mode === 'scroll' ? 'on' : ''}" data-mode="scroll">滚动</button></div>
    ${Object.entries(ANIM_NAMES).map(([k, n]) => `
      <button class="set-list-item ${settings.pageAnim === k ? 'on' : ''}" data-anim="${k}">${n}
        ${settings.pageAnim === k ? '<span>✓</span>' : ''}</button>`).join('')}`;
  document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
    settings.mode = b.dataset.mode;
    document.querySelectorAll('[data-mode]').forEach(x => x.classList.toggle('on', x === b));
    applySettings(true);
  });
  document.querySelectorAll('[data-anim]').forEach(b => b.onclick = () => {
    settings.pageAnim = b.dataset.anim;
    persistSettings();
    reader?.setPageAnim(settings.pageAnim);
    renderAnimTab();
  });
}
function renderMoreTab() {
  $('#setBody').innerHTML = `
    <div class="set-row"><span class="lab" style="width:auto">夜间模式</span>
      <button class="switch ${settings.night ? 'on' : ''}" id="sNight" aria-label="夜间模式"></button></div>
    <div class="set-row"><span class="lab" style="width:auto">自动翻页</span>
      <button class="switch ${settings.autoPage ? 'on' : ''}" id="sAuto" aria-label="自动翻页"></button></div>
    ${sliderRow('sAutoSec', '间隔', 5, 60, 1, settings.autoSec, v => v + '秒')}
    <div class="set-row"><span class="lab" style="width:auto">音量键翻页</span>
      <button class="switch ${settings.volumeKeys ? 'on' : ''}" id="sVolume" aria-label="音量键翻页"></button></div>
    <div class="set-row"><span class="lab" style="width:auto">屏幕常亮</span>
      <button class="switch ${settings.keepAwake ? 'on' : ''}" id="sAwake" aria-label="屏幕常亮"></button></div>`;
  $('#sNight').onclick = async () => { await toggleNight(); renderMoreTab(); };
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
    persistSettings(); syncVolumeKeys();
  };
  $('#sAwake').onclick = async () => {
    const want = !settings.keepAwake;
    const okAwake = await applyKeepAwake(want);
    settings.keepAwake = want && okAwake;
    $('#sAwake').classList.toggle('on', settings.keepAwake);
    persistSettings();
  };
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
  $('#app').innerHTML = readerChromeHtml();
  bindReaderChrome({
    onSeek: f => { if (textReader) gotoTextChapter(Math.floor(f * textReader.chapters.length)); },
    onPrevCh: () => gotoTextChapter(textReader.chapter - 1),
    onNextCh: () => gotoTextChapter(textReader.chapter + 1),
    onBookmark: () => addTextBookmark(),
    onSearch: showTextSearch,
  });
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
  $('#rHeader').textContent = t.format === 'txt' ? (ch?.title || '') : '';
  $('#reader').classList.toggle('hide-header', t.format !== 'txt' || !ch?.title);
  $('#rPage').textContent = t.format === 'pdf' ? `${t.chapter + 1} / ${t.chapters.length}` : `${Math.round(frac * 100)}%`;
  if (document.activeElement !== $('#rSeek')) {
    $('#rSeek').value = Math.round(frac * 1000); $('#rSeek').style.setProperty('--fill', (frac * 100) + '%');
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
function showTextSearch() {
  if (!textReader || textReader.format !== 'txt') { toast('PDF 暂不支持全文搜索'); return; }
  toggleMenu(false);
  document.querySelector('.search-wrap')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'search-wrap';
  wrap.innerHTML = `<div class="search-sheet">
    <div class="search-bar"><input id="searchInput" placeholder="搜全书…" enterkeyhint="search">
      <button class="chip on" id="searchGo">搜索</button>
      <button class="icon-btn" id="searchClose">✕</button></div>
    <div class="search-status" id="searchStatus">输入关键词搜全书，点结果跳转</div>
    <div class="search-results" id="searchResults"></div></div>`;
  document.body.appendChild(wrap);
  const input = $('#searchInput');
  const run = () => {
    const q = input.value.trim();
    if (!q) return;
    const text = textReader.rawText || '';
    const hits = [];
    let i = text.indexOf(q);
    while (i >= 0 && hits.length < 100) {
      // 定位所在章：按章节标题在原文中的顺序近似（章数与标题匹配）
      hits.push(i);
      i = text.indexOf(q, i + q.length);
    }
    $('#searchStatus').textContent = hits.length ? `找到 ${hits.length} 处${hits.length >= 100 ? '（只显示前 100 处）' : ''}` : '没找到';
    $('#searchResults').innerHTML = hits.map(pos => {
      const ctxText = text.slice(Math.max(0, pos - 24), pos + q.length + 36).replace(/\s+/g, ' ');
      return `<button class="search-item" data-pos="${pos}"><span class="si-ctx">${esc(ctxText)}</span></button>`;
    }).join('');
    document.querySelectorAll('[data-pos]').forEach(b => b.onclick = async () => {
      const pos = Number(b.dataset.pos);
      // 按字数比例估所在章
      const ch = Math.min(textReader.chapters.length - 1,
        Math.floor(pos / Math.max(1, text.length) * textReader.chapters.length));
      wrap.remove();
      await gotoTextChapter(ch);
    });
  };
  $('#searchGo').onclick = run;
  input.onkeydown = e => { if (e.key === 'Enter') run(); };
  $('#searchClose').onclick = () => wrap.remove();
  wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
  setTimeout(() => input.focus(), 60);
}
async function openTextBook(buffer, book, format, targetSection = null) {
  currentBook = { id: book.id, title: book.title, format, author: book.author, description: book.description,
    category: book.top === '待确认' ? '待确认' : `${book.top} / ${book.sub}`, size: book._fileSize, coverUrl: book._coverUrl };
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
      textReader = { format, chapter: targetSection ?? saved?.chapter ?? 0, totalChars: text.length, rawText: text,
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
      textReader = { format, chapter: targetSection ?? saved?.chapter ?? 0, pdfDoc: doc,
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
  $('#rBody').onscroll = () => {
    updateTextChrome();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveTextProgress, 900);
  };
  await gotoTextChapter(textReader.chapter, targetSection == null ? (saved?.scroll || 0) : 0);
}

/* ---------- 启动：书架为家；?open=private 为本地样本直开（自动化回归用） ---------- */
shelf = createShelf({
  root: $('#app'),
  toast,
  settings,
  persistSettings,
  appVersion: APP_VERSION,
  applyAppearance,
  startTtsAfterOpen: id => { pendingTtsBookId = id; },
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
  async openReader(book, meta, blob, targetSection = null) {
    const buffer = await blob.arrayBuffer();
    if (meta.format === 'epub') openBook(buffer, book.title, { bookId: book.id, format: 'epub', targetSection,
      bookInfo: { author: book.author, description: book.description,
        category: book.top === '待确认' ? '待确认' : `${book.top} / ${book.sub}`,
        size: meta.size, coverUrl: book._coverUrl } });
    else openTextBook(buffer, book, meta.format, targetSection);
  },
});
(async () => {
  applyAppearance();
  if (isNative()) { nativeImmersive(false); onBackButton(() => handleBack()); } // 主页不沉浸，进阅读页才开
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
  shelf.init().catch(e => {
    // 启动失败兜底：给重试入口，不白屏、不误报没书
    console.error('书架初始化失败', e);
    const app = $('#app');
    if (app && !app.innerHTML.trim()) {
      app.innerHTML = `<div class="shelf home-page"><div class="shelf-scroll">
        <div class="shelf-empty"><h1>打开失败</h1>
        <p>书还在，只是这次没打开。<br>点重试，或关掉 App 重新打开。</p>
        <button class="primary-btn" onclick="location.reload()">重试</button></div></div></div>`;
    }
  });
})();

// 供本地自动化测试读取状态（不影响正常使用）
window.__jingpai = {
  get reader() { return reader; }, get loc() { return loc; }, settings, toggleMenu, showSettings,
  get bookData() { return bookData; }, get tts() { return tts; },
  showToc, showSearch, addBookmark, toggleTtsPanel, startTts, stopTts, scheduleAuto,
  get shelf() { return shelf; }, get currentBook() { return currentBook; },
  get textReader() { return textReader; }, showShelf, handleBack,
};
