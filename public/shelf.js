// 书架 + 本地导入：安卓 App 内只引用原文件（SAF 持久授权，不复制本体、不占双份空间），
// 书记录存 Uri/相对路径/大小/修改时间/抽样指纹；旧版复制进 App 的书继续可读，
// 重新导入匹配上后转引用再删副本。网页原型无持久文件授权，文件存 IndexedDB。
// 刷新后书架/进度/书签笔记都还在。
// 分类体系与导入解析复用云端书库已实测逻辑（classify.js 同源副本；epub 读 OPF、
// txt 解析文件名、pdf 用 PDF.js 取首页封面）。600 本量级：元数据与文件分仓，
// 封面懒加载、列表分页渲染，导入逐本解析带进度、单本失败不中断整批。
import { CATEGORIES, classifyBook, parseFilename, normKey, pinyinInitials } from './classify.js';
import { isNative, pickBooks, nativeReadRange, nativeRefBlob, nativeCheckRefs, nativeFileBlob, deleteNativeFile, cleanupOrphans, onImportProgress, nativeSaveTextFile } from './native.js';
import { fixFontBlob } from './font-fix.js';

const esc = s => String(s ?? '').replace(/[&<>\"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = n => n > 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n > 1e3 ? (n / 1e3).toFixed(0) + ' KB' : (n || 0) + ' B';
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const PAGE_SIZE = 48;

/* ---------- IndexedDB ---------- */
let dbPromise = null;
function openDb() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('jingpai-library', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('books', { keyPath: 'id' });
      db.createObjectStore('covers');                    // bookId -> Blob（懒加载）
      db.createObjectStore('fileMeta', { keyPath: 'id' }); // 不含文件本体，列举不载入大文件
      db.createObjectStore('fileData');                  // fileId -> Blob
      db.createObjectStore('kv');                        // 自备字体等
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function idb(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
const idbAll = store => idb(store, 'readonly', s => s.getAll());
const idbGet = (store, key) => idb(store, 'readonly', s => s.get(key));
const idbPut = (store, val, key) => idb(store, 'readwrite', s => key === undefined ? s.put(val) : s.put(val, key));
const idbDel = (store, key) => idb(store, 'readwrite', s => s.delete(key));
// 书记录入库剥运行时字段：_coverUrl 是 blob: 临时地址，存进库重启后失效→封面破图
const saveBook = book => {
  const { _coverUrl, _fileSize, ...rest } = book;
  return idbPut('books', rest);
};

function pinyinOf(text) {
  try {
    if (window.pinyinPro?.pinyin) return window.pinyinPro.pinyin(text, { pattern: 'first', toneType: 'none' }).replace(/\s+/g, '');
  } catch {}
  return pinyinInitials(text);
}

/* ---------- 导入解析（复用云端书库逻辑） ---------- */
// ZIP 区间读：只读尾部中央目录 + 需要的条目（OPF/封面），不整本读入。
// readRange(offset, length) -> ArrayBuffer；引用文件走原生区间读，网页 File 走 slice。
async function zipReader(size, readRange) {
  const tailLen = Math.min(size, 66000 + 22);
  const tail = await readRange(size - tailLen, tailLen);
  const dv = new DataView(tail);
  const u8 = new Uint8Array(tail);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 EPUB/ZIP');
  const count = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOff = dv.getUint32(eocd + 16, true);
  const cd = await readRange(cdOff, cdSize);
  const cdv = new DataView(cd);
  const cu8 = new Uint8Array(cd);
  const entries = new Map();
  const dec = new TextDecoder();
  let off = 0;
  for (let n = 0; n < count && off + 46 <= cd.byteLength; n++) {
    if (cdv.getUint32(off, true) !== 0x02014b50) break;
    const method = cdv.getUint16(off + 10, true);
    const compSize = cdv.getUint32(off + 20, true);
    const entrySize = cdv.getUint32(off + 24, true);
    const nameLen = cdv.getUint16(off + 28, true);
    const extraLen = cdv.getUint16(off + 30, true);
    const commentLen = cdv.getUint16(off + 32, true);
    const localOff = cdv.getUint32(off + 42, true);
    const name = dec.decode(cu8.subarray(off + 46, off + 46 + nameLen));
    entries.set(name, { method, compSize, size: entrySize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  async function read(name) {
    const e = entries.get(name);
    if (!e) return null;
    const head = await readRange(e.localOff, 30);
    const hdv = new DataView(head);
    const nameLen = hdv.getUint16(26, true);
    const extraLen = hdv.getUint16(28, true);
    const start = e.localOff + 30 + nameLen + extraLen;
    const comp = new Uint8Array(await readRange(start, e.compSize));
    if (e.method === 0) return comp.slice().buffer;
    const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(stream).arrayBuffer();
  }
  return { entries, read };
}
async function unzipEntries(buf) {
  return zipReader(buf.byteLength, async (off, len) => buf.slice(off, off + len));
}
const xmlText = (doc, tag) => doc.getElementsByTagName(tag)[0]?.textContent?.trim() || '';
function resolvePath(base, href) {
  href = decodeURIComponent(href.split('#')[0]);
  const parts = (base ? base.split('/').slice(0, -1) : []).concat(href.split('/'));
  const out = [];
  for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
  return out.join('/');
}
// 封面缩成小图再存，600 本封面不占大空间、列表加载快
async function thumbBlob(blob, maxW = 400) {
  try {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, maxW / bmp.width);
    if (scale >= 1 && blob.size < 300_000) return blob;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.82)) || blob;
  } catch { return blob.size < 1_500_000 ? blob : null; }
}
async function parseEpub(file, zip) {
  const dec = new TextDecoder();
  const containerBuf = await zip.read('META-INF/container.xml');
  if (!containerBuf) throw new Error('EPUB 里找不到 container.xml');
  const opfPath = dec.decode(containerBuf).match(/full-path="([^"]+)"/)?.[1];
  if (!opfPath) throw new Error('EPUB 里找不到 OPF');
  const opfBuf = await zip.read(opfPath);
  if (!opfBuf) throw new Error('EPUB 的 OPF 读不出来');
  const opf = new DOMParser().parseFromString(dec.decode(opfBuf), 'application/xml');
  const fromName = parseFilename(file.name);
  const title = xmlText(opf, 'dc:title') || fromName.title;
  const author = xmlText(opf, 'dc:creator') || fromName.author;
  const description = xmlText(opf, 'dc:description').replace(/<[^>]+>/g, '');
  const subjects = [...opf.getElementsByTagName('dc:subject')].map(e => e.textContent.trim()).filter(Boolean);
  const manifest = {};
  for (const item of opf.getElementsByTagName('item')) {
    manifest[item.getAttribute('id')] = { href: item.getAttribute('href'), type: item.getAttribute('media-type'), props: item.getAttribute('properties') || '' };
  }
  let coverId = null;
  for (const meta of opf.getElementsByTagName('meta')) if (meta.getAttribute('name') === 'cover') coverId = meta.getAttribute('content');
  if (!coverId) coverId = Object.keys(manifest).find(id => manifest[id].props.includes('cover-image') || /cover/i.test(id) && manifest[id].type?.startsWith('image/'));
  let coverBlob = null;
  if (coverId && manifest[coverId]) {
    const imgBuf = await zip.read(resolvePath(opfPath, manifest[coverId].href));
    if (imgBuf) coverBlob = await thumbBlob(new Blob([imgBuf], { type: manifest[coverId].type || 'image/jpeg' }));
  }
  return { title, author, description, subjects, coverBlob };
}
let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('./vendor/pdf.min.mjs').then(m => {
      m.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
      return m;
    });
  }
  return pdfjsPromise;
}
async function parsePdf(file, buf) {
  const fromName = parseFilename(file.name);
  let title = fromName.title, author = fromName.author, coverBlob = null, pages = 0;
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({ data: buf.slice(0) }).promise;
  pages = doc.numPages;
  const meta = await doc.getMetadata().catch(() => null);
  if (meta?.info?.Title) title = meta.info.Title;
  if (meta?.info?.Author) author = meta.info.Author;
  const page = await doc.getPage(1);
  const vp = page.getViewport({ scale: 0.6 });
  const canvas = document.createElement('canvas');
  canvas.width = vp.width; canvas.height = vp.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  coverBlob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.82));
  await doc.destroy().catch(() => {});
  return { title, author, description: '', subjects: [], coverBlob, pages };
}
// 抽样指纹：大小 + 头/中/尾各 64KB 的 SHA-256。600 本约 10GB 不全量读，
// 每本只读约 192KB；改名副本内容相同仍能去重。取舍：极小概率抽样外内容不同
// 却同大小同抽样会被误判重复，精排书实际不会撞；真撞了改文件名大小也救不了，
// 需手动删旧记录再导入（预览里会明说重复跳过）。
async function fingerprintOf(size, readRange) {
  try {
    const CH = 65536;
    const starts = [...new Set([0, Math.max(0, Math.floor(size / 2 - CH / 2)), Math.max(0, size - CH)])];
    const parts = [new TextEncoder().encode(String(size) + ':')];
    for (const st of starts) parts.push(new Uint8Array(await readRange(st, Math.min(CH, size - st))));
    const total = parts.reduce((a, x) => a + x.length, 0);
    const buf = new Uint8Array(total);
    let o = 0;
    for (const x of parts) { buf.set(x, o); o += x.length; }
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
  } catch { return ''; }
}

/* ---------- 书架 ---------- */
export function createShelf(ctx) {
  // ctx: { root, toast, openReader(book, fileMeta, blob), settings, persistSettings,
  //        setCustomFont(file, name), clearCustomFont(), fontName() }
  const root = ctx.root;
  let books = [];       // 元数据（不含封面/文件本体）
  let fileMetas = [];
  let view = { name: 'home' };
  let navStack = [];       // 返回栈：详情/搜索/统计子页按进来处返回
  let readerOrigin = null; // 进阅读前的页面，阅读返回回这里
  let importItems = [];
  let importSummary = null;
  let coverUrls = new Map();
  let coverObserver = null;
  const listState = { sort: 'recent', format: '', status: '', mode: localStorage.getItem('shelfViewMode') || 'grid', shown: PAGE_SIZE };
  // 书架页分类筛选（顶部「全部⌄」下拉切换）
  const shelfFilter = { top: '', sub: '' };
  let heroIndex = 0;
  const colorCache = new Map();

  const filesOf = bookId => fileMetas.filter(f => f.bookId === bookId)
    .sort((a, b) => ({ epub: 0, txt: 1, pdf: 2 }[a.format] - { epub: 0, txt: 1, pdf: 2 }[b.format]) || b.addedAt - a.addedAt);
  // 文件来源：ref=引用原文件（不占 App 空间）/ copy=旧版复制进 App / web=网页本地
  const sourceOf = f => f?.source || (f?.refUri ? 'ref' : f?.nativePath ? 'copy' : 'web');
  const sourceLabel = f => sourceOf(f) === 'ref' ? '引用原文件'
    : sourceOf(f) === 'copy' ? 'App 内副本（旧版）' : '网页本地';
  const bookMissing = b => filesOf(b.id).some(f => sourceOf(f) === 'ref' && f.missing);
  async function fileBlob(meta) {
    if (sourceOf(meta) === 'ref') return nativeRefBlob(meta.refUri, meta.name);
    if (sourceOf(meta) === 'copy') return nativeFileBlob(meta.nativePath);
    return idbGet('fileData', meta.id);
  }
  async function markMissing(meta, missing) {
    if (!!meta.missing === !!missing) return;
    meta.missing = !!missing;
    await idbPut('fileMeta', meta).catch(() => {});
  }
  // 批量查引用原文件还在不在；书不消失，只标丢失等重新关联
  async function checkMissingRefs() {
    if (!isNative()) return [];
    const refs = fileMetas.filter(f => sourceOf(f) === 'ref' && f.refUri);
    if (!refs.length) return [];
    let missing = [];
    try { missing = await nativeCheckRefs(refs.map(f => f.refUri)); }
    catch { return []; }
    const missSet = new Set(missing);
    let changed = false;
    for (const f of refs) {
      if (!!f.missing !== missSet.has(f.refUri)) { await markMissing(f, missSet.has(f.refUri)); changed = true; }
    }
    if (changed && ['home', 'shelf', 'detail'].includes(view.name)) show(view, { replace: true });
    return missing;
  }
  // 重新关联：重选文件夹/文件，按文件名+大小（或相对路径）对上丢失的引用，
  // 进度/书签/笔记都在书记录里，关联成功直接恢复阅读。
  async function relinkMissing(book, meta, folder) {
    if (!isNative()) return ctx.toast('请在 App 内重新选择原文件');
    let picked;
    try { picked = await pickBooks(folder); }
    catch (e) { return ctx.toast('选择失败：' + (e.message || e)); }
    const cands = picked.files || [];
    if (!cands.length) return;
    const matchFor = m => cands.find(c => c.relativePath && m.relativePath && c.relativePath === m.relativePath && c.size === m.size)
      || cands.find(c => c.name === m.name && c.size === m.size)
      || cands.find(c => c.name === m.name);
    let fixed = 0;
    const targets = fileMetas.filter(f => sourceOf(f) === 'ref' && (f.missing || f.id === meta?.id));
    for (const m of targets) {
      const c = matchFor(m);
      if (!c) continue;
      m.refUri = c.uri; m.relativePath = c.relativePath || c.name;
      m.lastModified = c.lastModified || m.lastModified; m.size = c.size || m.size;
      m.missing = false;
      await idbPut('fileMeta', m);
      fixed++;
    }
    if (!fixed && !folder && cands.length === 1 && meta) {
      // 单选文件就是明确指定这本书的新位置，名字变了也认
      const c = cands[0];
      meta.source = 'ref'; meta.refUri = c.uri; meta.relativePath = c.relativePath || c.name;
      meta.name = c.name; meta.size = c.size || meta.size;
      meta.lastModified = c.lastModified || 0; meta.missing = false;
      delete meta.nativePath;
      await idbPut('fileMeta', meta);
      fixed = 1;
    }
    await reload();
    if (fixed) {
      ctx.toast(`已重新关联 ${fixed} 本，进度都在`);
      closeSheet();
      if (book) openBookFile(book, meta?.format);
      else show(view, { replace: true });
    } else {
      ctx.toast('没对上：选的文件夹里找不到同名同大小的书');
    }
  }
  function missingSheet(book, meta) {
    openSheet(`
      <div class="sheet-title">原文件找不到了</div>
      <p class="sheet-note">《${esc(book.title)}》引用的是原文件（${esc(meta.relativePath || meta.name)}），
      它可能被移动、删除，或授权失效了。书和进度、书签、笔记都还在，
      重新选一下原文件所在的文件夹就能恢复。</p>
      <button class="sheet-item" data-act="folder">重新选择文件夹</button>
      <button class="sheet-item" data-act="file">重新选择这个文件</button>
      <button class="sheet-item cancel" data-act="cancel">先不了</button>`, wrap => {
      wrap.querySelector('[data-act="folder"]').onclick = () => relinkMissing(book, meta, true);
      wrap.querySelector('[data-act="file"]').onclick = () => relinkMissing(book, meta, false);
      wrap.querySelector('[data-act="cancel"]').onclick = closeSheet;
    });
  }
  // 读过判定：lastReadAt / 进度更新时间 / 有进度 / 有阅读统计或笔记，任一算读过
  // （旧数据可能只有 progress 或统计，lastReadAt 没写上，不能把读过的书过滤掉）
  const readAtOf = b => {
    let t = Math.max(b.lastReadAt || 0, b.progress?.updatedAt || 0);
    if (!t) {
      let read = (b.progress?.percent || 0) > 0;
      if (!read) {
        try {
          const d = JSON.parse(localStorage.getItem(`jingpaiData:${b.id}`) || '{}');
          read = (d.stats?.totalSec || 0) > 0 || (d.stats?.pages || 0) > 0
            || (d.bookmarks?.length || 0) > 0 || (d.highlights?.length || 0) > 0;
        } catch {}
      }
      if (read) t = b.createdAt || 1;
    }
    return t;
  };
  const statusOf = b => {
    const p = b.progress?.percent || 0;
    return p >= 99 ? 'finished' : p > 0 || readAtOf(b) ? 'reading' : 'unread';
  };
  const catLabel = b => b.top === '待确认' ? '待确认' : `${b.top} / ${b.sub}`;

  async function reload() {
    [books, fileMetas] = await Promise.all([idbAll('books'), idbAll('fileMeta')]);
    for (const b of books) { delete b._coverUrl; delete b._fileSize; }
  }
  function observeCovers(scope) {
    coverObserver?.disconnect();
    coverObserver = new IntersectionObserver(entries => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        const img = en.target;
        coverObserver.unobserve(img);
        const id = img.dataset.cover;
        if (coverUrls.has(id)) { img.src = coverUrls.get(id); img.classList.add('loaded'); continue; }
        idbGet('covers', id).then(blob => {
          if (!blob) return;
          const url = URL.createObjectURL(blob);
          coverUrls.set(id, url);
          // 600 本封面 blob URL 不无限攒：超 160 张释放最旧的（已显示的图浏览器已解码，不破图）
          while (coverUrls.size > 160) {
            const [oldId, oldUrl] = coverUrls.entries().next().value;
            coverUrls.delete(oldId); URL.revokeObjectURL(oldUrl);
          }
          img.src = url; img.classList.add('loaded');
        }).catch(() => {});
      }
    }, { rootMargin: '240px' });
    scope.querySelectorAll('img[data-cover]').forEach(img => coverObserver.observe(img));
  }
  const coverHtml = (b, cls = '') => `<div class="cover ${cls}"><div class="ct">${esc(b.title)}</div>${
    b.hasCover ? `<img data-cover="${b.id}" alt="" loading="lazy">` : ''}<i class="spine"></i></div>`;
  // Reeden 式进度文案：未读过 / 0.26% / 已读完
  const progressText = b => {
    const p = b.progress?.percent || 0;
    if (p >= 99) return '已读完';
    if (p > 0) return (Math.round(p * 100) / 100).toFixed(2).replace(/\.?0+$/, '') + '%';
    return readAtOf(b) ? '0%' : '未读过';
  };
  const DOTS = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
  const bookCard = b => `
    <div class="book-card" data-book="${b.id}" role="button" tabindex="0">
      ${coverHtml(b)}
      <span class="bc-title">${esc(b.title)}</span>
      <span class="bc-foot"><span class="bc-progress">${progressText(b)}</span>${bookMissing(b) ? '<span class="bc-missing">原文件丢失</span>' : ''}</span>
    </div>`;
  const bookRow = b => `
    <div class="book-row" data-book="${b.id}" role="button" tabindex="0">
      ${coverHtml(b, 'small')}
      <span class="br-main"><span class="bc-title">${esc(b.title)}</span>
      <span class="bc-sub">${esc(b.author || '佚名')} · ${esc(catLabel(b))} · ${filesOf(b.id).map(f => f.format.toUpperCase()).join('/')}${bookMissing(b) ? ' · 原文件丢失' : ''}</span>
      ${b.progress?.percent ? `<span class="br-bar"><i style="width:${Math.min(100, b.progress.percent)}%"></i></span>` : ''}</span>
      <span class="bc-progress">${progressText(b)}</span>
    </div>`;
  const lastReadBook = () => books.filter(b => readAtOf(b))
    .sort((a, b) => readAtOf(b) - readAtOf(a))[0] || null;

  // 封面主色（首页背景动态取色）：采样封面缩图，取饱和像素加权平均，缓存本机
  async function coverColor(book) {
    if (!book?.hasCover) return null;
    if (colorCache.has(book.id)) return colorCache.get(book.id);
    const saved = localStorage.getItem('jingpaiCoverColor2:' + book.id);
    if (saved) { colorCache.set(book.id, saved); return saved; }
    try {
      const blob = await idbGet('covers', book.id);
      if (!blob) return null;
      const bmp = await createImageBitmap(blob);
      const c = document.createElement('canvas'); c.width = 24; c.height = 32;
      const g = c.getContext('2d'); g.drawImage(bmp, 0, 0, 24, 32);
      const d = g.getImageData(0, 0, 24, 32).data;
      let r = 0, gg = 0, bb = 0, w = 0;
      for (let i = 0; i < d.length; i += 4) {
        const [R, G, B] = [d[i], d[i + 1], d[i + 2]];
        const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
        const weight = 0.25 + (mx - mn) / 255; // 饱和色权重高，灰白少掺
        r += R * weight; gg += G * weight; bb += B * weight; w += weight;
      }
      // 提饱和：平均色容易发灰，绕灰度放大 1.45 倍让背景取色明显
      let [R, G, B] = [r / w, gg / w, bb / w];
      const gray = 0.299 * R + 0.587 * G + 0.114 * B;
      const boost = v => Math.max(0, Math.min(255, Math.round(gray + (v - gray) * 1.45)));
      const col = `rgb(${boost(R)},${boost(G)},${boost(B)})`;
      colorCache.set(book.id, col);
      localStorage.setItem('jingpaiCoverColor2:' + book.id, col);
      return col;
    } catch { return null; }
  }
  // 底部弹出菜单（书架「…」/每本「…」/首页导入共用）
  function openSheet(html, bind) {
    closeSheet();
    const wrap = document.createElement('div');
    wrap.className = 'sheet-wrap';
    wrap.innerHTML = `<div class="sheet">${html}</div>`;
    wrap.addEventListener('click', e => { if (e.target === wrap) closeSheet(); });
    (root.querySelector('.shelf') || root).appendChild(wrap);
    bind?.(wrap);
    return wrap;
  }
  function closeSheet() { root.querySelector('.sheet-wrap')?.remove(); }
  function bookActionSheet(book) {
    openSheet(`
      <div class="sheet-title">${esc(book.title)}</div>
      <button class="sheet-item" data-act="detail">详情</button>
      <div class="sheet-cat"><span>改分类</span>
        <select id="sheetCat">${catOptions(book.top, book.sub)}</select></div>
      <button class="sheet-item danger" data-act="delete">删除这本书</button>
      <button class="sheet-item cancel" data-act="cancel">取消</button>`, wrap => {
      wrap.querySelector('[data-act="detail"]').onclick = () => { closeSheet(); show({ name: 'detail', id: book.id }); };
      wrap.querySelector('[data-act="cancel"]').onclick = closeSheet;
      wrap.querySelector('#sheetCat').onchange = async e => {
        const [top, sub] = e.target.value.split('|');
        book.top = top; book.sub = sub || '';
        await saveBook(book);
        ctx.toast('分类已改');
        closeSheet(); show(view);
      };
      wrap.querySelector('[data-act="delete"]').onclick = async () => {
        const hasRef = filesOf(book.id).some(f => sourceOf(f) === 'ref');
        if (!confirm(hasRef
          ? `删除《${book.title}》？只删书架记录和进度，不删原文件。`
          : `删除《${book.title}》？文件和进度都会删掉。`)) return;
        await deleteBook(book);
        closeSheet();
        ctx.toast('已删除');
        show(view.name === 'detail' ? { name: 'shelf' } : view);
      };
    });
  }
  async function deleteBook(book) {
    const files = filesOf(book.id);
    for (const f of files) {
      await idbDel('fileMeta', f.id);
      await idbDel('fileData', f.id);
      // 只删旧版 App 内副本；引用原文件绝不删
      if (sourceOf(f) === 'copy' && f.nativePath) await deleteNativeFile(f.nativePath);
    }
    await idbDel('covers', book.id);
    await idbDel('books', book.id);
    localStorage.removeItem(`jingpaiData:${book.id}`);
    localStorage.removeItem('jingpaiCoverColor2:' + book.id);
    for (const f of files) localStorage.removeItem(`jingpaiBookMeta:${book.id}:${f.format}`);
    for (const f of files) localStorage.removeItem(`jingpaiProgress:${book.id}:${f.format}`);
    coverUrls.delete(book.id); colorCache.delete(book.id);
    await reload();
  }
  function bindBookEls(scope = root) {
    scope.querySelectorAll('[data-book]').forEach(el => {
      let timer = null, longPressed = false;
      const cancel = () => { clearTimeout(timer); timer = null; };
      el.addEventListener('pointerdown', () => {
        longPressed = false;
        cancel();
        timer = setTimeout(() => {
          longPressed = true;
          const b = books.find(x => x.id === el.dataset.book);
          if (b) bookActionSheet(b);
        }, 500);
      });
      el.addEventListener('pointermove', cancel);
      el.addEventListener('pointerup', cancel);
      el.addEventListener('pointercancel', cancel);
      el.addEventListener('contextmenu', e => e.preventDefault());
      el.onclick = () => {
        if (longPressed) { longPressed = false; return; }
        show({ name: 'detail', id: el.dataset.book });
      };
    });
  }
  function startImport(kind) {
    show({ name: 'import' });
    if (isNative()) { nativePick(kind === 'dir'); return; }
    setTimeout(() => root.querySelector(kind === 'dir' ? '#shDirInput' : '#shFileInput')?.click(), 60);
  }

  const NAV_ICONS = {
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11.5 12 4l8 7.5"/><path d="M6.5 9.5V20h11V9.5"/></svg>',
    shelf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 20V6"/><path d="M10 20V4"/><path d="M15.5 20l2.2-13"/><path d="M3.5 20h17"/></svg>',
    stats: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 16v-4M12 16V8.5M15.5 16v-6"/></svg>',
    me: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="8.2" r="3.6"/><path d="M5 20c1.4-3.4 4-5 7-5s5.6 1.6 7 5"/></svg>',
  };
  function shell(active, inner, opts = {}) {
    root.innerHTML = `<div class="shelf ${opts.cls || ''}">
      <div class="shelf-scroll" id="shelfScroll">${inner}</div>
      ${opts.continueCapsule && lastReadBook() ? `
      <button class="continue-capsule" id="continueCapsule">
        <span class="cc-cover">${lastReadBook().hasCover ? `<img data-cover="${lastReadBook().id}" alt="">` : esc(lastReadBook().title.slice(0, 1))}</span>
        <span class="cc-text"><b>${esc(lastReadBook().title)}</b>
        <span>继续阅读 · ${progressText(lastReadBook())}</span></span>
        <span class="cc-arrow">›</span>
      </button>` : ''}
      ${opts.hideNav ? '' : `<nav class="bottom-capsule">
        ${[['home', '首页'], ['shelf', '书架'], ['stats', '统计'], ['me', '我的']].map(([n, label]) =>
          `<button data-nav="${n}" class="${active === n ? 'on' : ''}"><span class="nav-ic">${NAV_ICONS[n]}</span>${label}</button>`).join('')}
      </nav>`}
      <input type="file" id="shFileInput" accept=".epub,.txt,.pdf" multiple hidden>
      <input type="file" id="shDirInput" webkitdirectory hidden>
    </div>`;
    root.querySelectorAll('[data-nav]').forEach(b => b.onclick = () => show({ name: b.dataset.nav }, { clear: true }));
    bindBookEls(root);
    const cc = root.querySelector('#continueCapsule');
    if (cc) cc.onclick = () => {
      const b = lastReadBook();
      if (b) openBookFile(b, b.progress?.format);
    };
    observeCovers(root);
  }

/* 首页（见山式）：大封面居中横滑切换最近阅读，背景封面主色渐变，
     书名/作者·已读%，继续阅读胶囊+「…」，下方全部藏书展开 */
  function viewHome() {
    if (!books.length) {
      shell('home', `<div class="home-head"><h1>首页</h1></div>
        <div class="shelf-empty"><h1>精排阅读器</h1>
        <p>还没有书。导入手机里的 epub / txt / pdf，<br>先自动分类，确认后再入库。</p>
        <button class="primary-btn" id="emptyImport">导入图书</button></div>`, { cls: 'home-page' });
      root.querySelector('#emptyImport').onclick = () => show({ name: 'import' });
      return;
    }
    // 首页=阅读历史：只显示读过的书，按最近阅读排序；没读过的走书架页
    const hero = books.filter(b => readAtOf(b)).sort((a, b) => readAtOf(b) - readAtOf(a)).slice(0, 10);
    if (!hero.length) {
      shell('home', `<div class="home-hero" id="homeHero">
        <div class="home-head"><h1>首页</h1>
          <span class="home-head-btns"><span class="plus-capsule">
            <button id="homeImport" aria-label="导入">＋</button></span></span></div>
        <div class="shelf-empty"><h1>还没有阅读记录</h1>
        <p>这里显示最近读过的书。<br>去书架选一本开始读吧。</p>
        <button class="primary-btn" id="goShelf">去书架选书</button></div></div>`, { cls: 'home-page' });
      root.querySelector('#goShelf').onclick = () => show({ name: 'shelf' });
      root.querySelector('#homeImport').onclick = () => openSheet(`
        <button class="sheet-item" data-act="file">导入文件</button>
        <button class="sheet-item" data-act="dir">导入整个文件夹</button>
        <button class="sheet-item cancel" data-act="cancel">取消</button>`, wrap => {
        wrap.querySelector('[data-act="file"]').onclick = () => { closeSheet(); startImport('file'); };
        wrap.querySelector('[data-act="dir"]').onclick = () => { closeSheet(); startImport('dir'); };
        wrap.querySelector('[data-act="cancel"]').onclick = closeSheet;
      });
      return;
    }
    heroIndex = Math.min(heroIndex, hero.length - 1);
    const pending = books.filter(b => b.top === '待确认').length;
    shell('home', `
      <div class="home-hero" id="homeHero">
        <div class="home-head"><h1>首页</h1>
          <span class="home-head-btns">
            <span class="plus-capsule"><button id="homeImport" aria-label="导入">＋</button></span>
          </span></div>
        <div class="hero-track" id="heroTrack">${hero.map(b => `
          <div class="hero-slide" data-hero="${b.id}">
            <div class="hero-cover-box">
              <button class="hero-cover-wrap" data-book="${b.id}">${coverHtml(b, 'hero')}</button>
            </div>
            <div class="hero-title">${esc(b.title)}</div>
            <div class="hero-sub">${esc(b.author || '佚名')} · 已读 ${progressText(b) === '未读过' ? '0%' : progressText(b)}</div>
            <div class="hero-btns">
              <button class="continue-btn" data-read="${b.id}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6c-1.8-1.5-4.2-2-8-2v14c3.8 0 6.2.5 8 2 1.8-1.5 4.2-2 8-2V4c-3.8 0-6.2.5-8 2Z"/><path d="M12 6v14"/></svg>
                ${b.progress?.percent ? '继续阅读' : '开始阅读'}</button>
            </div>
          </div>`).join('')}
        </div>
        <div class="hero-dots">${hero.map((_, i) => `<i class="${i === heroIndex ? 'on' : ''}"></i>`).join('')}</div>
      </div>
      ${pending ? `<button class="pending-banner" id="pendingEntry">待确认 ${pending} 本，点这里批量改类 ›</button>` : ''}
    `, { cls: 'home-page' });
    root.querySelector('#homeImport').onclick = () => openSheet(`
      <button class="sheet-item" data-act="file">导入文件</button>
      <button class="sheet-item" data-act="dir">导入整个文件夹</button>
      <button class="sheet-item cancel" data-act="cancel">取消</button>`, wrap => {
      wrap.querySelector('[data-act="file"]').onclick = () => { closeSheet(); startImport('file'); };
      wrap.querySelector('[data-act="dir"]').onclick = () => { closeSheet(); startImport('dir'); };
      wrap.querySelector('[data-act="cancel"]').onclick = closeSheet;
    });
    root.querySelectorAll('[data-read]').forEach(btn => btn.onclick = () => {
      const b = books.find(x => x.id === btn.dataset.read);
      if (b) openBookFile(b, b.progress?.format);
    });
    root.querySelector('#pendingEntry')?.addEventListener('click', () => {
      shelfFilter.top = '待确认'; shelfFilter.sub = '';
      show({ name: 'shelf' });
    });
    // 横滑切换 + 背景动态取色
    const track = root.querySelector('#heroTrack');
    const heroEl = root.querySelector('#homeHero');
    const applyBg = async i => {
      const col = await coverColor(hero[i]);
      if (col && heroEl.isConnected) heroEl.style.setProperty('--hero-color', col);
    };
    if (heroIndex) track.scrollLeft = heroIndex * track.clientWidth;
    applyBg(heroIndex);
    let ticking = false;
    track.addEventListener('scroll', () => {
      if (ticking) return; ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        const i = Math.max(0, Math.min(hero.length - 1, Math.round(track.scrollLeft / track.clientWidth)));
        if (i !== heroIndex) {
          heroIndex = i;
          root.querySelectorAll('.hero-dots i').forEach((d, j) => d.classList.toggle('on', j === i));
          applyBg(i);
        }
      });
    }, { passive: true });
    // 上滑展开全部藏书
    const scroll = root.querySelector('#shelfScroll');
    let ty = null;
    scroll.addEventListener('touchstart', e => { ty = e.touches[0].clientY; }, { passive: true });
    scroll.addEventListener('touchend', e => {
      if (ty === null) return;
      const dy = e.changedTouches[0].clientY - ty;
      ty = null;
      if (dy < -90 && scroll.scrollTop <= 4) {
        shelfFilter.top = ''; shelfFilter.sub = '';
        show({ name: 'shelf' });
      }
    }, { passive: true });
  }

/* 书架页（Reeden 式）：顶部「全部⌄」下拉切分类 + 右上「…」菜单，
     搜索胶囊「搜索 N 本书」，三列网格封面+书名+进度+每本「…」，
     悬浮继续阅读胶囊，600 本分页懒加载 */
  function filteredBooks() {
    let list = books.filter(b =>
      (!shelfFilter.top || b.top === shelfFilter.top) && (!shelfFilter.sub || b.sub === shelfFilter.sub) &&
      (!listState.format || filesOf(b.id).some(f => f.format === listState.format)) &&
      (!listState.status || statusOf(b) === listState.status));
    const by = {
      recent: (a, b) => readAtOf(b) - readAtOf(a) || b.createdAt - a.createdAt,
      added: (a, b) => b.createdAt - a.createdAt,
      title: (a, b) => a.title.localeCompare(b.title, 'zh'),
    };
    return list.sort(by[listState.sort] || by.recent);
  }
  const shelfTitle = () => shelfFilter.sub || shelfFilter.top || '全部';
  function viewShelf() {
    const list = filteredBooks();
    const shown = list.slice(0, listState.shown);
    const count = (top, sub) => books.filter(b => b.top === top && (!sub || b.sub === sub)).length;
    shell('shelf', `
      <div class="shelf-head">
        <button class="shelf-title" id="catDropdown">${esc(shelfTitle())}<span class="chev">⌄</span></button>
        <button class="round-btn" id="shelfMore" aria-label="更多">${DOTS}</button>
      </div>
      <div class="cat-panel" id="catPanel" hidden>
        <button class="cat-item ${!shelfFilter.top ? 'on' : ''}" data-cat="|">全部<span>${books.length}</span></button>
        <button class="cat-item ${shelfFilter.top === '待确认' ? 'on' : ''}" data-cat="待确认|">待确认<span>${count('待确认')}</span></button>
        ${Object.entries(allCategories()).map(([top, subs]) => `
          <div class="cat-group">${top}</div>
          <button class="cat-item ${shelfFilter.top === top && !shelfFilter.sub ? 'on' : ''}" data-cat="${top}|">${top}全部<span>${count(top)}</span></button>
          ${subs.map(sub => `<button class="cat-item ${shelfFilter.top === top && shelfFilter.sub === sub ? 'on' : ''}"
            data-cat="${top}|${sub}">${sub}<span>${count(top, sub)}</span></button>`).join('')}`).join('')}
      </div>
      <button class="search-capsule" id="shSearchBtn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>
        搜索 ${books.length} 本书</button>
      ${shelfFilter.top === '待确认' && list.length ? `<div class="batch-bar">
          <span>批量改类</span><select id="pendingBatchCat"><option value="">选分类…</option>
          ${Object.entries(allCategories()).flatMap(([top, subs]) => subs.map(sub =>
            `<option value="${top}|${sub}">${top} / ${sub}</option>`)).join('')}</select>
          <button class="chip on" id="pendingBatchApply">应用到全部 ${list.length} 本</button></div>` : ''}
      ${list.length ? (listState.mode === 'grid'
        ? `<div class="book-grid">${shown.map(bookCard).join('')}</div>`
        : `<div class="book-list">${shown.map(bookRow).join('')}</div>`)
        + (list.length > shown.length ? `<button class="load-more" id="loadMore">加载更多（${shown.length} / ${list.length}）</button>` : '')
        : '<div class="drawer-empty">这里还没有书</div>'}
    `, { cls: 'shelf-page', continueCapsule: true });
    const panel = root.querySelector('#catPanel');
    root.querySelector('#catDropdown').onclick = () => { panel.hidden = !panel.hidden; };
    panel.querySelectorAll('[data-cat]').forEach(b => b.onclick = () => {
      const [top, sub] = b.dataset.cat.split('|');
      shelfFilter.top = top; shelfFilter.sub = sub || '';
      listState.shown = PAGE_SIZE;
      viewShelf();
    });
    root.querySelector('#shSearchBtn').onclick = () => show({ name: 'search' });
    root.querySelector('#shelfMore').onclick = () => {
      const opt = (group, val, label, cur) =>
        `<button class="sheet-item ${cur === val ? 'on' : ''}" data-${group}="${val}">${label}${cur === val ? '<span class="sheet-check">✓</span>' : ''}</button>`;
      openSheet(`
        <button class="sheet-item" data-act="file">导入文件</button>
        <button class="sheet-item" data-act="dir">导入整个文件夹</button>
        <div class="sheet-group">排序</div>
        ${opt('sort', 'recent', '最近阅读', listState.sort)}
        ${opt('sort', 'added', '添加时间', listState.sort)}
        ${opt('sort', 'title', '书名', listState.sort)}
        <div class="sheet-group">布局</div>
        ${opt('mode', 'grid', '封面网格', listState.mode)}
        ${opt('mode', 'list', '列表', listState.mode)}
        <div class="sheet-group">格式</div>
        ${opt('format', '', '全部格式', listState.format)}
        ${opt('format', 'epub', 'EPUB', listState.format)}
        ${opt('format', 'txt', 'TXT', listState.format)}
        ${opt('format', 'pdf', 'PDF', listState.format)}
        <div class="sheet-group">状态</div>
        ${opt('status', '', '全部状态', listState.status)}
        ${opt('status', 'unread', '未读', listState.status)}
        ${opt('status', 'reading', '在读', listState.status)}
        ${opt('status', 'finished', '读完', listState.status)}
        <button class="sheet-item cancel" data-act="cancel">取消</button>`, wrap => {
        const rerender = () => { closeSheet(); listState.shown = PAGE_SIZE; viewShelf(); };
        wrap.querySelector('[data-act="file"]').onclick = () => { closeSheet(); startImport('file'); };
        wrap.querySelector('[data-act="dir"]').onclick = () => { closeSheet(); startImport('dir'); };
        wrap.querySelector('[data-act="cancel"]').onclick = closeSheet;
        wrap.querySelectorAll('[data-sort]').forEach(b => b.onclick = () => { listState.sort = b.dataset.sort; rerender(); });
        wrap.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
          listState.mode = b.dataset.mode;
          localStorage.setItem('shelfViewMode', listState.mode);
          rerender();
        });
        wrap.querySelectorAll('[data-format]').forEach(b => b.onclick = () => { listState.format = b.dataset.format; rerender(); });
        wrap.querySelectorAll('[data-status]').forEach(b => b.onclick = () => { listState.status = b.dataset.status; rerender(); });
      });
    };
    const more = root.querySelector('#loadMore');
    if (more) {
      more.onclick = () => { listState.shown += PAGE_SIZE; viewShelf(); };
      const io = new IntersectionObserver(en => {
        if (en[0].isIntersecting) { io.disconnect(); listState.shown += PAGE_SIZE; viewShelf(); }
      }, { rootMargin: '300px' });
      io.observe(more);
    }
    const apply = root.querySelector('#pendingBatchApply');
    if (apply) apply.onclick = async () => {
      const val = root.querySelector('#pendingBatchCat').value;
      if (!val) return ctx.toast('先选分类');
      const [top, sub] = val.split('|');
      for (const b of list) { b.top = top; b.sub = sub; await saveBook(b); }
      ctx.toast(`已改类 ${list.length} 本`);
      viewShelf();
    };
  }

  function viewSearch() {
    shell('shelf', `<div class="list-head"><button class="back-btn" id="searchBack">‹</button>
        <input class="search-input" id="shelfSearch" placeholder="书名 / 作者 / 拼音首字母" enterkeyhint="search"></div>
      <div id="searchOut"><div class="drawer-empty">输入关键词搜索 ${books.length} 本书</div></div>`);
    const input = root.querySelector('#shelfSearch');
    const out = root.querySelector('#searchOut');
    root.querySelector('#searchBack').onclick = () => goBack();
    let timer = null;
    input.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const q = input.value.trim().toLowerCase();
        if (!q) { out.innerHTML = `<div class="drawer-empty">输入关键词搜索 ${books.length} 本书</div>`; return; }
        const hits = books.filter(b =>
          b.title.toLowerCase().includes(q) || (b.author || '').toLowerCase().includes(q) ||
          (b.pinyin || '').replace(/\s/g, '').includes(q.replace(/\s/g, ''))).slice(0, 100);
        out.innerHTML = hits.length
          ? `<p class="bc-sub" style="padding:4px 2px">找到 ${hits.length} 本</p><div class="book-list">${hits.map(bookRow).join('')}</div>`
          : '<div class="drawer-empty">没找到</div>';
        bindBookEls(out);
        observeCovers(out);
      }, 160);
    };
    setTimeout(() => input.focus(), 60);
  }

  function catOptions(selTop, selSub) {
    return [`<option value="待确认|" ${selTop === '待确认' ? 'selected' : ''}>待确认</option>`]
      .concat(Object.entries(allCategories()).flatMap(([top, subs]) => subs.map(sub =>
        `<option value="${top}|${sub}" ${selTop === top && selSub === sub ? 'selected' : ''}>${top} / ${sub}</option>`))).join('');
  }
  /* ---------- 详情页（照 Reeden 参考图量着做） ----------
     顶部封面主色渐变 + 左封面右书名/作者/格式·大小 + 三栏（进度/总字数/时长），
     白色大圆角面板四页签：统计 / 信息 / 笔记 / 目录（无书评/角色/会员限制）。
     数据真算：时长/天数/单日最久按阅读记录，字数沿用现有口径
     （EPUB 章节 XHTML 总字节×0.22 估算、TXT 全文真实字数、PDF 每页约 800 字估算）。 */
  const fmtWords = n => {
    n = Math.round(n || 0);
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万字';
    return n + ' 字';
  };
  const fmtDate = k => k ? k.replaceAll('-', '/') : '—';
  function bookDataOf(id) {
    try { return JSON.parse(localStorage.getItem(`jingpaiData:${id}`) || '{}'); } catch { return {}; }
  }
  // 书的目录/总章数/总字数：解析一次缓存本机，详情页打开不重复解 36MB 包
  async function bookMeta(book, file) {
    if (!file) return null;
    const key = `jingpaiBookMeta:${book.id}:${file.format}`;
    try {
      const cached = JSON.parse(localStorage.getItem(key) || 'null');
      if (cached?.toc) return cached;
    } catch {}
    let meta = null;
    if (file.format === 'epub') {
      // 引用文件只区间读目录/OPF/导航，不整本下载 36MB
      let zip;
      if (sourceOf(file) === 'ref') {
        zip = await zipReader(file.size,
          (off, len) => nativeReadRange(file.refUri, off, len)).catch(() => null);
        if (!zip) return null;
      } else {
        const blob = await fileBlob(file).catch(() => null);
        if (!blob) return null;
        zip = await unzipEntries(await blob.arrayBuffer());
      }
      const dec = new TextDecoder();
      const containerBuf = await zip.read('META-INF/container.xml');
      const opfPath = containerBuf && dec.decode(containerBuf).match(/full-path="([^"]+)"/)?.[1];
      if (!opfPath) return null;
      const opf = new DOMParser().parseFromString(dec.decode(await zip.read(opfPath)), 'application/xml');
      const manifest = new Map();
      for (const item of opf.getElementsByTagName('item')) {
        manifest.set(item.getAttribute('id'), {
          href: item.getAttribute('href'), type: item.getAttribute('media-type') || '',
          props: (item.getAttribute('properties') || '').split(/\s+/),
        });
      }
      const sections = [];
      for (const ref of opf.getElementsByTagName('itemref')) {
        const item = manifest.get(ref.getAttribute('idref'));
        if (!item) continue;
        const path = resolvePath(opfPath, item.href);
        sections.push({ path, href: item.href, size: zip.entries.get(path)?.size || 0 });
      }
      const totalSize = sections.reduce((a, x) => a + x.size, 0);
      const toc = [];
      const navItem = [...manifest.values()].find(i => i.props.includes('nav'));
      if (navItem) {
        const navPath = resolvePath(opfPath, navItem.href);
        const doc = new DOMParser().parseFromString(dec.decode(await zip.read(navPath)), 'text/html');
        const nav = doc.querySelector('nav') || doc.body;
        const walk = (ol, depth) => {
          for (const li of ol?.children || []) {
            const a = li.querySelector(':scope > a, :scope > span');
            if (a?.getAttribute?.('href')) {
              const href = a.getAttribute('href');
              const index = sections.findIndex(x => x.path === resolvePath(navPath, href));
              toc.push({ label: a.textContent.trim(), index: index < 0 ? 0 : index, depth });
            }
            const sub = li.querySelector(':scope > ol');
            if (sub) walk(sub, depth + 1);
          }
        };
        walk(nav.querySelector('ol'), 0);
      }
      if (!toc.length) {
        const ncxItem = [...manifest.values()].find(i => i.type.includes('dtbncx'));
        if (ncxItem) {
          const ncxPath = resolvePath(opfPath, ncxItem.href);
          const doc = new DOMParser().parseFromString(dec.decode(await zip.read(ncxPath)), 'application/xml');
          const walk = (parent, depth) => {
            for (const np of parent.children) {
              if (np.tagName !== 'navPoint') continue;
              const label = np.querySelector(':scope > navLabel > text')?.textContent || '';
              const src = np.querySelector(':scope > content')?.getAttribute('src') || '';
              const index = sections.findIndex(x => x.path === resolvePath(ncxPath, src));
              if (label.trim()) toc.push({ label: label.trim(), index: index < 0 ? 0 : index, depth });
              walk(np, depth + 1);
            }
          };
          const navMap = doc.getElementsByTagName('navMap')[0];
          if (navMap) walk(navMap, 0);
        }
      }
      if (!toc.length) sections.forEach((x, i) => toc.push({ label: `第 ${i + 1} 节`, index: i, depth: 0 }));
      meta = { toc, chapters: toc.length, sections: sections.length,
        totalChars: Math.round(totalSize * 0.22), estimated: true };
    } else if (file.format === 'txt') {
      const blob = await fileBlob(file).catch(() => null);
      if (!blob) return null;
      const buf = await blob.arrayBuffer();
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
      catch { text = new TextDecoder('gbk').decode(buf); }
      const re = /^[\s　]*(第[0-9零一二三四五六七八九十百千两]+[章节卷回部集].{0,40}|Chapter\s+\d+.{0,40})$/gim;
      const toc = [];
      let m;
      while ((m = re.exec(text))) toc.push({ label: m[1].trim(), index: toc.length, depth: 0 });
      if (!toc.length) toc.push({ label: book.title, index: 0, depth: 0 });
      meta = { toc, chapters: toc.length, sections: toc.length, totalChars: text.length, estimated: false };
    } else {
      const blob = await fileBlob(file).catch(() => null);
      if (!blob) return null;
      const buf = await blob.arrayBuffer();
      const pdfjs = await loadPdfjs();
      const doc = await pdfjs.getDocument({ data: buf.slice(0) }).promise;
      const toc = Array.from({ length: doc.numPages }, (_, i) => ({ label: `第 ${i + 1} 页`, index: i, depth: 0 }));
      meta = { toc, chapters: doc.numPages, sections: doc.numPages,
        totalChars: doc.numPages * 800, estimated: true };
      await doc.destroy().catch(() => {});
    }
    try { localStorage.setItem(key, JSON.stringify(meta)); } catch {}
    return meta;
  }

  function viewDetail(id) {
    const b = books.find(x => x.id === id);
    if (!b) return show({ name: 'home' });
    const files = filesOf(id);
    let readFormat = b.progress?.format && files.some(f => f.format === b.progress.format)
      ? b.progress.format : files[0]?.format;
    const data = bookDataOf(id);
    const st = data.stats || {};
    const highlights = data.highlights || [];
    const days = st.days || {}, dayChars = st.dayChars || {}, dayPages = st.dayPages || {};
    const dayKeys = Object.keys(days).filter(k => days[k] > 0).sort();
    const maxDay = dayKeys.reduce((a, k) => days[k] > (days[a] || 0) ? k : a, '');
    const maxCharsDay = Object.keys(dayChars).filter(k => dayChars[k] > 0)
      .reduce((a, k) => dayChars[k] > (dayChars[a] || 0) ? k : a, '');
    const pct = b.progress?.percent || 0;
    const pctText = pct >= 99 ? '已读完' : '读到 ' + progressText(b).replace('未读过', '0%');
    let meta = null; // 目录/总字数异步解析后填
    let tab = 'stats', subTab = 'stats';
    let calCursor = new Date(); calCursor.setDate(1);

    const statCell = (label, val, sub) => `<div class="bd-cell">
      <span class="bd-cell-label">${label}</span><b>${val}</b><span class="bd-cell-sub">${sub}</span></div>`;
    function statsGridHtml() {
      const totalCh = meta?.chapters || 0;
      const section = b.progress?.position?.chapter ?? -1;
      let readCh = 0;
      if (section >= 0 && meta?.toc) readCh = meta.toc.filter(t => t.index <= section).length;
      else if (section >= 0) readCh = section + 1;
      if (totalCh) readCh = Math.min(readCh, totalCh);
      const speed = speedOf(st.chars || 0, st.totalSec || 0);
      return `<div class="bd-grid">
        ${statCell('已读章节', `${readCh} 章`, totalCh ? `共 ${totalCh} 章` : '章节统计中…')}
        ${statCell('累计时长', fmtDurLong(st.totalSec || 0),
          dayKeys.length ? `${fmtDate(dayKeys[0])} 开始阅读` : '还没开始读')}
        ${statCell('阅读天数', `${dayKeys.length} 天`,
          dayKeys.length ? `上次阅读 · ${fmtDate(dayKeys[dayKeys.length - 1])}` : '—')}
        ${statCell('单日阅读最久', fmtDurLong(maxDay ? days[maxDay] : 0), fmtDate(maxDay))}
        ${statCell('阅读字数', `${(st.chars || 0).toLocaleString()} 字`,
          meta ? `共${meta.estimated ? '约' : ''} ${fmtWords(meta.totalChars)}` : '字数统计中…')}
        ${statCell('单日阅读字数最多', `${(maxCharsDay ? dayChars[maxCharsDay] : 0).toLocaleString()} 字`, fmtDate(maxCharsDay))}
        ${statCell('阅读速度', `${speed} 字/分钟`, speed ? '按累计时长算' : '读一会儿就有')}
        ${statCell('笔记数量', `${highlights.length} 条`,
          `${highlights.filter(h => h.note).length} 个想法`)}
      </div>
      <p class="bd-note">字数口径：${readFormat === 'txt' ? 'TXT 按全文真实字数'
        : readFormat === 'pdf' ? 'PDF 按每页约 800 字估算'
        : 'EPUB 按章节文件大小估算'}；时长、天数按实际阅读记录算。</p>`;
    }
    function monthGroups() {
      const groups = new Map();
      for (const k of [...dayKeys].reverse()) {
        const mk = k.slice(0, 7);
        if (!groups.has(mk)) groups.set(mk, []);
        groups.get(mk).push(k);
      }
      return [...groups.entries()];
    }
    function subStatsHtml() {
      const groups = monthGroups();
      if (!groups.length) return '<div class="drawer-empty">还没有阅读记录</div>';
      return groups.map(([mk, keys]) => {
        const sec = keys.reduce((a, k) => a + days[k], 0);
        const chars = keys.reduce((a, k) => a + (dayChars[k] || 0), 0);
        const maxSec = Math.max(1, ...keys.map(k => days[k]));
        return `<div class="bd-month">
          <div class="bd-month-head"><b>${mk.slice(0, 4)} 年 ${Number(mk.slice(5))} 月</b>
            <span>${fmtDurLong(sec)} · ${chars.toLocaleString()} 字</span></div>
          ${keys.map(k => `<div class="bd-day-bar">
            <i style="width:${Math.max(18, days[k] / maxSec * 100)}%"></i>
            <span>${Number(k.slice(8))} 日</span>
            <em>${fmtDurLong(days[k])} · ${(dayChars[k] || 0).toLocaleString()} 字</em></div>`).join('')}
        </div>`;
      }).join('');
    }
    function subCalendarHtml() {
      const y = calCursor.getFullYear(), m = calCursor.getMonth();
      const n = new Date(y, m + 1, 0).getDate();
      const firstDow = new Date(y, m, 1).getDay();
      const cells = [];
      for (let i = 0; i < firstDow; i++) cells.push('<i class="bd-cal-cell empty"></i>');
      for (let d = 1; d <= n; d++) {
        const k = dayKey(new Date(y, m, d));
        const sec = days[k] || 0;
        cells.push(`<div class="bd-cal-cell ${sec ? 'has' : ''}"><b>${d}</b>${
          sec ? `<span>${fmtDur(sec)}</span>` : ''}</div>`);
      }
      return `<div class="bd-cal-head">
          <button id="bdCalPrev" aria-label="上个月">‹</button>
          <b>${y} 年 ${m + 1} 月</b>
          <button id="bdCalNext" aria-label="下个月">›</button></div>
        <div class="bd-cal-week">${['日', '一', '二', '三', '四', '五', '六'].map(x => `<span>${x}</span>`).join('')}</div>
        <div class="bd-cal-grid">${cells.join('')}</div>`;
    }
    function subTimelineHtml() {
      if (!dayKeys.length) return '<div class="drawer-empty">还没有阅读记录</div>';
      return [...dayKeys].reverse().map(k => `<div class="bd-timeline-item">
        <i></i><div><b>${fmtDate(k)}</b>
        <p>${fmtDurLong(days[k])} · ${(dayChars[k] || 0).toLocaleString()} 字 · ${dayPages[k] || 0} 页</p></div>
      </div>`).join('');
    }
    function panelHtml() {
      if (tab === 'stats') return `
        <section class="bd-card" id="bdStatsGrid">${statsGridHtml()}</section>
        <section class="bd-card">
          <div class="bd-subtabs">${[['stats', '统计'], ['calendar', '日历'], ['timeline', '时间线']]
            .map(([k, n]) => `<button data-subtab="${k}" class="${subTab === k ? 'on' : ''}">${n}</button>`).join('')}</div>
          <div id="bdSubBody">${subTab === 'stats' ? subStatsHtml()
            : subTab === 'calendar' ? subCalendarHtml() : subTimelineHtml()}</div>
        </section>`;
      if (tab === 'info') return `<section class="bd-card">
        ${b.description ? `<h3 class="bd-h">简介</h3><p class="detail-desc">${esc(b.description)}</p>` : ''}
        <h3 class="bd-h">分类</h3>
        <select id="detailCat" class="wide-select">${catOptions(b.top, b.sub)}</select>
        <h3 class="bd-h">格式</h3>
        <div class="chip-row">${files.map(f =>
          `<button class="chip ${f.format === readFormat ? 'on' : ''}" data-read-format="${f.format}">${f.format.toUpperCase()} · ${fmtSize(f.size)}</button>`).join('')}</div>
        <h3 class="bd-h">文件</h3>
        ${files.map(f => `<div class="me-row"><span>${esc(f.relativePath || f.name)}</span><span class="bc-sub">${sourceLabel(f)} · ${fmtSize(f.size)}${f.missing ? ' · 原文件丢失' : ''}</span></div>`).join('')}
        ${files.some(f => sourceOf(f) === 'ref') ? '<p class="bd-note">引用原文件，不占双份空间；删掉或移动原文件，这本书就打不开，可重新选择文件夹关联回来，进度不丢。</p>' : ''}
        ${bookMissing(b) ? '<button class="primary-btn wide" id="detailRelink">原文件找不到了，重新关联</button>' : ''}
        <button class="danger-btn" id="detailDelete">删除这本书</button>
      </section>`;
      if (tab === 'notes') return `<section class="bd-card">
        ${highlights.length ? [...highlights].reverse().map(h => `
          <button class="bd-note-item" data-note-section="${h.section ?? 0}">
            <span class="hl-dot" style="background:${{ yellow: 'rgba(255,224,130,.9)', green: 'rgba(170,230,170,.9)', blue: 'rgba(165,205,255,.9)', pink: 'rgba(255,190,210,.95)' }[h.color] || 'rgba(255,224,130,.9)'}"></span>
            <span class="bd-note-main"><b>${esc((h.text || '').slice(0, 80))}</b>
            ${h.note ? `<span class="bd-note-text">${esc(h.note)}</span>` : ''}
            <span class="bc-sub">${esc(h.chapterTitle || '')}</span></span>
          </button>`).join('')
          : '<div class="drawer-empty">还没有笔记，阅读时长按选字即可划线、加笔记</div>'}
      </section>`;
      return `<section class="bd-card" id="bdToc">
        ${meta ? meta.toc.map(t => `<button class="bd-toc-item ${
            (b.progress?.position?.chapter ?? -1) === t.index ? 'on' : ''}"
            data-toc-index="${t.index}" style="padding-left:${4 + (t.depth || 0) * 16}px">${esc(t.label)}</button>`).join('')
          : '<div class="drawer-empty">目录解析中…</div>'}
      </section>`;
    }
    function render() {
      const curFile = files.find(f => f.format === readFormat) || files[0];
      shell('shelf', `
      <div class="bd-head" id="bdHead">
        <div class="bd-topbar">
          <button class="bd-back" id="detailBack" aria-label="返回">←</button>
          <button class="bd-more" id="detailMore" aria-label="更多">${DOTS}</button>
        </div>
        <div class="bd-hero">${coverHtml(b, 'detail')}
          <div class="bd-meta"><h1>${esc(b.title)}</h1>
            <p class="bd-author">${esc(b.author || '佚名')}</p>
            <p class="bd-format">${curFile ? `${curFile.format.toUpperCase()} · ${fmtSize(curFile.size)}` : ''}</p>
          </div></div>
        <div class="bd-triple">
          <div><span>阅读进度</span><b>${pctText}</b></div>
          <div><span>总字数</span><b id="bdTotalWords">${meta ? (meta.estimated ? '约 ' : '') + fmtWords(meta.totalChars) : '统计中…'}</b></div>
          <div><span>阅读时长</span><b>${fmtDurLong(st.totalSec || 0)}</b></div>
        </div>
        <button class="bd-read" id="detailRead">${pct ? '继续阅读' : '开始阅读'}</button>
      </div>
      <div class="bd-panel">
        <div class="bd-tabs">${[['stats', '统计'], ['info', '信息'], ['notes', '笔记'], ['toc', '目录']]
          .map(([k, n]) => `<button data-tab="${k}" class="${tab === k ? 'on' : ''}">${n}</button>`).join('')}</div>
        <div id="bdPanelBody">${panelHtml()}</div>
      </div>`, { cls: 'detail-page', hideNav: true });
      coverColor(b).then(col => {
        const head = root.querySelector('#bdHead');
        if (col && head) head.style.setProperty('--bd-color', col);
      });
      root.querySelector('#detailBack').onclick = () => goBack();
      root.querySelector('#detailMore').onclick = () => bookActionSheet(b);
      root.querySelector('#detailRead').onclick = () => openBookFile(b, readFormat);
      root.querySelectorAll('[data-tab]').forEach(btn => btn.onclick = () => { tab = btn.dataset.tab; render(); });
      root.querySelectorAll('[data-subtab]').forEach(btn => btn.onclick = () => { subTab = btn.dataset.subtab; render(); });
      root.querySelector('#bdCalPrev')?.addEventListener('click', () => {
        calCursor.setMonth(calCursor.getMonth() - 1); render();
      });
      root.querySelector('#bdCalNext')?.addEventListener('click', () => {
        calCursor.setMonth(calCursor.getMonth() + 1); render();
      });
      root.querySelectorAll('[data-read-format]').forEach(btn => btn.onclick = async () => {
        readFormat = btn.dataset.readFormat;
        meta = null; render();
        meta = await bookMeta(b, files.find(f => f.format === readFormat)).catch(() => null);
        if (view.name === 'detail' && view.id === id) render();
      });
      const cat = root.querySelector('#detailCat');
      if (cat) cat.onchange = async e => {
        const [top, sub] = e.target.value.split('|');
        b.top = top; b.sub = sub || '';
        await saveBook(b);
        ctx.toast('分类已改');
      };
      root.querySelector('#detailRelink')?.addEventListener('click', () => {
        const m = files.find(f => f.missing) || files[0];
        missingSheet(b, m);
      });
      const del = root.querySelector('#detailDelete');
      if (del) del.onclick = async () => {
        if (!confirm(files.some(f => sourceOf(f) === 'ref')
          ? `删除《${b.title}》？只删书架记录和进度，不删原文件。`
          : `删除《${b.title}》？文件和进度都会删掉。`)) return;
        await deleteBook(b);
        ctx.toast('已删除');
        show({ name: 'shelf' });
      };
      root.querySelectorAll('[data-toc-index]').forEach(btn => btn.onclick = () =>
        openBookFile(b, readFormat, Number(btn.dataset.tocIndex)));
      root.querySelectorAll('[data-note-section]').forEach(btn => btn.onclick = () =>
        openBookFile(b, readFormat, Number(btn.dataset.noteSection)));
    }
    render();
    bookMeta(b, files.find(f => f.format === readFormat)).then(m => {
      meta = m;
      if (view.name === 'detail' && view.id === id) render();
    }).catch(() => {});
  }

  async function openBookFile(book, format, targetSection = null) {
    readerOrigin = { ...view };
    const files = filesOf(book.id);
    const meta = files.find(f => f.format === format) || files[0];
    if (!meta) return ctx.toast('这本书没有文件');
    let blob = null;
    try { blob = await fileBlob(meta); }
    catch (e) {
      if (sourceOf(meta) === 'ref' && e.code === 'REF_MISSING') {
        await markMissing(meta, true);
        return missingSheet(book, meta);
      }
      return ctx.toast('文件读不出来：' + (e.message || e));
    }
    if (!blob) {
      if (sourceOf(meta) === 'ref') { await markMissing(meta, true); return missingSheet(book, meta); }
      return ctx.toast('文件读不出来，可能已被清理');
    }
    if (meta.missing) await markMissing(meta, false);
    book.lastReadAt = Date.now();
    if (!book.firstReadAt) book.firstReadAt = book.lastReadAt; // 首次开始阅读时间（我的阅读时间线用）
    saveBook(book).catch(() => {});
    book._fileSize = meta.size;
    if (book.hasCover) {
      const cover = await idbGet('covers', book.id).catch(() => null);
      if (cover) book._coverUrl = URL.createObjectURL(cover);
      else delete book._coverUrl;
    }
    ctx.openReader(book, meta, blob, targetSection);
  }

  /* ---------- 导入：批量/文件夹扫描 → 自动分类预览 → 确认入库 ----------
     安卓只引用原文件：解析只区间读（抽样指纹+OPF/封面条目），不整本读、不复制。
     网页原型无持久授权，仍把 File 存 IndexedDB（来源标 web）。 */
  function importReader(desc) {
    if (desc.ref) {
      const { uri, name } = desc.ref;
      return {
        size: desc.ref.size || 0,
        readRange: (off, len) => nativeReadRange(uri, off, len),
        readAll: async () => (await nativeRefBlob(uri, name)).arrayBuffer(),
      };
    }
    const f = desc.file;
    return {
      size: f.size,
      readRange: (off, len) => f.slice(off, off + len).arrayBuffer(),
      readAll: () => f.arrayBuffer(),
    };
  }
  async function parseImportFile(desc) {
    const name = desc.ref?.name || desc.file.name;
    const size = desc.ref?.size ?? desc.file.size;
    const format = name.split('.').pop().toLowerCase();
    if (!['epub', 'txt', 'pdf'].includes(format)) throw new Error('不支持的格式');
    const reader = importReader(desc);
    const fingerprint = await fingerprintOf(size, reader.readRange);
    let meta;
    if (format === 'epub') {
      const zip = await zipReader(size, reader.readRange);
      meta = await parseEpub({ name }, zip);
    } else if (format === 'pdf' && size <= 20 * 1024 * 1024) {
      try { meta = await parsePdf({ name }, await reader.readAll()); }
      catch (e) { meta = { ...parseFilename(name), description: '', subjects: [], coverBlob: null, parseWarn: 'PDF 解析失败：' + e.message }; }
    } else if (format === 'pdf') {
      // 大 PDF 导入时不整本读，封面/页数打开详情时再解析
      meta = { ...parseFilename(name), description: '', subjects: [], coverBlob: null };
    } else meta = { ...parseFilename(name), description: '', subjects: [], coverBlob: null };
    const c = classifyBook({ ...meta, filename: name });
    return {
      key: uid(), desc, name, size, format, fingerprint,
      lastModified: desc.ref?.lastModified || desc.file?.lastModified || 0,
      relativePath: desc.ref?.relativePath || name,
      title: meta.title, author: meta.author || '', description: meta.description || '',
      subjects: meta.subjects || [], coverBlob: meta.coverBlob || null,
      coverUrl: meta.coverBlob ? URL.createObjectURL(meta.coverBlob) : '',
      top: c.top, sub: c.sub, reason: meta.parseWarn || c.reason,
      state: 'ready', error: '', checked: true,
    };
  }
  function markDuplicates() {
    const seenFp = new Set();
    const seenUri = new Set();
    const keyCount = new Map();
    for (const it of importItems) {
      if (it.state === 'error') continue;
      const k = normKey(it.title, it.author);
      keyCount.set(k, (keyCount.get(k) || 0) + 1);
    }
    for (const it of importItems) {
      if (it.state === 'error') continue;
      it.migrateFileId = '';
      // 已有记录匹配：同 Uri / 同抽样指纹 / 旧副本同名同大小
      const existing = fileMetas.find(f => it.desc.ref && f.refUri && f.refUri === it.desc.ref.uri)
        || (it.fingerprint && fileMetas.find(f => f.fingerprint && f.fingerprint === it.fingerprint))
        || fileMetas.find(f => sourceOf(f) === 'copy' && f.name === it.name && f.size === it.size);
      if (existing && sourceOf(existing) === 'copy' && it.desc.ref) {
        // 旧版副本 + 这次引用同一本：转引用，确认可读后删副本回收空间
        it.state = 'migrate'; it.checked = true; it.migrateFileId = existing.id;
      } else if (existing
        || (it.fingerprint && seenFp.has(it.fingerprint))
        || (it.desc.ref && seenUri.has(it.desc.ref.uri))) {
        it.state = 'duplicate'; it.checked = false;
      } else {
        if (it.state === 'duplicate' || it.state === 'migrate') { it.state = 'ready'; it.checked = true; }
      }
      if (it.state !== 'duplicate') {
        if (it.fingerprint) seenFp.add(it.fingerprint);
        if (it.desc.ref) seenUri.add(it.desc.ref.uri);
      }
      it.mergeHint = keyCount.get(normKey(it.title, it.author)) > 1 ||
        books.some(b => normKey(b.title, b.author) === normKey(it.title, it.author));
    }
  }
  async function addImportDescs(descs) {
    const list = descs.filter(d => /\.(epub|txt|pdf)$/i.test(d.ref?.name || d.file?.name || ''));
    if (!list.length) return ctx.toast('没有 epub / txt / pdf 文件');
    const bar = root.querySelector('#importProgress');
    let done = 0;
    for (const desc of list) {
      const name = desc.ref?.name || desc.file.name;
      try { importItems.push(await parseImportFile(desc)); }
      catch (e) {
        importItems.push({ key: uid(), desc, name, size: desc.ref?.size ?? desc.file?.size ?? 0,
          format: name.split('.').pop().toLowerCase(),
          title: parseFilename(name).title, author: '', top: '待确认', sub: '',
          reason: '', state: 'error', error: e.message, checked: false, coverUrl: '' });
      }
      done++;
      if (bar) {
        bar.hidden = false;
        bar.innerHTML = `<div class="up-bar"><i style="width:${Math.round(done / list.length * 100)}%"></i></div>
          <p class="bc-sub">正在解析 ${done} / ${list.length}：${esc(name)}</p>`;
      }
      if (done % 8 === 0) await new Promise(r => setTimeout(r, 0)); // 让进度条喘气，600 本不卡死
    }
    markDuplicates();
    renderImportPreview();
  }
  async function nativePick(folder) {
    try {
      ctx.toast(folder ? '正在扫描文件夹，引用原文件不复制…' : '引用原文件，不复制…');
      const picked = await pickBooks(folder);
      if (picked.grantFailed) {
        ctx.toast(`有 ${picked.grantFailed} 个文件没拿到持久授权，整批导入请改选整个文件夹`);
      }
      if (picked.files.length) {
        await addImportDescs(picked.files.map(ref => ({ ref })));
      }
    } catch (e) { ctx.toast('选择文件失败：' + (e.message || e)); }
  }
  function viewImport() {
    shell('shelf', `
      <div class="list-head"><button class="back-btn" id="importBack">‹</button><h2>导入图书</h2></div>
      <div class="import-note"><b>引用原文件，不占双份空间</b>
        <p>书还留在你选的文件夹里，App 只记位置。删掉或移动原文件，这本书就打不开，
        到时重新选择文件夹关联回来，进度不丢。整批导入请选整个文件夹。</p></div>
      <div class="import-drop" id="importDrop"><b>点这里选书（可多选）</b>
        <p class="bc-sub">epub / txt / pdf，先自动分类，确认后再入库</p></div>
      <button class="chip wide-chip" id="importDir">导入整个文件夹（扫描子目录）</button>
      <div id="importProgress" hidden></div>
      <div id="importPreview"></div>`);
    root.querySelector('#importBack').onclick = () => goBack();
    const input = root.querySelector('#shFileInput');
    const dir = root.querySelector('#shDirInput');
    root.querySelector('#importDrop').onclick = () => isNative() ? nativePick(false) : input.click();
    root.querySelector('#importDir').onclick = () => isNative() ? nativePick(true) : dir.click();
    input.onchange = async () => { await addImportDescs([...input.files].map(file => ({ file }))); input.value = ''; };
    dir.onchange = async () => { await addImportDescs([...dir.files].map(file => ({ file }))); dir.value = ''; };
    renderImportPreview();
  }
  let previewShown = PAGE_SIZE;
  const importSummaryText = s => `导入完成：新增 ${s.added} 本 · 合并 ${s.merged} 本${
    s.migrated ? ` · 转引用 ${s.migrated} 本` : ''} · 重复跳过 ${s.duplicate} 本 · 失败 ${s.failed} 本`;
  function renderImportPreview() {
    const box = root.querySelector('#importPreview');
    if (!box) return;
    if (!importItems.length) {
      box.innerHTML = importSummary
        ? `<div class="import-summary">${importSummaryText(importSummary)}
           <br><button class="primary-btn" id="impGoHome" style="margin-top:12px">去书架看看</button></div>`
        : '';
      box.querySelector('#impGoHome')?.addEventListener('click', () => show({ name: 'home' }));
      return;
    }
    const stateText = { ready: '', duplicate: '已有相同文件，跳过', error: '解析失败',
      migrate: '旧版副本将转引用，回收空间', done: '✓ 已入库', merged: '✓ 已合并' };
    const shown = importItems.slice(0, previewShown);
    const selectable = i => i.state === 'ready' || i.state === 'migrate';
    box.innerHTML = `
      ${importSummary ? `<div class="import-summary">${importSummaryText(importSummary)}
        <br><button class="primary-btn" id="impGoHome" style="margin-top:12px">去书架看看</button></div>` : ''}
      <div class="sh-sec-head" style="margin-top:16px"><h2>预览 ${importItems.length} 本</h2>
        <span class="bc-sub">待确认 ${importItems.filter(i => i.top === '待确认' && i.state === 'ready').length} · 重复 ${importItems.filter(i => i.state === 'duplicate').length} · 失败 ${importItems.filter(i => i.state === 'error').length}</span></div>
      <div class="batch-bar">
        <button class="chip" id="impSelAll">全选</button>
        <button class="chip" id="impSelPending">只选待确认</button>
        <select id="impBatchCat"><option value="">批量改类…</option>
          ${Object.entries(allCategories()).flatMap(([top, subs]) => subs.map(sub =>
            `<option value="${top}|${sub}">${top} / ${sub}</option>`)).join('')}</select>
      </div>
      <div class="preview-list">${shown.map(it => `
        <div class="preview-item" data-key="${it.key}">
          <input type="checkbox" class="imp-check" ${it.checked ? 'checked' : ''} ${selectable(it) ? '' : 'disabled'}>
          <div class="cover small"><div class="ct">${esc(it.title)}</div>${it.coverUrl ? `<img src="${it.coverUrl}" alt="">` : ''}</div>
          <div class="imp-fields">
            <input class="imp-title" value="${esc(it.title)}" ${selectable(it) ? '' : 'disabled'}>
            <input class="imp-author" value="${esc(it.author)}" placeholder="作者" ${selectable(it) ? '' : 'disabled'}>
            <div class="imp-row">
              <select class="imp-cat" ${selectable(it) ? '' : 'disabled'}>${catOptions(it.top, it.sub)}</select>
              <span class="bc-sub">${it.format.toUpperCase()} · ${fmtSize(it.size)}</span>
              <button class="chip imp-remove">移除</button>
            </div>
            <p class="bc-sub">${esc(it.reason)}${it.mergeHint && it.state === 'ready' ? ' · 同书多格式，将合并' : ''}${stateText[it.state] ? ' · ' + stateText[it.state] : ''}${it.error ? ' · ' + esc(it.error) : ''}</p>
          </div>
        </div>`).join('')}</div>
      ${importItems.length > shown.length ? `<button class="load-more" id="impMore">加载更多（${shown.length} / ${importItems.length}）</button>` : ''}
      <button class="primary-btn wide" id="impCommit">确认入库（${importItems.filter(i => i.checked && selectable(i)).length} 本）</button>`;
    const sync = () => {
      box.querySelectorAll('.preview-item').forEach(el => {
        const it = importItems.find(x => x.key === el.dataset.key);
        if (!it) return;
        it.title = el.querySelector('.imp-title').value.trim() || it.title;
        it.author = el.querySelector('.imp-author').value.trim();
        const [t, s] = el.querySelector('.imp-cat').value.split('|');
        it.top = t; it.sub = s || '';
        it.checked = el.querySelector('.imp-check').checked;
      });
    };
    box.querySelectorAll('.imp-remove').forEach(btn => btn.onclick = () => {
      sync();
      const key = btn.closest('.preview-item').dataset.key;
      importItems = importItems.filter(x => x.key !== key);
      markDuplicates();
      renderImportPreview();
    });
    box.querySelector('#impSelAll').onclick = () => { sync(); importItems.forEach(i => { if (selectable(i)) i.checked = true; }); renderImportPreview(); };
    box.querySelector('#impSelPending').onclick = () => { sync(); importItems.forEach(i => { i.checked = i.state === 'ready' && i.top === '待确认'; }); renderImportPreview(); };
    box.querySelector('#impBatchCat').onchange = e => {
      if (!e.target.value) return;
      sync();
      const [t, s] = e.target.value.split('|');
      importItems.forEach(i => { if (i.checked && selectable(i)) { i.top = t; i.sub = s; } });
      renderImportPreview();
    };
    const more = box.querySelector('#impMore');
    if (more) more.onclick = () => { sync(); previewShown += PAGE_SIZE; renderImportPreview(); };
    box.querySelector('#impCommit').onclick = async () => { sync(); await commitImport(); };
    box.querySelector('#impGoHome')?.addEventListener('click', () => show({ name: 'home' }));
  }
  async function commitImport() {
    const todo = importItems.filter(i => i.checked && (i.state === 'ready' || i.state === 'migrate'));
    if (!todo.length) return ctx.toast('没有要入库的书');
    const bar = root.querySelector('#importProgress');
    const summary = { added: 0, merged: 0, migrated: 0,
      duplicate: importItems.filter(i => i.state === 'duplicate').length,
      failed: importItems.filter(i => i.state === 'error').length };
    let done = 0;
    for (const it of todo) {
      let book = null, isNew = false, meta = null;
      try {
        if (it.state === 'migrate') {
          // 旧副本转引用：先确认原文件可读，再改记录，最后删副本回收空间
          const existing = fileMetas.find(f => f.id === it.migrateFileId);
          if (!existing || !it.desc.ref) throw new Error('要转引用的旧书找不到了');
          const missing = await nativeCheckRefs([it.desc.ref.uri]);
          if (missing.length) throw new Error('原文件读不出来，保留旧副本');
          const oldPath = existing.nativePath;
          Object.assign(existing, {
            source: 'ref', refUri: it.desc.ref.uri, relativePath: it.relativePath,
            lastModified: it.lastModified, fingerprint: it.fingerprint,
            name: it.name, size: it.size, missing: false,
          });
          delete existing.nativePath;
          await idbPut('fileMeta', existing);
          if (oldPath) await deleteNativeFile(oldPath);
          summary.migrated++;
          it.state = 'merged';
        } else {
          const key = normKey(it.title, it.author);
          book = books.find(b => normKey(b.title, b.author) === key);
          isNew = !book;
          if (!book) {
            book = { id: uid(), title: it.title, author: it.author, description: it.description,
              subjects: it.subjects, top: it.top, sub: it.sub, hasCover: !!it.coverBlob,
              pinyin: pinyinOf(it.title) + ' ' + pinyinOf(it.author),
              createdAt: Date.now(), lastReadAt: 0, firstReadAt: 0, progress: null };
          }
          meta = { id: uid(), bookId: book.id, format: it.format, name: it.name,
            size: it.size, fingerprint: it.fingerprint, lastModified: it.lastModified,
            relativePath: it.relativePath, addedAt: Date.now(),
            ...(it.desc.ref
              ? { source: 'ref', refUri: it.desc.ref.uri }
              : { source: 'web' }) };
          // 引用模式不存本体；网页原型才存 File 到 IndexedDB
          if (!it.desc.ref) await idbPut('fileData', it.desc.file, meta.id);
          await idbPut('fileMeta', meta);
          if (isNew) {
            await saveBook(book);
            if (it.coverBlob) await idbPut('covers', it.coverBlob, book.id);
            books.push(book);
            summary.added++;
          } else {
            if (!book.hasCover && it.coverBlob) {
              book.hasCover = true;
              await idbPut('covers', it.coverBlob, book.id);
            }
            if (!book.description && it.description) book.description = it.description;
            await saveBook(book);
            summary.merged++;
          }
          fileMetas.push(meta);
          it.state = isNew ? 'done' : 'merged';
        }
      } catch (e) {
        if (meta) {
          await idbDel('fileMeta', meta.id).catch(() => {});
          if (!it.desc.ref) await idbDel('fileData', meta.id).catch(() => {});
        }
        if (isNew && book) {
          await idbDel('books', book.id).catch(() => {});
          await idbDel('covers', book.id).catch(() => {});
          books = books.filter(b => b.id !== book.id);
        }
        it.state = 'error'; it.error = e.message; summary.failed++;
      }
      if (it.coverUrl) { URL.revokeObjectURL(it.coverUrl); it.coverUrl = ''; }
      done++;
      if (bar) {
        bar.hidden = false;
        bar.innerHTML = `<div class="up-bar"><i style="width:${Math.round(done / todo.length * 100)}%"></i></div>
          <p class="bc-sub">正在入库 ${done} / ${todo.length}：${esc(it.title)}</p>`;
      }
      if (done % 8 === 0) await new Promise(r => setTimeout(r, 0));
    }
    importSummary = summary;
    importItems = importItems.filter(i => i.state === 'error');
    previewShown = PAGE_SIZE;
    await reload();
    await applyPendingBackup();
    ctx.toast(`入库完成：新增 ${summary.added} · 合并 ${summary.merged}${summary.migrated ? ` · 转引用 ${summary.migrated}` : ''} · 重复 ${summary.duplicate} · 失败 ${summary.failed}`);
    renderImportPreview();
  }

  /* ---------- 统计（独立页）/ 我的：用量 / 字体 / 导出 ---------- */
  function aggregateStats() {
    const agg = { total: 0, days: {}, pages: 0, chars: 0, dayPages: {}, dayChars: {}, perBook: new Map() };
    const add = (map, src) => { for (const [k, v] of Object.entries(src || {})) map[k] = (map[k] || 0) + v; };
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k.startsWith('jingpaiData:')) continue;
      try {
        const st = JSON.parse(localStorage.getItem(k) || '{}').stats || {};
        agg.total += st.totalSec || 0;
        agg.pages += st.pages || 0;
        agg.chars += st.chars || 0;
        add(agg.days, st.days); add(agg.dayPages, st.dayPages); add(agg.dayChars, st.dayChars);
        agg.perBook.set(k.slice('jingpaiData:'.length), st);
      } catch {}
    }
    return agg;
  }
  const fmtDur = sec => {
    sec = Math.floor(sec || 0);
    if (sec < 60) return sec + '秒';
    if (sec < 3600) return Math.floor(sec / 60) + '分钟';
    return Math.floor(sec / 3600) + '小时' + Math.floor(sec % 3600 / 60) + '分';
  };
  function heatmapHtml(days) {
    // 近一年热力图（见山式）：按周排格，点日期看当天时长
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const start = new Date(today); start.setDate(start.getDate() - 363);
    start.setDate(start.getDate() - start.getDay()); // 对齐周日
    const cells = [];
    for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
      const key = d.toLocaleDateString('sv-SE');
      const sec = days[key] || 0;
      const level = sec === 0 ? 0 : sec < 600 ? 1 : sec < 1800 ? 2 : sec < 3600 ? 3 : 4;
      cells.push(`<button class="heat-cell lv${level}" data-day="${key}" data-sec="${sec}" aria-label="${key}"></button>`);
    }
    return `<div class="heatmap">${cells.join('')}</div><p class="bc-sub" id="heatInfo">点格子看当天读了多久</p>`;
  }
  /* 阅读统计（照 Readest 参考图结构，数据真算）：
     时长卡周/月/年柱状图、活动卡全年热力图+读书日历、
     概览卡今天/速度/连续天数、全部时间卡+按书籍统计 */
  const statsState = { period: 'week', offset: 0, year: new Date().getFullYear() };
  const dayKey = d => d.toLocaleDateString('sv-SE');
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const fmtDurLong = sec => {
    sec = Math.floor(sec || 0);
    if (sec < 60) return `${sec} 秒`;
    if (sec < 3600) return `${Math.floor(sec / 60)} 分钟`;
    const m = Math.floor(sec % 3600 / 60);
    return `${Math.floor(sec / 3600)} 小时${m ? ' ' + m + ' 分钟' : ''}`;
  };
  const speedOf = (chars, sec) => sec >= 20 && chars > 0 ? Math.round(chars / (sec / 60)) : 0;
  function streaks(days) {
    const has = k => (days[k] || 0) > 0;
    let cur = 0;
    let d = new Date(); d.setHours(0, 0, 0, 0);
    if (!has(dayKey(d))) d = addDays(d, -1); // 今天还没读不算断
    while (has(dayKey(d))) { cur++; d = addDays(d, -1); }
    let best = 0, run = 0, prev = null;
    for (const k of Object.keys(days).filter(has).sort()) {
      const t = new Date(k + 'T00:00:00').getTime();
      run = prev !== null && t - prev === 86400000 ? run + 1 : 1;
      best = Math.max(best, run); prev = t;
    }
    return { cur, best };
  }
  function periodData(agg) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const { period, offset } = statsState;
    let bars = [], rangeLabel = '', elapsed = 1;
    if (period === 'week') {
      const start = addDays(today, -today.getDay() + offset * 7);
      const labels = ['日', '一', '二', '三', '四', '五', '六'];
      bars = labels.map((label, i) => ({ label, sec: agg.days[dayKey(addDays(start, i))] || 0 }));
      const end = addDays(start, 6);
      const f = d => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
      rangeLabel = `${f(start)} – ${f(end)}`;
      elapsed = offset === 0 ? today.getDay() + 1 : 7;
    } else if (period === 'month') {
      const base = new Date(today.getFullYear(), today.getMonth() + offset, 1);
      const n = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
      bars = Array.from({ length: n }, (_, i) => ({
        label: (i + 1) % 5 === 1 || i === n - 1 ? String(i + 1) : '',
        sec: agg.days[dayKey(new Date(base.getFullYear(), base.getMonth(), i + 1))] || 0,
      }));
      rangeLabel = `${base.getFullYear()} 年 ${base.getMonth() + 1} 月`;
      elapsed = offset === 0 ? today.getDate() : n;
    } else {
      const y = today.getFullYear() + offset;
      bars = Array.from({ length: 12 }, (_, m) => {
        let sec = 0;
        const n = new Date(y, m + 1, 0).getDate();
        for (let d = 1; d <= n; d++) sec += agg.days[dayKey(new Date(y, m, d))] || 0;
        return { label: `${m + 1}月`, sec };
      });
      rangeLabel = `${y} 年`;
      elapsed = offset === 0
        ? Math.floor((today - new Date(y, 0, 1)) / 86400000) + 1 : 365;
    }
    const total = bars.reduce((a, b) => a + b.sec, 0);
    return { bars, rangeLabel, total, avg: total / Math.max(1, elapsed) };
  }
  function viewStats() {
    const agg = aggregateStats();
    const todayKey = dayKey(new Date());
    const todaySec = agg.days[todayKey] || 0;
    const pd = periodData(agg);
    const maxBar = Math.max(1, ...pd.bars.map(b => b.sec));
    const year = statsState.year;
    let yearTotal = 0;
    const monthGrids = Array.from({ length: 12 }, (_, m) => {
      const n = new Date(year, m + 1, 0).getDate();
      const firstDow = new Date(year, m, 1).getDay();
      const cells = [];
      for (let i = 0; i < firstDow; i++) cells.push('<i class="act-cell empty"></i>');
      for (let d = 1; d <= n; d++) {
        const sec = agg.days[dayKey(new Date(year, m, d))] || 0;
        yearTotal += sec;
        const lv = sec === 0 ? 0 : sec < 600 ? 1 : sec < 1800 ? 2 : sec < 3600 ? 3 : 4;
        cells.push(`<i class="act-cell lv${lv}" title="${year}/${m + 1}/${d}"></i>`);
      }
      return `<div class="act-month"><span>${m + 1}月</span><div class="act-grid">${cells.join('')}</div></div>`;
    }).join('');
    const st = streaks(agg.days);
    const readBooks = books.filter(b => {
      const s = agg.perBook.get(b.id);
      return (s?.totalSec || 0) > 0 || (s?.pages || 0) > 0 || b.lastReadAt;
    }).length;
    const row = (label, val) => `<div class="stat-row"><span>${label}</span><b>${val}</b></div>`;
    shell('stats', `
      <div class="stats-head"><h1>阅读统计</h1></div>
      <div class="stat-sec-label">阅读时长</div>
      <section class="stat-card">
        <div class="stat-seg">${[['week', '周'], ['month', '月'], ['year', '年']].map(([k, n]) =>
          `<button data-period="${k}" class="${statsState.period === k ? 'on' : ''}">${n}</button>`).join('')}</div>
        <div class="stat-range"><span>${pd.rangeLabel}</span>
          <span class="stat-arrows">
            <button id="periodPrev" aria-label="上一段">‹</button>
            <button id="periodNext" aria-label="下一段" ${statsState.offset >= 0 ? 'disabled' : ''}>›</button>
          </span></div>
        <div class="stat-total">${fmtDurLong(pd.total)}</div>
        <div class="stat-avg">日均 ${fmtDurLong(pd.avg)}</div>
        <div class="bar-chart">${pd.bars.map(b => `
          <div class="bar-col"><div class="bar" style="height:${Math.max(0, b.sec / maxBar * 100)}%"></div>
          <span>${b.label}</span></div>`).join('')}</div>
      </section>
      <div class="stat-sec-label">活动</div>
      <section class="stat-card">
        <div class="stat-range"><span class="stat-year">${year}</span>
          <span class="stat-arrows">
            <button id="yearPrev" aria-label="上一年">‹</button>
            <button id="yearNext" aria-label="下一年" ${year >= new Date().getFullYear() ? 'disabled' : ''}>›</button>
          </span></div>
        <div class="act-months">${monthGrids}</div>
        <div class="act-foot"><span>${year} 年共 ${fmtDurLong(yearTotal)}</span>
          <span class="act-legend">少 ${[0, 1, 2, 3, 4].map(l => `<i class="act-cell lv${l}"></i>`).join('')} 更多</span></div>
        <button class="stat-entry" id="goCalendar">
          <span class="stat-entry-ic">▦</span>读书日历<span class="stat-entry-arrow">›</span></button>
      </section>
      <div class="stat-sec-label">概览</div>
      <section class="stat-card rows">
        ${row('今天', fmtDurLong(todaySec))}
        ${row('今日阅读速度', speedOf(agg.dayChars[todayKey] || 0, todaySec) + ' 字/分钟')}
        ${row('当前连续天数', st.cur + ' 天')}
        ${row('最长连续天数', st.best + ' 天')}
      </section>
      <div class="stat-sec-label">全部时间</div>
      <section class="stat-card rows">
        ${row('阅读时长', fmtDurLong(agg.total))}
        ${row('阅读速度', speedOf(agg.chars, agg.total) + ' 字/分钟')}
        ${row('书籍', readBooks)}
        ${row('页数', agg.pages)}
        <button class="stat-entry" id="goBookStats">
          <span class="stat-entry-ic">▤</span>按书籍统计<span class="stat-entry-arrow">›</span></button>
      </section>`);
    root.querySelectorAll('[data-period]').forEach(b => b.onclick = () => {
      statsState.period = b.dataset.period; statsState.offset = 0; viewStats();
    });
    root.querySelector('#periodPrev').onclick = () => { statsState.offset--; viewStats(); };
    root.querySelector('#periodNext').onclick = () => {
      if (statsState.offset < 0) { statsState.offset++; viewStats(); }
    };
    root.querySelector('#yearPrev').onclick = () => { statsState.year--; viewStats(); };
    root.querySelector('#yearNext').onclick = () => {
      if (statsState.year < new Date().getFullYear()) { statsState.year++; viewStats(); }
    };
    root.querySelector('#goCalendar').onclick = () => show({ name: 'statsCalendar' });
    root.querySelector('#goBookStats').onclick = () => show({ name: 'statsBooks' });
  }
  function viewStatsCalendar() {
    const agg = aggregateStats();
    const days = Object.keys(agg.days).filter(k => agg.days[k] > 0).sort().reverse();
    const weekNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    shell('stats', `
      <div class="list-head"><button class="back-btn" id="calBack">‹</button><h2>读书日历</h2></div>
      ${days.length ? days.map(k => {
        const d = new Date(k + 'T00:00:00');
        const titles = books.filter(b => (agg.perBook.get(b.id)?.days?.[k] || 0) > 0)
          .map(b => b.title);
        return `<div class="cal-day">
          <div class="cal-day-head"><b>${k} ${weekNames[d.getDay()]}</b>
            <span>${fmtDurLong(agg.days[k])}</span></div>
          <p class="bc-sub">${agg.dayPages[k] || 0} 页 · 约 ${agg.dayChars[k] || 0} 字${titles.length ? ' · ' + esc(titles.join('、')) : ''}</p>
        </div>`;
      }).join('') : '<div class="drawer-empty">还没有阅读记录</div>'}`);
    root.querySelector('#calBack').onclick = () => goBack();
  }
  function viewStatsBooks() {
    const agg = aggregateStats();
    const list = books.map(b => ({ b, s: agg.perBook.get(b.id) || {} }))
      .sort((a, b) => (b.s.totalSec || 0) - (a.s.totalSec || 0));
    shell('stats', `
      <div class="list-head"><button class="back-btn" id="bsBack">‹</button><h2>按书籍统计</h2></div>
      ${list.length ? list.map(({ b, s }) => `
        <div class="book-row" data-book="${b.id}" role="button" tabindex="0">
          ${coverHtml(b, 'small')}
          <span class="br-main"><span class="bc-title">${esc(b.title)}</span>
          <span class="bc-sub">${fmtDurLong(s.totalSec || 0)} · ${s.pages || 0} 页 · 已读 ${progressText(b)}</span></span>
          <span class="bc-progress">${speedOf(s.chars || 0, s.totalSec || 0) || ''}${speedOf(s.chars || 0, s.totalSec || 0) ? ' 字/分' : ''}</span>
        </div>`).join('') : '<div class="drawer-empty">还没有书</div>'}`);
    root.querySelector('#bsBack').onclick = () => goBack();
  }
  /* ---------- 我的（照 Reeden 参考分组卡片）：笔记/标签/分类/生词/书单/作者/
     听书/翻译/词典/外观/配色/阅读主题/字体/存储/关于，全部真生效 ---------- */
  const lsJson = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') ?? d; } catch { return d; } };
  const lsSet = (k, v) => localStorage.setItem(k, JSON.stringify(v));
  const allCategories = () => {
    const custom = lsJson('jingpaiCustomCats', {});
    const out = {};
    for (const [top, subs] of Object.entries(CATEGORIES)) out[top] = [...subs, ...(custom[top] || [])];
    return out;
  };
  const meBookData = id => lsJson(`jingpaiData:${id}`, {});
  const allNotes = () => books.flatMap(b => (meBookData(b.id).highlights || [])
    .map(h => ({ ...h, bookId: b.id, bookTitle: b.title })))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
  const meRow = (icon, label, sub, kind) => `
    <button class="me-item" data-me="${kind}">
      <span class="me-ic">${icon}</span>
      <span class="me-item-main"><b>${label}</b>${sub ? `<span>${sub}</span>` : ''}</span>
      <span class="me-chev">›</span>
    </button>`;
  const ME_ICONS = {
    gift: 'M4 10h16v11H4Z M12 10v11M4 10V6h16v4 M12 6a3 3 0 1 1 3-3c0 2-3 3-3 3Zm0 0a3 3 0 1 0-3-3c0 2 3 3 3 3Z',
    sync: 'M20 12a8 8 0 1 1-2.3-5.6M20 3v4h-4',
    reading: 'M4 6.5C6 5 9 4.5 12 6.5c3-2 6-1.5 8 0v13c-2-1.5-5-2-8 0-3-2-6-1.5-8 0Z M12 6.5v13',
    note: 'M6 3.5h12V21l-6-4.2L6 21Z', tag: 'M4 4h7l9 9-7 7-9-9Z M8 8h.01',
    cat: 'M4 5h16M4 12h16M4 19h10', word: 'M5 4h14v16H5Z M9 8h6M9 12h6',
    list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
    author: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M4 21c1.4-3.6 4.4-5.4 8-5.4s6.6 1.8 8 5.4',
    tts: 'M4 15v-2a8 8 0 0 1 16 0v2 M3 14h4.5v7H3Z M16.5 14H21v7h-4.5Z',
    trans: 'M4 6h9M8.5 4v2c0 3.5-2.3 6.8-5 8.5M6 9.5c1.2 2.6 3.8 5 6.5 6.2 M13 21l4.5-10L22 21M14.8 17h5.4',
    dict: 'M5 3.5h13v17H5Z M5 17.5h13 M9 7.5h6',
    look: 'M12 3a9 9 0 1 0 9 9 M12 3v18 M12 7a5 5 0 0 1 0 10',
    color: 'M12 3a9 9 0 1 0 0 18c1.4 0 2-1 1.4-2.2-.7-1.4.3-2.8 1.9-2.8H18a3 3 0 0 0 3-3c0-5-4-10-9-10Z',
    theme: 'M4 6.5C6 5 9 4.5 12 6.5c3-2 6-1.5 8 .0v13c-2-1.5-5-2-8 0-3-2-6-1.5-8 0Z M12 6.5v13',
    font: 'M5 20 12 4l7 16M7.6 14h8.8',
    storage: 'M4 7a8 3 0 0 1 16 0v10a8 3 0 0 1-16 0Z M4 7v10 M4 12a8 3 0 0 0 16 0 M20 7v10',
    about: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z M12 11v6M12 7.5h.01',
  };
  const meIcon = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ME_ICONS[k]}"/></svg>`;

  const profileOf = () => lsJson('jingpaiProfile', { name: '', avatar: '' });
  const lastBackupText = () => {
    const t = Number(localStorage.getItem('jingpaiLastBackupAt') || 0);
    if (!t) return '从未备份';
    const d = new Date(t);
    return `上次备份 ${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  async function exportBackup() {
    const data = {};
    for (const b of books) data[b.id] = meBookData(b.id);
    const backup = {
      app: 'jingpai-reader', kind: 'backup', version: 2,
      exportedAt: new Date().toISOString(), appVersion: ctx.appVersion || '',
      profile: profileOf(), settings: { ...ctx.settings },
      local: { words: lsJson('jingpaiWords', []), booklists: lsJson('jingpaiBooklists', []),
        customCats: lsJson('jingpaiCustomCats', {}), pendingTags: lsJson('jingpaiPendingTags', []) },
      books: books.map(b => { const { _coverUrl, _fileSize, ...rest } = b;
        return { ...rest, files: filesOf(b.id).map(({ nativePath, ...f }) => f) }; }),
      data,
    };
    const text = JSON.stringify(backup, null, 2);
    const d = new Date();
    const name = `jingpai-backup-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
    // App 内走系统保存对话框选位置（WebView a.download 不落地）；网页版走下载
    const native = await nativeSaveTextFile(name, text);
    if (native) {
      if (!native.saved) return false; // 用户取消，不记上次备份时间
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }
    localStorage.setItem('jingpaiLastBackupAt', String(Date.now()));
    return true;
  }
  // 备份里没对上的书先存 pending，用户之后导入书文件夹时自动按
  // 指纹/文件名+大小/书名作者对上，恢复进度书签（换机流程）。
  async function applyPendingBackup() {
    let pending = [];
    try { pending = JSON.parse(localStorage.getItem('jingpaiPendingBackup') || '[]'); } catch {}
    if (!pending.length) return 0;
    let applied = 0;
    const rest = [];
    for (const entry of pending) {
      const bb = entry.book;
      const match = books.find(b => b.id === bb.id)
        || books.find(b => normKey(b.title, b.author) === normKey(bb.title, bb.author))
        || books.find(b => filesOf(b.id).some(f => (bb.files || []).some(bf =>
          (bf.fingerprint && f.fingerprint === bf.fingerprint)
          || (bf.name === f.name && bf.size === f.size))));
      if (!match) { rest.push(entry); continue; }
      for (const f of ['progress', 'firstReadAt', 'lastReadAt', 'tags', 'top', 'sub', 'description'])
        if (bb[f] !== undefined) match[f] = bb[f];
      await saveBook(match);
      if (entry.data) lsSet(`jingpaiData:${match.id}`, entry.data);
      applied++;
    }
    if (rest.length) localStorage.setItem('jingpaiPendingBackup', JSON.stringify(rest));
    else localStorage.removeItem('jingpaiPendingBackup');
    if (applied) await reload();
    return applied;
  }
  async function importBackup(file) {
    const backup = JSON.parse(await file.text());
    if (backup?.app !== 'jingpai-reader' || backup?.kind !== 'backup')
      throw new Error('不是精排阅读的备份文件');
    if (backup.profile) lsSet('jingpaiProfile', backup.profile);
    if (backup.settings) {
      Object.assign(ctx.settings, backup.settings);
      ctx.persistSettings(); ctx.applyAppearance?.();
    }
    const localMap = { words: 'jingpaiWords', booklists: 'jingpaiBooklists',
      customCats: 'jingpaiCustomCats', pendingTags: 'jingpaiPendingTags' };
    for (const [k, key] of Object.entries(localMap))
      if (backup.local?.[k] !== undefined) lsSet(key, backup.local[k]);
    let restored = 0, skipped = 0, recreated = 0;
    const pending = [];
    for (const bb of backup.books || []) {
      let match = books.find(b => b.id === bb.id)
        || books.find(b => normKey(b.title, b.author) === normKey(bb.title, bb.author))
        || books.find(b => filesOf(b.id).some(f => (bb.files || []).some(bf =>
          (bf.fingerprint && f.fingerprint === bf.fingerprint)
          || (bf.name === f.name && bf.size === f.size))));
      if (!match && (bb.files || []).some(f => f.refUri)) {
        // 备份带引用信息：同机直接重建书记录可用；换机 Uri 失效会标丢失，
        // 重新选择文件夹按文件名+大小关联即可，进度都在。
        const { files: bfiles, ...bookRest } = bb;
        match = { ...bookRest };
        await saveBook(match);
        books.push(match);
        for (const bf of bfiles) {
          const meta = { ...bf, bookId: match.id, source: 'ref', missing: false };
          await idbPut('fileMeta', meta);
          fileMetas.push(meta);
        }
        recreated++;
      }
      if (!match) {
        skipped++;
        pending.push({ book: bb, data: backup.data?.[bb.id] || null });
        continue;
      }
      for (const f of ['progress', 'firstReadAt', 'lastReadAt', 'tags', 'top', 'sub', 'description'])
        if (bb[f] !== undefined) match[f] = bb[f];
      await saveBook(match);
      if (backup.data?.[bb.id]) lsSet(`jingpaiData:${match.id}`, backup.data[bb.id]);
      restored++;
    }
    if (pending.length) {
      let old = [];
      try { old = JSON.parse(localStorage.getItem('jingpaiPendingBackup') || '[]'); } catch {}
      localStorage.setItem('jingpaiPendingBackup', JSON.stringify([...old, ...pending]));
    }
    await reload();
    if (isNative()) checkMissingRefs();
    return { restored, skipped, recreated };
  }
  async function viewMe() {
    const totalBytes = fileMetas.filter(f => sourceOf(f) !== 'ref')
      .reduce((s, f) => s + (f.size || 0), 0);
    const notes = allNotes().length;
    const words = lsJson('jingpaiWords', []).length;
    const lists = lsJson('jingpaiBooklists', []).length;
    const authors = new Set(books.map(b => b.author || '佚名')).size;
    const mr = myReadingItems();
    const mrCount = k => mr.filter(x => x.status === k).length;
    const profile = profileOf();
    shell('me', `
      <div class="page-head"><h1>我的</h1></div>
      <button class="me-profile" data-me="profile">
        <span class="me-avatar">${profile.avatar
          ? `<img src="${profile.avatar}" alt="">`
          : esc((profile.name || '书').slice(0, 1))}</span>
        <span class="me-profile-name">${esc(profile.name || '书友')}</span>
        <span class="me-chev">›</span>
      </button>
      <button class="me-premium" data-me="premium">
        <span class="me-ic">${meIcon('gift')}</span>
        <span class="me-item-main"><b>高级功能已全部解锁</b><span>本地免费 · 无需开通会员</span></span>
        <span class="me-premium-tag">已解锁</span>
      </button>
      <div class="me-duo">
        <button class="me-duo-card" data-me="sync">
          <span class="me-ic">${meIcon('sync')}</span>
          <span class="me-duo-main"><b>同步</b><span>${lastBackupText()}</span></span>
        </button>
        <button class="me-duo-card" data-me="notes">
          <span class="me-ic">${meIcon('note')}</span>
          <span class="me-duo-main"><b>笔记</b><span>${notes} 条</span></span>
        </button>
      </div>
      <div class="me-stats">
        <div><b>${books.length}</b><span>本书</span></div>
        <div><b>${fileMetas.length}</b><span>个文件</span></div>
        <div><b>${fmtSize(totalBytes)}</b><span>占用空间</span></div>
      </div>
      <section class="me-group">
        ${meRow(meIcon('reading'), '我的阅读', mr.length ? `${mr.length} 本 · 在读 ${mrCount('reading')} · 搁置 ${mrCount('shelved')} · 读完 ${mrCount('finished')}` : '还没有阅读记录', 'myreading')}
        ${meRow(meIcon('tag'), '标签管理', '', 'tags')}
        ${meRow(meIcon('cat'), '分类管理', '', 'cats')}
        ${meRow(meIcon('word'), '生词管理', words ? `${words} 个生词` : '选字时可收藏生词', 'words')}
        ${meRow(meIcon('list'), '书单管理', lists ? `${lists} 个书单` : '', 'booklists')}
        ${meRow(meIcon('author'), '作者管理', `${authors} 位作者`, 'authors')}
      </section>
      <section class="me-group">
        ${meRow(meIcon('tts'), '听书', '选一本书开始朗读', 'listen')}
        ${meRow(meIcon('trans'), '翻译引擎', ctx.settings.translateEngineName || '百度翻译', 'translate')}
        ${meRow(meIcon('dict'), '词典管理', ctx.settings.dictEngineName || '汉典 / 有道', 'dict')}
      </section>
      <section class="me-group">
        ${meRow(meIcon('look'), '应用外观', { light: '浅色', dark: '深色', system: '跟随系统' }[ctx.settings.appearance || 'light'], 'appearance')}
        ${meRow(meIcon('color'), '主题配色', '', 'accent')}
        ${meRow(meIcon('theme'), '阅读主题', '', 'readtheme')}
        ${meRow(meIcon('font'), '字体管理', esc(ctx.fontName()), 'font')}
      </section>
      <section class="me-group">
        ${meRow(meIcon('storage'), '存储管理', fmtSize(totalBytes), 'storage')}
        ${meRow(meIcon('about'), '关于', `精排阅读 v${ctx.appVersion || ''}`, 'about')}
      </section>`);
    root.querySelectorAll('[data-me]').forEach(b => b.onclick = () => show({ name: 'meSub', kind: b.dataset.me }));
  }
  function meSubShell(title, inner) {
    shell('me', `<div class="sub-head"><button class="sub-back" id="meBack" aria-label="返回">‹</button><h1>${title}</h1><span></span></div>${inner}`);
    root.querySelector('#meBack').onclick = () => goBack();
  }
  const bookRowsHtml = list => list.length
    ? `<div class="book-list">${list.map(bookRow).join('')}</div>`
    : '<div class="drawer-empty">这里还没有书</div>';

  /* ---------- 我的阅读（照 Reeden 参考图）：全部/在读/搁置/读完 + 搜索 +
     按开始阅读年月分组的时间线卡片，点卡继续阅读。数据真算：
     开始时间用 firstReadAt（打开书时记录）；旧书没有的用最早阅读记录
     （统计日期/书签/笔记）兜底，再没有用添加时间，卡片上注明。
     搁置 = 读过、没读完、30 天没读。 ---------- */
  const myReadingState = { tab: 'all', q: '', collapsed: new Set() };
  function myReadingItems() {
    const now = Date.now(), DAY = 86400000;
    const out = [];
    for (const b of books) {
      const data = meBookData(b.id);
      const st = data.stats || {};
      const dayKeys = Object.keys(st.days || {}).filter(k => st.days[k] > 0).sort();
      const marks = [...(data.bookmarks || []), ...(data.highlights || [])]
        .map(x => x.at || 0).filter(Boolean);
      const pct = b.progress?.percent || 0;
      const read = pct > 0 || b.lastReadAt || b.firstReadAt || dayKeys.length
        || (st.totalSec || 0) > 0 || (st.pages || 0) > 0 || marks.length;
      if (!read) continue;
      let first = b.firstReadAt || 0, firstNote = '';
      if (!first) {
        const cand = [
          ...(dayKeys.length ? [new Date(dayKeys[0] + 'T12:00:00').getTime()] : []),
          ...(marks.length ? [Math.min(...marks)] : []),
        ].filter(Boolean);
        if (cand.length) { first = Math.min(...cand); firstNote = '按最早记录'; }
        else { first = b.createdAt || now; firstNote = '按添加时间'; }
      }
      const last = Math.max(b.lastReadAt || 0, b.progress?.updatedAt || 0,
        ...(dayKeys.length ? [new Date(dayKeys[dayKeys.length - 1] + 'T23:59:59').getTime()] : []),
        ...(marks.length ? [Math.max(...marks)] : []), first);
      const status = pct >= 99 ? 'finished'
        : now - last > 30 * DAY ? 'shelved' : 'reading';
      out.push({ b, pct, first, firstNote, last, status,
        chars: st.chars || 0, totalSec: st.totalSec || 0 });
    }
    return out.sort((x, y) => y.first - x.first || y.last - x.last);
  }
  const fmtChars = n => !n ? '' : n >= 10000
    ? (Math.round(n / 1000) / 10).toFixed(1).replace(/\.0$/, '') + ' 万字'
    : n + ' 字';
  function viewMyReading() {
    const items = myReadingItems();
    const counts = { all: items.length,
      reading: items.filter(x => x.status === 'reading').length,
      shelved: items.filter(x => x.status === 'shelved').length,
      finished: items.filter(x => x.status === 'finished').length };
    shell('me', `
      <div class="mr-head">
        <button class="sub-back" id="mrBack" aria-label="返回">‹</button>
        <h1>我的阅读</h1><span></span>
      </div>
      <div class="mr-tabs">${[['all', '全部'], ['reading', '在读'], ['shelved', '搁置'], ['finished', '读完']]
        .map(([k, n]) => `<button data-mr-tab="${k}" class="${myReadingState.tab === k ? 'on' : ''}">${n} <span>${counts[k]}</span></button>`).join('')}
      </div>
      <label class="mr-search">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>
        <input id="mrQ" placeholder="搜索 ${counts.all} 本书" value="${esc(myReadingState.q)}">
      </label>
      <div id="mrList"></div>`);
    root.querySelector('#mrBack').onclick = () => goBack();
    const listEl = root.querySelector('#mrList');
    function renderList() {
      root.querySelectorAll('[data-mr-tab]').forEach(el =>
        el.classList.toggle('on', el.dataset.mrTab === myReadingState.tab));
      const q = myReadingState.q.trim().toLowerCase();
      const list = items.filter(x =>
        (myReadingState.tab === 'all' || x.status === myReadingState.tab)
        && (!q || x.b.title.toLowerCase().includes(q)
          || (x.b.author || '').toLowerCase().includes(q)
          || (x.b.pinyin || '').toLowerCase().includes(q)));
      if (!list.length) {
        listEl.innerHTML = `<div class="drawer-empty">${q ? '没搜到这本书'
          : myReadingState.tab === 'all' ? '还没有阅读记录，打开一本书开始读吧'
          : '这里还没有书'}</div>`;
        return;
      }
      // 按开始阅读的年/月分组（新到旧），年和月都可折叠
      const years = new Map();
      for (const x of list) {
        const d = new Date(x.first), y = d.getFullYear(), m = d.getMonth() + 1;
        if (!years.has(y)) years.set(y, new Map());
        if (!years.get(y).has(m)) years.get(y).set(m, []);
        years.get(y).get(m).push(x);
      }
      const card = x => {
        const d = new Date(x.first);
        const meta = [`${d.getMonth() + 1}月开始阅读${x.firstNote ? '（' + x.firstNote + '）' : ''}`,
          fmtChars(x.chars), x.totalSec ? fmtDurLong(x.totalSec) : ''].filter(Boolean).join(' · ');
        return `<button class="mr-card" data-mr-book="${x.b.id}">
          <span class="mr-card-main">
            <span class="mr-pct">读到 <b>${(Math.min(100, x.pct)).toFixed(1)}%</b></span>
            <span class="mr-title">${esc(x.b.title)}</span>
            <span class="mr-meta">${meta}</span>
          </span>
          ${coverHtml(x.b, 'mr-cover')}
        </button>`;
      };
      listEl.innerHTML = [...years.entries()].map(([y, months]) => {
        const yCount = [...months.values()].reduce((s, a) => s + a.length, 0);
        const yKey = 'y' + y, yClosed = myReadingState.collapsed.has(yKey);
        return `<div class="mr-year">
          <button class="mr-group-head year" data-mr-fold="${yKey}">
            <i class="mr-dot on"></i><b>${y}年</b><span class="mr-chev ${yClosed ? '' : 'open'}">⌄</span><span class="mr-count">${yCount}</span>
          </button>
          ${yClosed ? '' : [...months.entries()].map(([m, arr]) => {
            const mKey = `m${y}-${m}`, mClosed = myReadingState.collapsed.has(mKey);
            return `<button class="mr-group-head" data-mr-fold="${mKey}">
                <i class="mr-dot"></i><b>${m}月</b><span class="mr-chev ${mClosed ? '' : 'open'}">⌄</span><span class="mr-count">${arr.length}</span>
              </button>
              ${mClosed ? '' : `<div class="mr-cards">${arr.map(card).join('')}</div>`}`;
          }).join('')}
        </div>`;
      }).join('')
        + (items.some(x => x.firstNote)
          ? '<p class="mr-note">旧书没有记录开始时间，按最早阅读记录或添加时间估算，卡片上已注明。</p>' : '');
      listEl.querySelectorAll('[data-mr-fold]').forEach(el => el.onclick = () => {
        const k = el.dataset.mrFold;
        myReadingState.collapsed.has(k) ? myReadingState.collapsed.delete(k)
          : myReadingState.collapsed.add(k);
        renderList();
      });
      listEl.querySelectorAll('[data-mr-book]').forEach(el => el.onclick = () => {
        const b = books.find(x => x.id === el.dataset.mrBook);
        if (b) openBookFile(b, b.progress?.format); // 点卡继续阅读
      });
      observeCovers(listEl);
    }
    root.querySelectorAll('[data-mr-tab]').forEach(el => el.onclick = () => {
      myReadingState.tab = el.dataset.mrTab; renderList();
    });
    root.querySelector('#mrQ').addEventListener('input', e => {
      myReadingState.q = e.target.value; renderList();
    });
    renderList();
  }
  async function viewMeSub(kind, arg) {
    const S = ctx.settings;
    if (kind === 'profile') {
      const profile = profileOf();
      meSubShell('头像昵称', `
        <div class="me-profile-edit">
          <span class="me-avatar big">${profile.avatar
            ? `<img src="${profile.avatar}" alt="">` : esc((profile.name || '书').slice(0, 1))}</span>
          <button class="chip on" id="avatarPick">换头像</button>
          ${profile.avatar ? '<button class="chip" id="avatarClear">恢复默认</button>' : ''}
        </div>
        <div class="me-form"><input id="nickInput" placeholder="昵称" maxlength="20"
          value="${esc(profile.name || '')}"><button class="chip on" id="nickSave">保存</button></div>
        <div class="drawer-empty" style="padding-top:14px">头像和昵称只保存在本机</div>
        <input type="file" id="avatarFile" accept="image/*" hidden>`);
      const fileInput = root.querySelector('#avatarFile');
      root.querySelector('#avatarPick').onclick = () => fileInput.click();
      fileInput.onchange = async () => {
        const f = fileInput.files[0]; if (!f) return;
        try {
          const bmp = await createImageBitmap(f);
          const side = Math.min(bmp.width, bmp.height);
          const c = document.createElement('canvas'); c.width = c.height = 256;
          c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2,
            side, side, 0, 0, 256, 256);
          const p = profileOf();
          p.avatar = c.toDataURL('image/jpeg', 0.85);
          lsSet('jingpaiProfile', p);
          ctx.toast('头像已保存，只在本机');
          viewMeSub('profile');
        } catch { ctx.toast('这张图片读不出来，换一张试试'); }
      };
      root.querySelector('#avatarClear')?.addEventListener('click', () => {
        const p = profileOf(); p.avatar = ''; lsSet('jingpaiProfile', p);
        viewMeSub('profile');
      });
      root.querySelector('#nickSave').onclick = () => {
        const p = profileOf();
        p.name = root.querySelector('#nickInput').value.trim();
        lsSet('jingpaiProfile', p);
        ctx.toast('昵称已保存');
        viewMeSub('profile');
      };
    } else if (kind === 'premium') {
      meSubShell('高级功能', `<section class="me-group">
        ${['精排版式原样保留', '仿真卷页翻页', '朗读与定时关闭', '划线笔记与生词',
          '阅读统计与我的阅读', '标签 / 书单 / 分类管理', '自备字体导入', '本地备份与恢复']
          .map(n => `<div class="me-item static"><span class="me-item-main"><b>${n}</b></span>
            <span class="me-check">✓ 已解锁</span></div>`).join('')}
        </section>
        <div class="drawer-empty" style="padding-top:16px">全部功能本地免费使用，没有会员、没有收费。</div>`);
    } else if (kind === 'sync') {
      meSubShell('同步 · 本地备份', `<section class="me-group">
        <div class="me-item static"><span class="me-item-main"><b>上次备份</b>
          <span>${lastBackupText().replace('上次备份 ', '')}</span></span></div>
        <button class="me-item" id="backupExport"><span class="me-item-main"><b>导出备份</b>
          <span>进度、笔记、统计、设置、头像昵称打包成一个文件</span></span><span class="me-chev">›</span></button>
        <button class="me-item" id="backupImport"><span class="me-item-main"><b>导入备份</b>
          <span>选之前导出的备份文件恢复</span></span><span class="me-chev">›</span></button>
        </section>
        <div class="drawer-empty" style="padding:16px 18px;line-height:1.7">
          备份不含书籍文件本体，带引用位置信息。同机恢复直接可用；换手机先导入备份，再选书文件夹重新关联，
          进度和笔记会按书名对上恢复。</div>
        <input type="file" id="backupFile" accept=".json,application/json" hidden>`);
      root.querySelector('#backupExport').onclick = async () => {
        try {
          const done = await exportBackup();
          if (done) { ctx.toast('备份文件已导出，存好它'); viewMeSub('sync'); }
        } catch (e) { ctx.toast('导出失败：' + (e.message || e)); }
      };
      const fileInput = root.querySelector('#backupFile');
      root.querySelector('#backupImport').onclick = () => fileInput.click();
      fileInput.onchange = async () => {
        const f = fileInput.files[0]; if (!f) return;
        try {
          const r = await importBackup(f);
          ctx.toast(`恢复完成：${r.restored} 本对上${r.skipped ? `，${r.skipped} 本等导入书文件夹后自动对上` : ''}`);
          viewMeSub('sync');
        } catch (e) { ctx.toast('导入失败：' + e.message); }
      };
    } else if (kind === 'myreading') { viewMyReading(); return; }
    if (kind === 'notes') {
      const notes = allNotes();
      meSubShell('笔记', notes.length ? `<div class="me-note-list">${notes.map((n, i) => `
        <button class="me-note" data-note="${i}">
          <span class="hl-dot" style="background:${{ yellow: '#f5d76e', green: '#9fd8a8', blue: '#9ec5f0', pink: '#f2b8c6' }[n.color] || '#f5d76e'}"></span>
          <span class="me-note-main"><b>${esc(n.text || '')}</b>
          ${n.note ? `<span class="me-note-text">${esc(n.note)}</span>` : ''}
          <span class="bc-sub">${esc(n.bookTitle)}${n.chapterTitle ? ' · ' + esc(n.chapterTitle) : ''}</span></span>
        </button>`).join('')}</div>`
        : '<div class="drawer-empty">还没有笔记，阅读时长按选字即可划线</div>');
      root.querySelectorAll('[data-note]').forEach(el => el.onclick = () => {
        const n = notes[Number(el.dataset.note)];
        const b = books.find(x => x.id === n.bookId);
        if (b) openBookFile(b, b.progress?.format, n.section ?? null);
      });
    } else if (kind === 'tags') {
      const tags = [...new Set(books.flatMap(b => b.tags || []))];
      meSubShell('标签管理', `
        <div class="me-form"><input id="tagNew" placeholder="新标签名"><button class="chip on" id="tagAdd">添加</button></div>
        ${tags.length ? `<section class="me-group">${tags.map(t => `
          <div class="me-item static"><span class="me-item-main"><b>${esc(t)}</b>
            <span>${books.filter(b => (b.tags || []).includes(t)).length} 本</span></span>
            <button class="chip" data-tag-books="${esc(t)}">看书</button>
            <button class="chip" data-tag-assign="${esc(t)}">选书</button>
            <button class="chip danger-chip" data-tag-del="${esc(t)}">删除</button></div>`).join('')}</section>`
        : '<div class="drawer-empty">还没有标签，先在上面添加</div>'}`);
      root.querySelector('#tagAdd').onclick = () => {
        const t = root.querySelector('#tagNew').value.trim();
        if (!t) return;
        if (tags.includes(t)) return ctx.toast('标签已存在');
        // 空标签先记在本地，选书后落到书上
        const pending = lsJson('jingpaiPendingTags', []);
        if (!pending.includes(t)) { pending.push(t); lsSet('jingpaiPendingTags', pending); }
        ctx.toast('标签已添加，点「选书」给书打上');
        viewMeSub('tags');
      };
      const pending = lsJson('jingpaiPendingTags', []).filter(t => !tags.includes(t));
      if (pending.length) {
        const sec = document.createElement('section');
        sec.className = 'me-group';
        sec.innerHTML = pending.map(t => `<div class="me-item static"><span class="me-item-main"><b>${esc(t)}</b><span>0 本</span></span>
          <button class="chip" data-tag-assign="${esc(t)}">选书</button>
          <button class="chip danger-chip" data-tag-del="${esc(t)}">删除</button></div>`).join('');
        root.querySelector('#shelfScroll').appendChild(sec);
      }
      root.querySelectorAll('[data-tag-books]').forEach(el => el.onclick = () =>
        show({ name: 'meSub', kind: 'tagBooks', arg: el.dataset.tagBooks }));
      root.querySelectorAll('[data-tag-assign]').forEach(el => el.onclick = () =>
        show({ name: 'meSub', kind: 'tagAssign', arg: el.dataset.tagAssign }));
      root.querySelectorAll('[data-tag-del]').forEach(el => el.onclick = async () => {
        const t = el.dataset.tagDel;
        for (const b of books) if ((b.tags || []).includes(t)) { b.tags = b.tags.filter(x => x !== t); await saveBook(b); }
        lsSet('jingpaiPendingTags', lsJson('jingpaiPendingTags', []).filter(x => x !== t));
        ctx.toast('标签已删除');
        viewMeSub('tags');
      });
    } else if (kind === 'tagBooks') {
      meSubShell(`标签 · ${esc(arg)}`, bookRowsHtml(books.filter(b => (b.tags || []).includes(arg))));
    } else if (kind === 'tagAssign') {
      meSubShell(`给书打「${esc(arg)}」`, books.length ? `<section class="me-group">${books.map(b => `
        <label class="me-item static"><span class="me-item-main"><b>${esc(b.title)}</b>
          <span>${esc(b.author || '佚名')}</span></span>
          <input type="checkbox" data-tag-book="${b.id}" ${(b.tags || []).includes(arg) ? 'checked' : ''}></label>`).join('')}</section>`
        : '<div class="drawer-empty">书架还是空的</div>');
      root.querySelectorAll('[data-tag-book]').forEach(el => el.onchange = async () => {
        const b = books.find(x => x.id === el.dataset.tagBook);
        b.tags = b.tags || [];
        if (el.checked && !b.tags.includes(arg)) b.tags.push(arg);
        if (!el.checked) b.tags = b.tags.filter(x => x !== arg);
        await saveBook(b);
        ctx.toast(el.checked ? '已打上标签' : '已去掉标签');
      });
    } else if (kind === 'cats') {
      const cats = allCategories();
      const count = (top, sub) => books.filter(b => b.top === top && b.sub === sub).length;
      meSubShell('分类管理', `
        ${Object.entries(cats).map(([top, subs]) => `<section class="me-group">
          <div class="me-group-title">${top}</div>
          ${subs.map(sub => `<button class="me-item" data-cat-go="${top}|${sub}">
            <span class="me-item-main"><b>${sub}</b><span>${count(top, sub)} 本</span></span>
            <span class="me-chev">›</span></button>`).join('')}
        </section>`).join('')}
        <section class="me-group"><div class="me-group-title">添加自定义分类</div>
          <div class="me-form">
            <select id="catTop">${Object.keys(cats).map(t => `<option>${t}</option>`).join('')}</select>
            <input id="catNew" placeholder="分类名">
            <button class="chip on" id="catAdd">添加</button>
          </div></section>`);
      root.querySelectorAll('[data-cat-go]').forEach(el => el.onclick = () => {
        const [top, sub] = el.dataset.catGo.split('|');
        shelfFilter.top = top; shelfFilter.sub = sub;
        show({ name: 'shelf' });
      });
      root.querySelector('#catAdd').onclick = () => {
        const top = root.querySelector('#catTop').value;
        const sub = root.querySelector('#catNew').value.trim();
        if (!sub) return;
        if (allCategories()[top].includes(sub)) return ctx.toast('分类已存在');
        const custom = lsJson('jingpaiCustomCats', {});
        custom[top] = [...(custom[top] || []), sub];
        lsSet('jingpaiCustomCats', custom);
        ctx.toast('分类已添加，详情页可改到这个分类');
        viewMeSub('cats');
      };
    } else if (kind === 'words') {
      const words = lsJson('jingpaiWords', []);
      meSubShell('生词管理', words.length ? `<section class="me-group">${words.map((w, i) => `
        <div class="me-item static"><span class="me-item-main"><b>${esc(w.word)}</b>
          <span>${esc(w.bookTitle || '')}${w.at ? ' · ' + new Date(w.at).toLocaleDateString('zh-CN') : ''}</span></span>
          <button class="chip danger-chip" data-word-del="${i}">删除</button></div>`).join('')}</section>`
        : '<div class="drawer-empty">还没有生词，阅读时选字点「生词」收藏</div>');
      root.querySelectorAll('[data-word-del]').forEach(el => el.onclick = () => {
        words.splice(Number(el.dataset.wordDel), 1);
        lsSet('jingpaiWords', words);
        viewMeSub('words');
      });
    } else if (kind === 'booklists') {
      const lists = lsJson('jingpaiBooklists', []);
      meSubShell('书单管理', `
        <div class="me-form"><input id="listNew" placeholder="新书单名"><button class="chip on" id="listAdd">新建</button></div>
        ${lists.length ? `<section class="me-group">${lists.map((l, i) => `
          <div class="me-item static"><span class="me-item-main"><b>${esc(l.name)}</b>
            <span>${l.bookIds.filter(id => books.some(b => b.id === id)).length} 本</span></span>
            <button class="chip" data-list-books="${i}">看书</button>
            <button class="chip" data-list-assign="${i}">选书</button>
            <button class="chip danger-chip" data-list-del="${i}">删除</button></div>`).join('')}</section>`
        : '<div class="drawer-empty">还没有书单，先在上面新建</div>'}`);
      root.querySelector('#listAdd').onclick = () => {
        const name = root.querySelector('#listNew').value.trim();
        if (!name) return;
        lists.push({ id: 'l' + Date.now(), name, bookIds: [] });
        lsSet('jingpaiBooklists', lists);
        viewMeSub('booklists');
      };
      root.querySelectorAll('[data-list-books]').forEach(el => el.onclick = () =>
        show({ name: 'meSub', kind: 'listBooks', arg: Number(el.dataset.listBooks) }));
      root.querySelectorAll('[data-list-assign]').forEach(el => el.onclick = () =>
        show({ name: 'meSub', kind: 'listAssign', arg: Number(el.dataset.listAssign) }));
      root.querySelectorAll('[data-list-del]').forEach(el => el.onclick = () => {
        lists.splice(Number(el.dataset.listDel), 1);
        lsSet('jingpaiBooklists', lists);
        viewMeSub('booklists');
      });
    } else if (kind === 'listBooks' || kind === 'listAssign') {
      const lists = lsJson('jingpaiBooklists', []);
      const l = lists[arg];
      if (!l) return viewMeSub('booklists');
      if (kind === 'listBooks') {
        meSubShell(`书单 · ${esc(l.name)}`,
          bookRowsHtml(l.bookIds.map(id => books.find(b => b.id === id)).filter(Boolean)));
      } else {
        meSubShell(`给「${esc(l.name)}」选书`, books.length ? `<section class="me-group">${books.map(b => `
          <label class="me-item static"><span class="me-item-main"><b>${esc(b.title)}</b>
            <span>${esc(b.author || '佚名')}</span></span>
            <input type="checkbox" data-list-book="${b.id}" ${l.bookIds.includes(b.id) ? 'checked' : ''}></label>`).join('')}</section>`
          : '<div class="drawer-empty">书架还是空的</div>');
        root.querySelectorAll('[data-list-book]').forEach(el => el.onchange = () => {
          if (el.checked && !l.bookIds.includes(el.dataset.listBook)) l.bookIds.push(el.dataset.listBook);
          if (!el.checked) l.bookIds = l.bookIds.filter(id => id !== el.dataset.listBook);
          lsSet('jingpaiBooklists', lists);
          ctx.toast(el.checked ? '已加入书单' : '已移出书单');
        });
      }
    } else if (kind === 'authors') {
      const map = new Map();
      for (const b of books) {
        const a = b.author || '佚名';
        if (!map.has(a)) map.set(a, []);
        map.get(a).push(b);
      }
      const authors = [...map.entries()].sort((a, b) => b[1].length - a[1].length);
      meSubShell('作者管理', authors.length ? `<section class="me-group">${authors.map(([a, list]) => `
        <button class="me-item" data-author="${esc(a)}">
          <span class="me-item-main"><b>${esc(a)}</b><span>${list.length} 本</span></span>
          <span class="me-chev">›</span></button>`).join('')}</section>`
        : '<div class="drawer-empty">书架还是空的</div>');
      root.querySelectorAll('[data-author]').forEach(el => el.onclick = () =>
        show({ name: 'meSub', kind: 'authorBooks', arg: el.dataset.author }));
    } else if (kind === 'authorBooks') {
      meSubShell(esc(arg), bookRowsHtml(books.filter(b => (b.author || '佚名') === arg)));
    } else if (kind === 'listen') {
      const list = [...books].sort((a, b) => readAtOf(b) - readAtOf(a));
      meSubShell('听书', list.length
        ? `<div class="drawer-empty" style="padding:18px 0 6px">点一本书，打开就开始朗读</div>${bookRowsHtml(list)}`
        : '<div class="drawer-empty">书架还是空的</div>');
      root.querySelectorAll('[data-book]').forEach(el => el.onclick = e => {
        e.stopPropagation();
        const b = books.find(x => x.id === el.dataset.book);
        if (!b) return;
        ctx.startTtsAfterOpen?.(b.id);
        openBookFile(b, b.progress?.format);
      });
    } else if (kind === 'translate' || kind === 'dict') {
      const isTr = kind === 'translate';
      const opts = isTr
        ? [['baidu', '百度翻译'], ['google', 'Google 翻译'], ['bing', '必应翻译']]
        : [['auto', '汉典 / 有道（自动）'], ['zdic', '汉典'], ['youdao', '有道词典'], ['baidu', '百度汉语']];
      const cur = isTr ? (S.translateEngine || 'baidu') : (S.dictEngine || 'auto');
      meSubShell(isTr ? '翻译引擎' : '词典管理', `<section class="me-group">${opts.map(([v, n]) => `
        <button class="me-item" data-engine="${v}">
          <span class="me-item-main"><b>${n}</b></span>
          ${cur === v ? '<span class="me-check">✓</span>' : ''}</button>`).join('')}</section>
        <div class="drawer-empty" style="padding-top:14px">阅读时选字点「${isTr ? '翻译' : '词典'}」就用这个</div>`);
      root.querySelectorAll('[data-engine]').forEach(el => el.onclick = () => {
        const [v, n] = opts.find(o => o[0] === el.dataset.engine);
        if (isTr) { S.translateEngine = v; S.translateEngineName = n; }
        else { S.dictEngine = v; S.dictEngineName = n; }
        ctx.persistSettings();
        ctx.toast(`已切换到${n}`);
        viewMeSub(kind);
      });
    } else if (kind === 'appearance') {
      const cur = S.appearance || 'light';
      meSubShell('应用外观', `<section class="me-group">${[['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']].map(([v, n]) => `
        <button class="me-item" data-appearance="${v}">
          <span class="me-item-main"><b>${n}</b></span>
          ${cur === v ? '<span class="me-check">✓</span>' : ''}</button>`).join('')}</section>`);
      root.querySelectorAll('[data-appearance]').forEach(el => el.onclick = () => {
        S.appearance = el.dataset.appearance;
        ctx.persistSettings();
        ctx.applyAppearance?.();
        viewMeSub('appearance');
      });
    } else if (kind === 'accent') {
      const colors = [['#1c7fe0', '蓝色'], ['#e0533d', '红色'], ['#2e9e6b', '绿色'],
        ['#8a5cf6', '紫色'], ['#e08a1c', '橙色'], ['#333333', '墨色']];
      const cur = S.accent || '#1c7fe0';
      meSubShell('主题配色', `<div class="accent-row">${colors.map(([c, n]) => `
        <button class="accent-dot ${cur === c ? 'on' : ''}" data-accent="${c}" style="background:${c}" aria-label="${n}"></button>`).join('')}</div>
        <div class="drawer-empty" style="padding-top:14px">选中状态、按钮等强调色</div>`);
      root.querySelectorAll('[data-accent]').forEach(el => el.onclick = () => {
        S.accent = el.dataset.accent;
        ctx.persistSettings();
        ctx.applyAppearance?.();
        viewMeSub('accent');
      });
    } else if (kind === 'readtheme') {
      const themes = [['#e8f0e4', '淡绿'], ['#f7ead0', '淡黄'], ['#ffffff', '纯白'],
        ['#ececea', '纸白'], ['#f9e8e4', '淡粉'], ['#f3e8d8', '暖纸'], ['#2b2b2b', '深色']];
      meSubShell('阅读主题', `<div class="theme-cards me-themes">${themes.map(([bg, n]) => `
        <button class="theme-card" data-readtheme="${bg}" style="background:${bg};color:${bg === '#2b2b2b' ? '#eee' : '#333'}">${n}
          ${S.bg === bg ? '<i>✓</i>' : ''}</button>`).join('')}</div>
        <div class="drawer-empty" style="padding-top:14px">阅读页背景色，打开书即生效</div>`);
      root.querySelectorAll('[data-readtheme]').forEach(el => el.onclick = () => {
        S.bg = el.dataset.readtheme;
        S.night = S.bg === '#2b2b2b';
        ctx.persistSettings();
        ctx.toast('阅读主题已切换');
        viewMeSub('readtheme');
      });
    } else if (kind === 'font') {
      const fontMeta = await idbGet('kv', 'fontMeta').catch(() => null);
      meSubShell('字体管理', `<section class="me-group">
        <div class="me-item static"><span class="me-item-main"><b>正文字体</b><span>${esc(ctx.fontName())}</span></span></div>
        <button class="me-item" id="meFontUpload"><span class="me-item-main"><b>上传自备字体</b>
          <span>天真体等 ttf/otf/woff，只存本机</span></span><span class="me-chev">›</span></button>
        ${fontMeta ? `<button class="me-item" id="meFontClear"><span class="me-item-main">
          <b>移除自备字体</b><span>${esc(fontMeta.name)}</span></span><span class="me-chev">›</span></button>` : ''}
        </section>
        <input type="file" id="meFontFile" accept=".ttf,.otf,.woff,.woff2" hidden>`);
      const fontInput = root.querySelector('#meFontFile');
      root.querySelector('#meFontUpload').onclick = () => fontInput.click();
      fontInput.onchange = async () => {
        const f = fontInput.files[0]; if (!f) return;
        if (f.size > 30 * 1024 * 1024) return ctx.toast('字体文件超过 30MB');
        await ctx.setCustomFont(f, f.name.replace(/\.(ttf|otf|woff2?)$/i, ''));
        ctx.toast('自备字体已保存，只在本机');
        viewMeSub('font');
      };
      root.querySelector('#meFontClear')?.addEventListener('click', async () => {
        await ctx.clearCustomFont();
        ctx.toast('已移除自备字体');
        viewMeSub('font');
      });
    } else if (kind === 'storage') {
      const refFiles = fileMetas.filter(f => sourceOf(f) === 'ref');
      const copyFiles = fileMetas.filter(f => sourceOf(f) !== 'ref');
      const refBytes = refFiles.reduce((s, f) => s + (f.size || 0), 0);
      const copyBytes = copyFiles.reduce((s, f) => s + (f.size || 0), 0);
      const missingFiles = refFiles.filter(f => f.missing);
      let estimate = '';
      try {
        const e = await navigator.storage?.estimate?.();
        if (e?.usage) estimate = `浏览器存储已用约 ${fmtSize(e.usage)}`;
      } catch {}
      const colorKeys = Object.keys(localStorage).filter(k => k.startsWith('jingpaiCoverColor'));
      meSubShell('存储管理', `<section class="me-group">
        <div class="me-item static"><span class="me-item-main"><b>引用原文件</b>
          <span>${refFiles.length} 个文件 · 不占 App 空间，删原文件就打不开</span></span><b>${fmtSize(refBytes)}</b></div>
        <div class="me-item static"><span class="me-item-main"><b>App 内文件</b>
          <span>${copyFiles.length} 个文件${copyFiles.some(f => sourceOf(f) === 'copy') ? ' · 含旧版副本，重新导入原文件夹可转引用回收' : ''}</span></span><b>${fmtSize(copyBytes)}</b></div>
        ${missingFiles.length ? `<button class="me-item" id="meRelink"><span class="me-item-main"><b>原文件丢失 ${missingFiles.length} 个</b>
          <span>重新选择文件夹关联回来，进度不丢</span></span><span class="me-chev">›</span></button>` : ''}
        ${estimate ? `<div class="me-item static"><span class="me-item-main"><b>本机存储</b>
          <span>${estimate}</span></span></div>` : ''}
        <button class="me-item" id="meClearCache"><span class="me-item-main"><b>清理缓存</b>
          <span>封面取色缓存 ${colorKeys.length} 条，不删书和进度</span></span><span class="me-chev">›</span></button>
        </section>`);
      root.querySelector('#meRelink')?.addEventListener('click', () => relinkMissing(null, null, true));
      root.querySelector('#meClearCache').onclick = () => {
        for (const k of Object.keys(localStorage)) {
          if (k.startsWith('jingpaiCoverColor')) localStorage.removeItem(k);
        }
        colorCache.clear();
        ctx.toast('缓存已清理');
        viewMeSub('storage');
      };
    } else if (kind === 'about') {
      meSubShell('关于', `<section class="me-group">
        <div class="me-item static"><span class="me-item-main"><b>精排阅读</b>
          <span>版本 v${ctx.appVersion || ''} · 保留 EPUB 精排样式的本地阅读器</span></span></div>
        <button class="me-item" id="meCheckUpdate"><span class="me-item-main"><b>检查更新</b>
          <span id="meUpdateSub">从 GitHub 仓库查最新版</span></span><span class="me-chev">›</span></button>
        </section>`);
      root.querySelector('#meCheckUpdate').onclick = async () => {
        const sub = root.querySelector('#meUpdateSub');
        sub.textContent = '正在检查…';
        try {
          const r = await fetch('https://api.github.com/repos/aaa0820/jingpai-reader/releases/latest',
            { headers: { accept: 'application/vnd.github+json' } });
          if (!r.ok) throw new Error(r.status);
          const rel = await r.json();
          const m = (rel.name || '').match(/v?(\d+\.\d+\.\d+)/) ||
            (rel.assets?.[0]?.name || '').match(/v(\d+\.\d+\.\d+)/);
          const latest = m?.[1];
          if (!latest) sub.textContent = '没查到版本号，去仓库 Releases 看看';
          else if (latest === ctx.appVersion) sub.textContent = `已是最新版 v${latest}`;
          else sub.textContent = `有新版 v${latest}，去仓库 Releases 下载覆盖安装`;
        } catch {
          sub.textContent = '检查失败（没联网或被限流），稍后再试';
        }
      };
    }
    observeCovers(root);
  }

  // 界面返回钮与系统返回键共用：先关菜单/面板，再按栈返回，首页返回 'exit' 交上层双击退出
  function goBack() {
    if (root.querySelector('.sheet-wrap')) { closeSheet(); return 'sheet'; }
    const panel = root.querySelector('#catPanel');
    if (panel && !panel.hidden) { panel.hidden = true; return 'panel'; }
    const prev = navStack.pop();
    if (prev) { show(prev, { replace: true }); return prev.name; }
    if (view.name !== 'home') { show({ name: 'home' }, { replace: true }); return 'home'; }
    return 'exit';
  }
  function show(v, opts = {}) {
    // 旧入口兼容：list/cats 映射到新书架页（分类下拉）
    if (v.name === 'list') {
      shelfFilter.top = v.top || ''; shelfFilter.sub = v.sub || '';
      v = { name: 'shelf' };
    }
    if (v.name === 'cats') v = { name: 'shelf' };
    if (opts.clear) navStack = [];
    else if (!opts.replace && view && JSON.stringify(view) !== JSON.stringify(v)) {
      navStack.push({ ...view });
      if (navStack.length > 30) navStack.shift();
    }
    view = v;
    if (v.name === 'shelf') listState.shown = PAGE_SIZE;
    if (v.name === 'home') viewHome();
    else if (v.name === 'shelf') viewShelf();
    else if (v.name === 'stats') viewStats();
    else if (v.name === 'statsCalendar') viewStatsCalendar();
    else if (v.name === 'statsBooks') viewStatsBooks();
    else if (v.name === 'search') viewSearch();
    else if (v.name === 'detail') viewDetail(v.id);
    else if (v.name === 'import') viewImport();
    else if (v.name === 'me') viewMe();
    else if (v.name === 'meSub') viewMeSub(v.kind, v.arg);
  }

  return {
    async init() {
      let loaded = false;
      for (let i = 0; i < 3 && !loaded; i++) {
        try { await reload(); loaded = true; }
        catch (e) { console.error('书库读取失败，重试', e); await new Promise(r => setTimeout(r, 300)); }
      }
      if (!loaded) {
        // 读不出来不等于没书：显示重试，不清暂存文件（keep 为空会误删已入库书文件）
        root.innerHTML = `<div class="shelf home-page"><div class="shelf-scroll">
          <div class="home-head"><h1>首页</h1></div>
          <div class="shelf-empty"><h1>书库读取失败</h1>
          <p>书还在，只是这次没读出来。<br>点重试，或关掉 App 重新打开。</p>
          <button class="primary-btn" id="retryLoad">重试</button></div></div></div>`;
        root.querySelector('#retryLoad').onclick = () => this.init();
        return;
      }
      // 清掉上次导入没入库就退出的原生暂存文件（只在书库读成功后，keep 列表可信）
      if (isNative()) {
        cleanupOrphans(fileMetas.filter(f => sourceOf(f) === 'copy')
          .map(f => f.nativePath).filter(Boolean));
      }
      show({ name: 'home' }, { replace: true });
      checkMissingRefs(); // 后台查原文件还在不在，丢失只标徽标不删书
    },
    show,
    goBack,
    checkMissingRefs,
    relinkMissing,
    async refresh() { await reload(); show(view, { replace: true }); },
    // 阅读返回：回进来处（首页/书架/详情），数据刷新后重渲染
    async returnFromReader() {
      await reload();
      show(readerOrigin || { name: 'home' }, { replace: true });
    },
    get books() { return books; },
    get fileMetas() { return fileMetas; },
    // 阅读进度回写（app.js 在 relocate/返回时调用）
    async updateProgress(bookId, progress) {
      let b = books.find(x => x.id === bookId);
      if (!b) { b = await idbGet('books', bookId).catch(() => null); if (b) books.push(b); }
      if (!b) return;
      b.progress = { ...progress, updatedAt: Date.now() };
      b.lastReadAt = Date.now();
      if (!b.firstReadAt) b.firstReadAt = b.lastReadAt;
      await saveBook(b);
    },
    // 导入时先做 vhea 字节修正再存（天真体原文件 WebView 会拒载），返回修正后的 Blob 供界面直接用
    async saveFont(file, name) {
      const fixed = await fixFontBlob(file);
      await idbPut('kv', fixed, 'fontBlob');
      await idbPut('kv', { name, savedAt: Date.now() }, 'fontMeta');
      return fixed;
    },
    async loadFont() {
      const [blob, meta] = await Promise.all([idbGet('kv', 'fontBlob'), idbGet('kv', 'fontMeta')]);
      if (!blob) return null;
      // 旧版本存下的未修正字体读取时顺手修正并回写
      const fixed = await fixFontBlob(blob);
      if (fixed !== blob) await idbPut('kv', fixed, 'fontBlob').catch(() => {});
      return { blob: fixed, name: meta?.name || '自备字体' };
    },
    async clearFont() { await idbDel('kv', 'fontBlob'); await idbDel('kv', 'fontMeta'); },
    // 本地自动化测试用：造元数据书验 600 本列表分页/懒加载（不含文件）
    async debugSeed(n) {
      const tops = Object.entries(CATEGORIES);
      for (let i = 0; i < n; i++) {
        const [top, subs] = tops[i % tops.length];
        const b = { id: 'seed' + i, title: '测试书' + i, author: '作者' + (i % 50),
          description: '', subjects: [], top, sub: subs[i % subs.length], hasCover: false,
          pinyin: 'ceshishu' + i, createdAt: Date.now() - i * 1000, lastReadAt: 0, progress: null };
        await saveBook(b);
      }
      await reload();
    },
  };
}
