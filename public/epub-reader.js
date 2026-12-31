// EPUB 精排原样渲染引擎（自研，参考 foliate-js / epub.js 的分层思路，未使用其代码）
// 本文件复用自 ~/workspace/cloud-library/public/epub-reader.js（已用《诸神愚戏》样本实测），
// 为专用阅读器原型增加了可配置边距/字号/行距/段距/字距/字体地址/背景色。
// 引擎接口 createEpubReader 保持独立，后续可评估替换为 foliate-js（见 README）。
//
// 原则：书籍原始 XHTML + CSS + 内嵌字体 + 图片 + SVG 原样进沙箱 iframe 渲染，
// 不抽正文、不覆盖书籍样式。只做三件事：
//   1. 资源重写：css/图片/字体/svg 等相对路径改成 blob URL（字体含 IDPF/Adobe 解混淆）
//   2. 安全：iframe sandbox 不给 allow-scripts，书内脚本不执行；去掉 on* 事件属性
//   3. 阅读器叠加层（分页多栏 / 非「原版式」时的字号行距）：单独一个 style 节点，
//      「原版式」开启时全部撤掉，只剩分页必需的栏宽与图片防溢出
//
// 分页：CSS multicol + 横向滚动定位（foliate paginator 同思路）；
// 固定版式：按 viewport 尺寸等比缩放整页；竖排：尊重书籍 writing-mode，
// 多栏方向随之翻转；进度：EPUB CFI（自研生成/解析）+ 全书比例兜底。

const MIME = {
  css: 'text/css', xhtml: 'application/xhtml+xml', html: 'text/html', htm: 'text/html',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm',
  js: 'text/javascript', json: 'application/json', ncx: 'application/x-dtbncx+xml',
};
const extOf = p => (p.split('.').pop() || '').toLowerCase();
const isExternal = u => /^(https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(u);

export function resolvePath(base, href) {
  let h = href.split('#')[0].split('?')[0];
  try { h = decodeURIComponent(h); } catch {}
  if (h.startsWith('/')) return h.slice(1);
  const parts = (base ? base.split('/').slice(0, -1) : []).concat(h.split('/'));
  const out = [];
  for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
  return out.join('/');
}

/* ---------- ZIP（只读中央目录 + 按需解压） ---------- */
async function unzip(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 EPUB/ZIP');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const compSize = dv.getUint32(off + 20, true);
    const size = dv.getUint32(off + 24, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const name = dec.decode(u8.subarray(off + 46, off + 46 + nameLen));
    entries.set(name, { method, compSize, size, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  async function read(name) {
    const e = entries.get(name);
    if (!e) return null;
    const nameLen = dv.getUint16(e.localOff + 26, true);
    const extraLen = dv.getUint16(e.localOff + 28, true);
    const start = e.localOff + 30 + nameLen + extraLen;
    const comp = u8.subarray(start, start + e.compSize);
    if (e.method === 0) return comp.slice().buffer;
    const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(stream).arrayBuffer();
  }
  return { entries, read };
}

/* ---------- 字体解混淆（IDPF / Adobe） ---------- */
async function deobfuscate(buf, algo, uniqueId) {
  const u8 = new Uint8Array(buf);
  let key, limit;
  if (algo.includes('idpf.org/2008/embedding')) {
    const id = (uniqueId || '').replace(/[\u0020\u0009\u000d\u000a]/g, '');
    key = new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(id)));
    limit = 1040;
  } else if (algo.includes('ns.adobe.com/pdf/enc#RC')) {
    const hex = (uniqueId || '').replace(/^urn:uuid:/i, '').replace(/-/g, '');
    key = new Uint8Array(hex.match(/.{2}/g)?.map(h => parseInt(h, 16)) || []);
    limit = 1024;
  } else return buf;
  if (!key.length) return buf;
  const out = u8.slice();
  for (let i = 0; i < Math.min(limit, out.length); i++) out[i] ^= key[i % key.length];
  return out.buffer;
}

/* ---------- CFI 生成/解析（子集：spine 定位 + 元素路径 + 文本偏移） ---------- */
function cfiForElement(sectionIndex, el, textOffset = 0) {
  const steps = [];
  let node = el;
  while (node && node.nodeType === 1 && node.tagName !== 'HTML') {
    const parent = node.parentNode;
    if (!parent) break;
    let idx = 0;
    for (const sib of parent.childNodes) {
      if (sib.nodeType === 1) idx += 2;
      else if (sib.nodeType === 3 && sib.textContent.trim()) idx += 1;
      if (sib === node) break;
    }
    steps.unshift(idx || 2);
    node = parent;
  }
  // /6/<spine itemref 偶数步>!/<body 起的元素路径>
  return `epubcfi(/6/${(sectionIndex + 1) * 2}!/${steps.join('/')}${textOffset ? ':' + textOffset : ''})`;
}
function parseCfi(cfi) {
  const m = /^epubcfi\(\/6\/(\d+)!(.*)\)$/.exec(cfi || '');
  if (!m) return null;
  const section = Math.round(Number(m[1]) / 2) - 1;
  const rest = m[2].replace(/^\//, '');
  const [pathPart, offsetPart] = rest.split(':');
  const steps = pathPart ? pathPart.split('/').map(s => parseInt(s, 10)).filter(n => !Number.isNaN(n)) : [];
  return { section, steps, offset: Number(offsetPart) || 0 };
}
function elementForCfi(doc, steps) {
  let node = doc.documentElement;
  for (const step of steps) {
    let idx = 0, found = null;
    for (const sib of node.childNodes) {
      if (sib.nodeType === 1) idx += 2;
      else if (sib.nodeType === 3 && sib.textContent.trim()) idx += 1;
      if (idx === step && sib.nodeType === 1) { found = sib; break; }
      if (idx > step) break;
    }
    if (!found) return node === doc.documentElement ? doc.body : node;
    node = found;
  }
  return node;
}

/* ---------- 书籍解析 ---------- */
class EpubBook {
  constructor(buf) { this.buf = buf; this.blobCache = new Map(); this.cssTextCache = new Map(); }
  async init() {
    this.zip = await unzip(this.buf);
    const dec = new TextDecoder();
    const containerBuf = await this.zip.read('META-INF/container.xml');
    if (!containerBuf) throw new Error('EPUB 缺少 container.xml');
    const container = dec.decode(containerBuf);
    this.opfPath = container.match(/full-path="([^"]+)"/)?.[1];
    if (!this.opfPath) throw new Error('EPUB 里找不到 OPF');
    const opf = new DOMParser().parseFromString(dec.decode(await this.zip.read(this.opfPath)), 'application/xml');
    this.opf = opf;
    const uidRef = opf.querySelector('package')?.getAttribute('unique-identifier');
    this.uniqueId = [...opf.getElementsByTagName('dc:identifier')]
      .find(e => !uidRef || e.getAttribute('id') === uidRef)?.textContent?.trim() || '';
    this.title = opf.getElementsByTagName('dc:title')[0]?.textContent?.trim() || '';
    // rendition 元数据
    this.rendition = {};
    for (const meta of opf.getElementsByTagName('meta')) {
      const prop = meta.getAttribute('property') || '';
      if (prop.startsWith('rendition:')) this.rendition[prop.slice(10)] = meta.textContent.trim();
    }
    this.dir = opf.querySelector('spine')?.getAttribute('page-progression-direction') || 'ltr';
    this.manifest = new Map();
    for (const item of opf.getElementsByTagName('item')) {
      this.manifest.set(item.getAttribute('id'), {
        href: item.getAttribute('href'), type: item.getAttribute('media-type') || '',
        props: (item.getAttribute('properties') || '').split(/\s+/),
      });
    }
    this.sections = [];
    for (const ref of opf.getElementsByTagName('itemref')) {
      const item = this.manifest.get(ref.getAttribute('idref'));
      if (!item) continue;
      const path = resolvePath(this.opfPath, item.href);
      const props = (ref.getAttribute('properties') || '').split(/\s+/);
      const layoutProp = props.find(p => p.startsWith('rendition:layout-'));
      this.sections.push({
        path, href: item.href, type: item.type,
        linear: ref.getAttribute('linear') !== 'no',
        layout: layoutProp ? layoutProp.replace('rendition:layout-', '')
          : (this.rendition.layout || 'reflowable'),
        size: this.zip.entries.get(path)?.size || 0,
      });
    }
    if (!this.sections.length) throw new Error('EPUB 里没有可读章节');
    this.totalSize = this.sections.reduce((a, s) => a + s.size, 0) || 1;
    // 字体混淆表
    this.obfuscated = new Map();
    const encBuf = await this.zip.read('META-INF/encryption.xml').catch(() => null);
    if (encBuf) {
      const enc = new DOMParser().parseFromString(dec.decode(encBuf), 'application/xml');
      for (const ed of enc.getElementsByTagNameNS('*', 'EncryptedData')) {
        const algo = ed.getElementsByTagNameNS('*', 'EncryptionMethod')[0]?.getAttribute('Algorithm') || '';
        const ref = ed.getElementsByTagNameNS('*', 'CipherReference')[0]?.getAttribute('URI') || '';
        if (ref && algo) this.obfuscated.set(resolvePath('', decodeURIComponent(ref)), algo);
      }
    }
    this.toc = await this.parseToc();
    return this;
  }
  async parseToc() {
    const dec = new TextDecoder();
    const navItem = [...this.manifest.values()].find(i => i.props.includes('nav'));
    const flat = [];
    const push = (label, href, depth) => {
      if (!label || !href) return;
      const path = resolvePath(this.opfPath, href);
      const index = this.sections.findIndex(s => s.path === path);
      flat.push({ label: label.trim(), href, index: index < 0 ? 0 : index, fragment: href.split('#')[1] || '', depth });
    };
    if (navItem) {
      const navPath = resolvePath(this.opfPath, navItem.href);
      const doc = new DOMParser().parseFromString(dec.decode(await this.zip.read(navPath)), 'text/html');
      const nav = doc.querySelector('nav[epub\\:type~="toc"], nav#toc, nav') || doc.body;
      const walk = (ol, depth) => {
        for (const li of ol?.children || []) {
          const a = li.querySelector(':scope > a, :scope > span');
          if (a?.getAttribute?.('href')) {
            const href = a.getAttribute('href');
            // nav 里的 href 相对 nav 文件，换算成相对 OPF
            const abs = resolvePath(navPath, href);
            const rel = abs; // 直接用绝对路径匹配 spine
            const index = this.sections.findIndex(s => s.path === rel);
            flat.push({ label: a.textContent.trim(), href, index: index < 0 ? 0 : index, fragment: href.split('#')[1] || '', depth });
          }
          const sub = li.querySelector(':scope > ol');
          if (sub) walk(sub, depth + 1);
        }
      };
      walk(nav.querySelector('ol'), 0);
      if (flat.length) return flat;
    }
    const ncxItem = [...this.manifest.values()].find(i => i.type.includes('dtbncx'));
    if (ncxItem) {
      const ncxPath = resolvePath(this.opfPath, ncxItem.href);
      const doc = new DOMParser().parseFromString(dec.decode(await this.zip.read(ncxPath)), 'application/xml');
      const walk = (parent, depth) => {
        for (const np of parent.children) {
          if (np.tagName !== 'navPoint') continue;
          const label = np.querySelector(':scope > navLabel > text')?.textContent || '';
          const src = np.querySelector(':scope > content')?.getAttribute('src') || '';
          const abs = resolvePath(ncxPath, src);
          const index = this.sections.findIndex(s => s.path === abs);
          flat.push({ label: label.trim(), href: src, index: index < 0 ? 0 : index, fragment: src.split('#')[1] || '', depth });
          walk(np, depth + 1);
        }
      };
      const navMap = doc.getElementsByTagName('navMap')[0];
      if (navMap) walk(navMap, 0);
    }
    if (!flat.length) {
      this.sections.forEach((s, i) => flat.push({ label: `第 ${i + 1} 节`, href: s.href, index: i, fragment: '', depth: 0 }));
    }
    return flat;
  }
  /* 资源 -> blob URL（css 递归重写 url/@import，字体解混淆） */
  async resourceUrl(path) {
    if (this.blobCache.has(path)) return this.blobCache.get(path);
    const promise = (async () => {
      let data = await this.zip.read(path);
      if (!data) return '';
      const algo = this.obfuscated.get(path);
      if (algo) data = await deobfuscate(data, algo, this.uniqueId);
      const type = [...this.manifest.values()].find(i => resolvePath(this.opfPath, i.href) === path)?.type
        || MIME[extOf(path)] || 'application/octet-stream';
      if (extOf(path) === 'css' || type === 'text/css') {
        const text = await this.rewriteCss(new TextDecoder().decode(data), path);
        this.cssTextCache.set(path, text);
        return URL.createObjectURL(new Blob([text], { type: 'text/css' }));
      }
      return URL.createObjectURL(new Blob([data], { type }));
    })();
    this.blobCache.set(path, promise);
    return promise;
  }
  async rewriteCss(css, cssPath) {
    const urls = new Set();
    css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => { if (!isExternal(u) && !u.startsWith('#')) urls.add(u.trim()); return m; });
    css.replace(/@import\s+(?:url\()?\s*(['"])([^'"]+)\1/g, (m, q, u) => { if (!isExternal(u)) urls.add(u.trim()); return m; });
    const map = new Map();
    for (const u of urls) map.set(u, await this.resourceUrl(resolvePath(cssPath, u)));
    return css
      .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => map.get(u.trim()) ? `url("${map.get(u.trim())}")` : m)
      .replace(/@import\s+(?:url\()?\s*(['"])([^'"]+)\1\s*\)?/g, (m, q, u) => map.get(u.trim()) ? `@import url("${map.get(u.trim())}")` : m);
  }
  /* 章节 XHTML 原样重写：只换资源地址、去脚本，DOM/样式/字体全保留 */
  async sectionHtml(index) {
    const section = this.sections[index];
    const raw = new TextDecoder().decode(await this.zip.read(section.path));
    // 收集要重写的资源
    const urls = new Set();
    const collect = u => {
      if (!u || isExternal(u) || u.startsWith('#')) return;
      const p = resolvePath(section.path, u);
      if (/\.(xhtml|html|htm)$/i.test(p)) return; // 章节间链接保留，靠点击拦截跳转
      urls.add(u);
    };
    raw.replace(/\b(?:src|href|poster|data|xlink:href)\s*=\s*(['"])([^'"]+)\1/gi, (m, q, u) => { collect(u); return m; });
    raw.replace(/\bsrcset\s*=\s*(['"])([^'"]+)\1/gi, (m, q, v) => {
      v.split(',').forEach(part => collect(part.trim().split(/\s+/)[0])); return m;
    });
    raw.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => { collect(u.trim()); return m; });
    // 多看版整页图有 ~slim 高图版（1080x2400），封面铺满时用它才不裁字
    const textOnly = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const fullbleed = textOnly.length <= 20 && urls.size <= 2 && !/<(p|h1|h2|h3|table)\b/i.test(raw);
    const map = new Map();
    for (const u of urls) {
      let path = resolvePath(section.path, u);
      if (fullbleed) {
        const slim = path.replace(/(\.[a-z0-9]+)$/i, '~slim$1');
        if (this.zip.entries.has(slim)) path = slim;
      }
      map.set(u, await this.resourceUrl(path));
    }
    let html = raw
      .replace(/<script[\s\S]*?<\/script\s*>/gi, '')
      .replace(/<script[^>]*\/?>/gi, '')
      .replace(/\son\w+\s*=\s*(['"])[\s\S]*?\1/gi, '')
      .replace(/\b(src|href|poster|data|xlink:href)\s*=\s*(['"])([^'"]+)\2/gi,
        (m, attr, q, u) => map.get(u) ? `${attr}=${q}${map.get(u)}${q}` : m)
      .replace(/\bsrcset\s*=\s*(['"])([^'"]+)\1/gi, (m, q, v) => {
        const out = v.split(',').map(part => {
          const [u, ...rest] = part.trim().split(/\s+/);
          return [map.get(u) || u, ...rest].join(' ');
        }).join(', ');
        return `srcset=${q}${out}${q}`;
      })
      .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi,
        (m, q, u) => map.get(u.trim()) ? `url("${map.get(u.trim())}")` : m);
    return html;
  }
  async sectionDoc(index) {
    const raw = new TextDecoder().decode(await this.zip.read(this.sections[index].path));
    return new DOMParser().parseFromString(raw, 'text/html');
  }
  destroy() {
    for (const p of this.blobCache.values()) p.then(u => u && URL.revokeObjectURL(u)).catch(() => {});
    this.blobCache.clear();
  }
}

/* ---------- 阅读器 ---------- */
export async function createEpubReader({ root, body, buffer, settings, saved, onRelocate, onTapCenter, getChromeState, onSelect, onHighlightTap, onPullDown }) {
  const book = await new EpubBook(buffer).init();
  let cur = { pageAnim: 'simulation', ...settings };
  let sectionIndex = 0, page = 0, pageCount = 1, within = 0;
  let iframe = null, stage = null, destroyed = false, relocating = false, curFullbleed = false;

  const isFixed = i => book.sections[i]?.layout === 'pre-paginated';
  const margin = () => cur.margin ?? 22; // + 书内 p 的 1% 边距 ≈ 25px 文本边距（参考图 59/921=6.4% 屏宽）

  // 阅读器默认排版（照参考阅读器量：边距6.4%屏宽、行距约1.8、段距约0.45em）：
  // 只叠加在元素选择器上，书籍的类样式（章名/词条/浮动/卡牌等精排）优先级更高、不被覆盖。
  // 字号 18.5 + 字距 0.09em：字形本体比 20px 小一圈、字间空隙加大，每字占宽与断行不变
  // 2026-12-22 用户对比图定版：正文放大一档对齐第一张（《大魏芳华》第1章约14页，
  // 旧值19/32只有12页）；自备字体同步放大
  const DEFAULT_FS = 21, DEFAULT_LH = 1.67, DEFAULT_LH_PX = 34;
  const CUSTOM_FS = 23, CUSTOM_LH_PX = 36;
  const fontStack = () => `${cur.font === 'custom' ? `'CLCustomFont',` : cur.font === 'system' ? '' : `'CLReaderFont',`}'MiSans','PingFang SC','Noto Sans SC','Noto Sans CJK SC','Microsoft YaHei',sans-serif`;
  // 书内 CSS 常给 p 单独指定字体族（如样本 p{font-family:DK-SONGTI}，且没内嵌该字体），
  // 只写 body 会被 p 的规则盖掉、正文回退系统字体，阅读器字体根本没应用上。
  // 元素选择器同权重靠注入顺序取胜；精排类样式（章名/词条等）权重更高不受影响。
  const bodyFontCss = index => isFixed(index) ? '' : `body,body p,body li{font-family:${fontStack()}}`;
  function isDarkBg(bg) {
    const m = /^#([0-9a-f]{6})$/i.exec(bg || '');
    if (!m) return false;
    const n = parseInt(m[1], 16);
    const lum = 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
    return lum < 110;
  }
  function overlayCss(index, fullbleed = false) {
    const fixed = isFixed(index);
    let css = '';
    if (fullbleed) {
      // 封面页：图片铺满整屏（裁切），不留空白
      return `html,body{height:100%;margin:0!important;padding:0!important;overflow:hidden;touch-action:none}
        body>div{height:100%;margin:0!important;padding:0!important}
        svg{display:block;width:100vw;height:100dvh}
        img{display:block;width:100vw;height:100dvh;object-fit:cover}`;
    }
    if (!fixed) css += `img,video{max-width:100%;height:auto}img{-webkit-user-drag:none}svg{max-width:100%}table{max-width:100%}
      /* 多看出血图（duokan-bleed，如章首头图）：铺满屏宽不留边距，顶出血贴顶 */
      .cl-bleed{width:100vw!important;max-width:none!important;margin-left:calc(-${margin()}px - 3.5px)!important;margin-right:-${margin()}px!important}
      .cl-bleed-top{margin-top:-68px!important}
      .cl-bleed img,.cl-bleed svg,img.cl-bleed,svg.cl-bleed{width:100%!important;max-width:none!important;height:auto;display:block}`;
    if (!fixed) {
      const customFont = cur.font === 'custom';
      // 原版式预设（照 Reeden 参考图实测对齐）；用户在设置里调滑杆后 original 自动关闭，
      // 改用 settings 里的 fs/lhPx/ls/pm。两者都只叠元素选择器，精排类样式不被覆盖。
      const fs = cur.original ? (customFont ? CUSTOM_FS : DEFAULT_FS) : (cur.fs ?? DEFAULT_FS);
      const lh = cur.original ? `${customFont ? CUSTOM_LH_PX : DEFAULT_LH_PX}px`
        : `${cur.lhPx ?? Math.round((cur.lh ?? DEFAULT_LH) * fs)}px`;
      const ls = cur.original ? (customFont ? '0.02em' : '0.01em') : `${cur.ls ?? 0.02}em`;
      const pm = cur.original ? (customFont ? '5px' : '6px') : `${cur.pm ?? 5}px`;
      const ink = isDarkBg(cur.bg) ? '#dddddd' : '#444444';
      const custom = cur.font === 'custom';
      const face = custom
        ? `@font-face{font-family:'CLCustomFont';src:url('${cur.fontUrl || '/private/font.ttf'}');font-weight:100 900;font-display:swap}`
        : cur.font === 'system' ? ''
        : `@font-face{font-family:'CLReaderFont';src:url('${cur.defaultFontUrl || 'vendor/noto-sans-sc-350-subset.woff2'}') format('woff2');font-weight:350;font-display:swap}`;
      const stack = fontStack();
      // 排版细调（两端对齐/首行缩进）：只叠元素选择器，精排类样式不被覆盖；
      // indent 为 null/undefined 时不写，跟随原书缩进
      // 默认两端对齐+首行缩进2字（原版式也一样，只叠元素选择器不盖精排类样式）
      const align = (cur.original || cur.justify) ? 'text-align:justify;' : '';
      const indent = (cur.indent !== null && cur.indent !== undefined) ? `text-indent:${cur.indent}em;`
        : cur.original ? 'text-indent:2em;' : '';
      css += `${face}
        html{font-size:${fs}px;font-family:${stack};font-weight:350;letter-spacing:${ls};-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
        body{line-height:${lh};margin:0;color:${ink};background:transparent}
        body p{line-height:${lh};margin-top:${pm}${custom ? '!important' : ''};margin-bottom:${pm}${custom ? '!important' : ''};margin-left:0;margin-right:0;letter-spacing:inherit;${align}${indent}}
        mark.cl-hl{color:inherit;border-radius:2px;padding:0}
        mark.cl-search{background:#ffe08a;color:inherit;border-radius:2px;padding:0}
        ::highlight(cl-tts){background:rgba(255,214,120,.28);text-decoration:underline;text-decoration-color:#e8a13a;text-decoration-thickness:2px;text-underline-offset:4px}
        .cl-tts-para{background:rgba(255,214,120,.22);border-radius:4px;text-decoration:underline;text-decoration-color:#e8a13a;text-decoration-thickness:2px;text-underline-offset:4px}
        ::selection{background:rgba(160,190,255,.45)}`;
    }
    if (cur.mode === 'paginated' && !fixed) {
      // 正文从 68px 起：页眉在 44px、菜单栏高约 54px，旧版 body 负边距把正文拉到 24px，
      // 顶行被页眉/菜单栏切掉（真机反馈），去掉负边距
      // touch-action:none：分页翻页手势由阅读器接管（仿真卷页跟手），不让浏览器原生横滚抢走
      css += `html{height:100%!important;touch-action:none;column-width:calc(100vw - ${margin() * 2}px);column-gap:${margin() * 2}px;column-fill:auto;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;padding:68px ${margin()}px 36px;box-sizing:border-box}
        html::-webkit-scrollbar{display:none}body{margin-top:0!important}`;
    }
    if (cur.mode === 'scroll' && !fixed) {
      css += `html{overflow-x:hidden}body{margin-left:${margin()}px;margin-right:${margin()}px;padding-top:68px;padding-bottom:56px}`;
    }
    if (fixed) css += `html,body{margin:0!important;padding:0!important;overflow:hidden}`;
    return css;
  }
  // 封面式整页图：正文几乎无字 + 单个 svg/图片
  function isFullbleed(doc) {
    if (!doc?.body) return false;
    const text = (doc.body.innerText || '').trim();
    if (text.length > 20) return false;
    const media = doc.querySelectorAll('svg,img');
    return media.length >= 1 && media.length <= 2 && !doc.querySelector('p,h1,h2,h3,table');
  }

  function viewportOf(html) {
    const m = html.match(/<meta[^>]+name=["']viewport["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']viewport["']/i);
    if (!m) return null;
    const w = /width\s*=\s*(\d+)/.exec(m[1])?.[1];
    const h = /height\s*=\s*(\d+)/.exec(m[1])?.[1];
    return w && h ? { width: Number(w), height: Number(h) } : null;
  }

  // 找出书内 CSS 里带 duokan-bleed 的选择器，标记对应元素出血铺满
  function markBleed(doc) {
    try {
      const sels = [];
      for (const css of book.cssTextCache?.values() || []) {
        for (const m of css.matchAll(/([^{}]+)\{([^{}]*duokan-bleed\s*:\s*([a-z]+)[^{}]*)\}/gi)) {
          for (const s of m[1].split(',')) {
            const sel = s.trim().replace(/\/\*[\s\S]*?\*\//g, '').trim();
            if (sel && !sel.includes(':')) sels.push([sel, m[3].toLowerCase()]);
          }
        }
      }
      for (const [sel, val] of sels) {
        doc.querySelectorAll(sel).forEach(el => {
          el.classList.add('cl-bleed');
          if (val.includes('top')) el.classList.add('cl-bleed-top');
        });
      }
      doc.querySelectorAll('[style*="duokan-bleed"]').forEach(el => el.classList.add('cl-bleed'));
    } catch {}
  }
  // 章节 HTML + 阅读器叠加层（render 与卷页快照共用，保证克隆页与真页一致）
  function sectionDocHtml(index, html) {
    const fixed = isFixed(index);
    const textOnly = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const mediaCount = (html.match(/<(svg|img)\b/gi) || []).length;
    const maybeFullbleed = !fixed && textOnly.length <= 20 && mediaCount >= 1 && mediaCount <= 2
      && !/<(p|h1|h2|h3|table)\b/i.test(html);
    const overlay = `<style id="cl-overlay">${overlayCss(index, maybeFullbleed)}</style>`
      + (maybeFullbleed ? '' : `<style id="cl-body-font">${bodyFontCss(index)}</style>`);
    const docHtml = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, overlay + '</head>')
      : html.replace(/<body/i, overlay + '<body');
    return { docHtml, maybeFullbleed };
  }

  async function render(index, target = {}, opts = {}) {
    // 卷页跨章提交时 keepOverlay：新章在卷页下层画面下渲染好再撤覆盖层，不闪帧
    if (!opts.keepOverlay) { cancelAnim(); clearSnapshots(); }
    sectionIndex = Math.max(0, Math.min(book.sections.length - 1, index));
    page = 0; within = target.within || 0;
    const html = await book.sectionHtml(sectionIndex);
    if (destroyed) return;
    const fixed = isFixed(sectionIndex);
    const vp = fixed ? (viewportOf(html) || { width: 600, height: 800 }) : null;
    body.innerHTML = '';
    body.classList.toggle('epub-paginated', cur.mode === 'paginated' && !fixed);
    stage = document.createElement('div');
    stage.className = 'epub-stage' + (fixed ? ' fixed' : '');
    iframe = document.createElement('iframe');
    iframe.className = 'epub-frame';
    iframe.setAttribute('sandbox', 'allow-same-origin');
    iframe.setAttribute('title', book.title || 'epub');
    stage.appendChild(iframe);
    body.appendChild(stage);
    const { docHtml, maybeFullbleed } = sectionDocHtml(sectionIndex, html);
    await new Promise(resolve => {
      iframe.onload = resolve;
      iframe.srcdoc = docHtml;
    });
    if (destroyed) return;
    const doc = iframe.contentDocument;
    // 书内 body 字体真内嵌加载 → 撤掉阅读器正文字体覆盖（精排优先）；
    // 只声明没带字体文件（如样本的 DK-SONGTI）→ 用阅读器默认/自备字体
    try {
      const bf = doc.getElementById('cl-body-font');
      if (bf && doc.body && doc.fonts) {
        bf.disabled = true;
        const fam = (getComputedStyle(doc.body).fontFamily.split(',')[0] || '')
          .trim().replace(/^["']|["']$/g, '');
        const generic = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|宋体|黑体|楷体|仿宋|微软雅黑)$/i.test(fam);
        let bookFontLoaded = false;
        if (fam && !generic) {
          const faces = await doc.fonts.load(`16px "${fam}"`).catch(() => []);
          bookFontLoaded = faces.length > 0
            && [...doc.fonts].some(f => f.family.replace(/["']/g, '') === fam && f.status === 'loaded');
        }
        bf.disabled = bookFontLoaded;
        if (!bf.disabled && cur.font !== 'system') await doc.fonts.load(`350 ${cur.font === 'custom' ? CUSTOM_FS : DEFAULT_FS}px "${cur.font === 'custom' ? 'CLCustomFont' : 'CLReaderFont'}"`, '复孕渐').catch(() => []);
      }
    } catch {}
    // 等字体/图片基本就绪再量尺寸，避免分页数漂移
    try { await doc.fonts?.ready; } catch {}
    await Promise.race([
      Promise.all([...doc.images].map(img => img.complete ? null : new Promise(r => { img.onload = img.onerror = r; }))),
      new Promise(r => setTimeout(r, 2500)),
    ]);
    if (destroyed) return;
    const fullbleed = maybeFullbleed && isFullbleed(doc);
    curFullbleed = fullbleed;
    body.classList.toggle('epub-fullbleed', fullbleed);
    if (fullbleed) {
      // svg 封面按 slice 裁切铺满（书里写的是 meet 整图缩小）
      doc.querySelectorAll('svg').forEach(svg => svg.setAttribute('preserveAspectRatio', 'xMidYMid slice'));
    }
    markBleed(doc);
    bindDoc(doc);
    applyAnnotationsToDoc(doc, sectionIndex); // 划线恢复（不改布局尺寸）
    layout(fixed, vp, fullbleed);
    // 定位：分页时 within 比例优先（CFI 常落在跨多页的容器元素上，跳过去会回第1页）；
    // 滚动时 CFI 优先，fragment 次之
    if (target.cfi && !(cur.mode === 'paginated' && target.within > 0)) {
      const parsed = parseCfi(target.cfi);
      if (parsed && parsed.section === sectionIndex) gotoElement(elementForCfi(doc, parsed.steps));
      else if (target.within) gotoWithin(target.within);
    } else if (target.fragment) {
      const el = doc.getElementById(target.fragment) || doc.querySelector(`[name="${CSS.escape(target.fragment)}"]`);
      if (el) gotoElement(el); else gotoWithin(within);
    } else gotoWithin(within);
    report();
  }

  function layout(fixed, vp, fullbleed = false) {
    if (fullbleed) {
      stage.style.width = ''; stage.style.height = '100%'; stage.style.margin = '';
      iframe.style.transform = '';
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      pageCount = 1;
      return;
    }
    const doc = iframe.contentDocument;
    if (fixed && vp) {
      const cw = body.clientWidth, ch = body.clientHeight;
      const scale = cur.mode === 'paginated'
        ? Math.min(cw / vp.width, ch / vp.height) : cw / vp.width;
      iframe.style.width = vp.width + 'px';
      iframe.style.height = vp.height + 'px';
      iframe.style.transform = `scale(${scale})`;
      iframe.style.transformOrigin = 'top left';
      stage.style.width = Math.round(vp.width * scale) + 'px';
      stage.style.height = Math.round(vp.height * scale) + 'px';
      stage.style.margin = '0 auto';
      pageCount = 1;
      return;
    }
    stage.style.width = ''; stage.style.height = ''; stage.style.margin = '';
    iframe.style.transform = '';
    if (cur.mode === 'paginated') {
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      const de = doc.documentElement;
      const pageW = body.clientWidth;
      pageCount = Math.max(1, Math.round(de.scrollWidth / pageW));
    } else {
      iframe.style.width = '100%';
      const h = Math.max(doc.documentElement.scrollHeight, doc.body?.scrollHeight || 0);
      iframe.style.height = h + 'px';
      pageCount = 1;
    }
  }

  function gotoWithin(frac) {
    within = Math.max(0, Math.min(1, frac || 0));
    const doc = iframe.contentDocument;
    if (isFixed(sectionIndex)) { page = 0; return; }
    if (cur.mode === 'paginated') {
      page = Math.min(pageCount - 1, Math.round(within * (pageCount - 1)) || 0);
      scrollToPage(page);
    } else {
      const max = body.scrollHeight - body.clientHeight;
      body.scrollTop = max > 0 ? within * max : 0;
    }
  }
  // 多栏末页切字根因：Chrome 的 scrollWidth 不计 html 右内边距，实测整章
  // scrollWidth = 页数*屏宽 - 右边距，末页目标 scrollLeft 超出可滚动上限被钳住，
  // 整页右移一个边距、行尾字出屏（真机每章最后一页都切）。foliate-js 靠展开
  // iframe 整章宽+容器滚动避开钳制；这里等效补偿：钳住多少，body 就用
  // transform 补多少，只动合成层、不改分页。
  let scrollComp = 0;
  function scrollDocToPage(doc, p, W) {
    const rtl = getComputedStyle(doc.documentElement).direction === 'rtl'
      || getComputedStyle(doc.body).writingMode?.includes('vertical');
    const x = p * W;
    if (doc.body) doc.body.style.transform = '';
    // Chrome 对 RTL/竖排多栏用负 scrollLeft
    doc.documentElement.scrollLeft = rtl ? -x : x;
    if (doc.body) doc.body.scrollLeft = rtl ? -x : x;
    const actual = Math.abs(doc.documentElement.scrollLeft);
    const comp = Math.max(0, x - actual);
    if (doc.body && comp > 0.5) doc.body.style.transform = `translateX(${rtl ? comp : -comp}px)`;
    return comp;
  }
  function scrollToPage(p) {
    page = Math.max(0, Math.min(pageCount - 1, p));
    scrollComp = scrollDocToPage(iframe.contentDocument, page, body.clientWidth);
    within = pageCount > 1 ? page / (pageCount - 1) : 0;
  }
  function gotoElement(el) {
    if (!el) return gotoWithin(0);
    const doc = iframe.contentDocument;
    if (isFixed(sectionIndex)) return;
    if (cur.mode === 'paginated') {
      const rect = el.getBoundingClientRect();
      const de = doc.documentElement;
      const rtl = getComputedStyle(de).direction === 'rtl'
        || getComputedStyle(doc.body).writingMode?.includes('vertical');
      const pageW = body.clientWidth;
      const x = rtl ? Math.abs(de.scrollLeft) + scrollComp + (pageW - rect.right) + margin()
         : de.scrollLeft + scrollComp + rect.left;
      scrollToPage(Math.floor(Math.max(0, x) / pageW));
    } else {
      const rect = el.getBoundingClientRect();
      const frameTop = iframe.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
      body.scrollTop = Math.max(0, frameTop + rect.top - 12);
      syncWithinFromScroll();
    }
  }
  function syncWithinFromScroll() {
    if (cur.mode === 'paginated' || isFixed(sectionIndex)) return;
    const max = body.scrollHeight - body.clientHeight;
    within = max > 0 ? Math.max(0, Math.min(1, body.scrollTop / max)) : 0;
  }

  function currentCfi() {
    const doc = iframe?.contentDocument;
    if (!doc?.body) return `epubcfi(/6/${(sectionIndex + 1) * 2}!/4)`;
    let el = null;
    try {
      const x = margin() + 6;
      const y = cur.mode === 'paginated' ? 40 : 30;
      const els = doc.elementsFromPoint(x, y).filter(e => e !== doc.body && e !== doc.documentElement);
      el = els[els.length - 1] || els[0] || doc.body.firstElementChild;
    } catch {}
    return cfiForElement(sectionIndex, el || doc.body);
  }
  function fraction() {
    const before = book.sections.slice(0, sectionIndex).reduce((a, s) => a + s.size, 0);
    return Math.min(1, (before + within * (book.sections[sectionIndex]?.size || 0)) / book.totalSize);
  }
  function report() {
    if (destroyed || relocating) return;
    const tocIndex = tocIndexFor(sectionIndex);
    onRelocate?.({
      section: sectionIndex, page, pageCount, within,
      fraction: fraction(), cfi: currentCfi(),
      tocIndex, fullbleed: curFullbleed, fixed: isFixed(sectionIndex),
      chapterTitle: book.toc[tocIndex]?.label || '',
    });
    schedulePrebuild();
  }
  function tocIndexFor(index) {
    let best = -1;
    book.toc.forEach((t, i) => { if (t.index <= index) best = i; });
    return best;
  }

  /* ---------- 划线/笔记锚点、全文搜索、朗读句子 ----------
     锚点 = 章节 + 起止节点路径/偏移 + 原文 + 前后文。恢复时先验路径，文本对不上
     就按「前后文+原文」在章节文本里重定位，划线互相嵌套/刷新后都稳。 */
  let annotations = []; // [{id, section, startPath, startOffset, endPath, endOffset, text, prefix, suffix, color, note}]
  const HL_COLORS = { yellow: 'rgba(255,224,130,.65)', green: 'rgba(170,230,170,.65)', blue: 'rgba(165,205,255,.65)', pink: 'rgba(255,190,210,.7)' };
  function nodePath(node) {
    const path = [];
    let n = node;
    while (n && n !== n.ownerDocument.body) {
      const parent = n.parentNode;
      if (!parent) break;
      path.unshift([...parent.childNodes].indexOf(n));
      n = parent;
    }
    return path;
  }
  function nodeAtPath(doc, path) {
    let n = doc.body;
    for (const i of path || []) { n = n?.childNodes?.[i]; if (!n) return null; }
    return n;
  }
  // 章节纯文本 + 文本节点映射（跳过 script/style），搜索/锚点重定位共用
  function docTextMap(doc) {
    const walker = doc.createTreeWalker(doc.body, 4 /* SHOW_TEXT */, {
      acceptNode: n => /^(SCRIPT|STYLE)$/.test(n.parentNode?.tagName || '') ? 2 : 1,
    });
    let text = '';
    const segs = [];
    let n;
    while ((n = walker.nextNode())) {
      segs.push({ node: n, start: text.length, len: n.textContent.length });
      text += n.textContent;
    }
    return { text, segs };
  }
  function rangeFromTextSpan(doc, map, start, end) {
    const at = pos => {
      for (const s of map.segs) {
        if (pos <= s.start + s.len) return { node: s.node, offset: Math.max(0, pos - s.start) };
      }
      const last = map.segs[map.segs.length - 1];
      return last ? { node: last.node, offset: last.len } : null;
    };
    const a = at(start), b = at(end);
    if (!a || !b) return null;
    const range = doc.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    return range;
  }
  function anchorFromRange(range) {
    const doc = range.startContainer.ownerDocument;
    const map = docTextMap(doc);
    // 选区在章节文本中的位置（找前后文）
    let start = -1, end = -1;
    for (const s of map.segs) {
      if (s.node === range.startContainer) start = s.start + range.startOffset;
      if (s.node === range.endContainer) end = s.start + range.endOffset;
    }
    const text = range.toString();
    return {
      section: sectionIndex,
      startPath: nodePath(range.startContainer), startOffset: range.startOffset,
      endPath: nodePath(range.endContainer), endOffset: range.endOffset,
      text,
      prefix: start > 0 ? map.text.slice(Math.max(0, start - 30), start) : '',
      suffix: end >= 0 ? map.text.slice(end, end + 30) : '',
    };
  }
  function resolveAnchor(doc, ann) {
    // 先试节点路径
    const sn = nodeAtPath(doc, ann.startPath), en = nodeAtPath(doc, ann.endPath);
    if (sn?.nodeType === 3 && en?.nodeType === 3
      && ann.startOffset <= sn.textContent.length && ann.endOffset <= en.textContent.length) {
      const range = doc.createRange();
      range.setStart(sn, ann.startOffset);
      range.setEnd(en, ann.endOffset);
      if (range.toString() === ann.text) return range;
    }
    // 路径失效（划线嵌套改了 DOM）：按前后文+原文重定位
    const map = docTextMap(doc);
    let from = 0, best = -1, bestScore = -1;
    for (;;) {
      const i = map.text.indexOf(ann.text, from);
      if (i < 0) break;
      let score = 0;
      if (ann.prefix && map.text.slice(Math.max(0, i - ann.prefix.length), i) === ann.prefix) score += 2;
      if (ann.suffix && map.text.slice(i + ann.text.length, i + ann.text.length + ann.suffix.length) === ann.suffix) score += 2;
      if (score > bestScore) { bestScore = score; best = i; if (score === 4) break; }
      from = i + 1;
    }
    if (best < 0) return null;
    return rangeFromTextSpan(doc, map, best, best + ann.text.length);
  }
  function wrapRange(doc, range, className, dataset = {}, style = '') {
    const walker = doc.createTreeWalker(doc.body, 4);
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) {
      if (range.intersectsNode(n) && n.textContent.length) nodes.push(n);
    }
    let firstMark = null;
    for (const node of nodes) {
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.textContent.length;
      if (end <= start) continue;
      const part = start === 0 && end === node.textContent.length ? node : node.splitText(start);
      if (end - start < part.textContent.length) part.splitText(end - start);
      const mark = doc.createElement('mark');
      mark.className = className;
      Object.assign(mark.dataset, dataset);
      if (style) mark.setAttribute('style', style);
      part.parentNode.insertBefore(mark, part);
      mark.appendChild(part);
      firstMark = firstMark || mark;
    }
    return firstMark;
  }
  function unwrapMarks(doc, selector) {
    doc.querySelectorAll(selector).forEach(mark => {
      const parent = mark.parentNode;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      mark.remove();
      parent.normalize();
    });
  }
  // 把本章划线画进文档（真页与卷页克隆页共用）；逆序应用避免节点路径互相干扰
  function applyAnnotationsToDoc(doc, section) {
    const list = annotations.filter(a => a.section === section);
    for (const ann of [...list].reverse()) {
      if (doc.querySelector(`mark.cl-hl[data-id="${CSS.escape(ann.id)}"]`)) continue;
      const range = resolveAnchor(doc, ann);
      if (range) wrapRange(doc, range, 'cl-hl', { id: ann.id },
        `background:${HL_COLORS[ann.color] || HL_COLORS.yellow}`);
    }
  }
  function refreshAnnotationMarks() {
    const doc = iframe?.contentDocument;
    if (!doc) return;
    unwrapMarks(doc, 'mark.cl-hl');
    applyAnnotationsToDoc(doc, sectionIndex);
    clearSnapshots(true); // 卷页克隆页也要带最新划线，淘汰克隆池
    schedulePrebuild();
  }

  /* 全文搜索：逐节提取文本（缓存），时间片渐进出结果，大书不卡死 */
  const sectionTextCache = new Map();
  async function sectionText(i) {
    if (!sectionTextCache.has(i)) {
      const doc = await book.sectionDoc(i);
      sectionTextCache.set(i, docTextMap(doc).text);
    }
    return sectionTextCache.get(i);
  }
  let searchToken = 0;
  async function searchBook(keyword, onUpdate) {
    const kw = (keyword || '').trim();
    const token = ++searchToken;
    const results = [];
    const MAX = 300;
    if (!kw) { onUpdate?.({ results, done: 0, total: 0, finished: true, truncated: false }); return results; }
    const total = book.sections.length;
    let sliceStart = performance.now();
    for (let i = 0; i < total; i++) {
      if (token !== searchToken || destroyed) return results;
      let text = '';
      try { text = await sectionText(i); } catch {}
      let from = 0, occ = 0;
      for (;;) {
        const at = text.indexOf(kw, from);
        if (at < 0) break;
        if (results.length < MAX) {
          results.push({
            section: i, occurrence: occ, keyword: kw,
            chapterTitle: book.toc[tocIndexFor(i)]?.label || `第 ${i + 1} 节`,
            context: text.slice(Math.max(0, at - 24), at + kw.length + 24).replace(/\s+/g, ' '),
            at,
          });
        }
        occ++; from = at + Math.max(1, kw.length);
      }
      if (performance.now() - sliceStart > 14) {
        onUpdate?.({ results: [...results], done: i + 1, total, finished: false, truncated: results.length >= MAX });
        await new Promise(r => setTimeout(r, 0));
        sliceStart = performance.now();
      }
    }
    onUpdate?.({ results, done: total, total, finished: true, truncated: results.length >= MAX });
    return results;
  }
  async function gotoHit(hit) {
    if (!hit) return false;
    if (hit.section !== sectionIndex) await render(hit.section, { within: 0 });
    const doc = iframe?.contentDocument;
    if (!doc) return false;
    unwrapMarks(doc, 'mark.cl-search');
    const map = docTextMap(doc);
    // occurrence 是原文出现序；划线 mark 不改文本内容，序数仍对得上
    let from = 0, at = -1;
    for (let k = 0; k <= hit.occurrence; k++) {
      at = map.text.indexOf(hit.keyword, from);
      if (at < 0) break;
      from = at + Math.max(1, hit.keyword.length);
    }
    if (at < 0) return false;
    const range = rangeFromTextSpan(doc, map, at, at + hit.keyword.length);
    if (!range) return false;
    const mark = wrapRange(doc, range, 'cl-search');
    if (mark) gotoElement(mark);
    report();
    clearSnapshots(true); schedulePrebuild();
    return true;
  }

  /* 朗读句子：当前章段落切句，元素引用留引擎内，高亮走 CSS Highlight API */
  let ttsSentences = [];
  function chapterSentences() {
    const doc = iframe?.contentDocument;
    ttsSentences = [];
    if (!doc?.body) return [];
    const els = doc.querySelectorAll('h1,h2,h3,h4,p,li,blockquote');
    const list = els.length ? [...els] : [doc.body];
    for (const el of list) {
      const raw = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!raw) continue;
      const parts = raw.match(/[^。！？；…]+[。！？；…]?/g) || [raw];
      for (const part of parts) {
        const text = part.trim();
        if (text) ttsSentences.push({ text, el });
      }
    }
    return ttsSentences.map(s => s.text);
  }
  function highlightSentence(index) {
    const doc = iframe?.contentDocument;
    if (!doc) return;
    const item = ttsSentences[index];
    try { doc.defaultView.CSS?.highlights?.delete('cl-tts'); } catch {}
    doc.querySelectorAll('.cl-tts-para').forEach(el => el.classList.remove('cl-tts-para'));
    if (!item) return;
    let done = false;
    try {
      const HL = doc.defaultView.Highlight;
      if (HL && doc.defaultView.CSS?.highlights) {
        // 在段落文本里定位这一句
        const map = (() => {
          const walker = doc.createTreeWalker(item.el, 4);
          let text = ''; const segs = []; let n;
          while ((n = walker.nextNode())) { segs.push({ node: n, start: text.length, len: n.textContent.length }); text += n.textContent; }
          return { text, segs };
        })();
        const at = map.text.replace(/\s+/g, ' ').indexOf(item.text.slice(0, 12));
        if (at >= 0) {
          const range = rangeFromTextSpan(doc, map, at, Math.min(map.text.length, at + item.text.length));
          if (range) {
            doc.defaultView.CSS.highlights.set('cl-tts', new HL(range));
            done = true;
          }
        }
      }
    } catch {}
    if (!done) item.el.classList.add('cl-tts-para');
    // 当前句不在当前页就跳过去
    if (cur.mode === 'paginated' && !isFixed(sectionIndex)) {
      const rect = item.el.getBoundingClientRect();
      if (rect.left < 0 || rect.left >= body.clientWidth) gotoElement(item.el);
    } else if (cur.mode === 'scroll') {
      const rect = item.el.getBoundingClientRect();
      if (rect.top < 60 || rect.top > body.clientHeight - 80) gotoElement(item.el);
    }
    report();
  }
  function clearSentenceHighlight() { highlightSentence(-1); }
  function pageExcerpt() {
    const doc = iframe?.contentDocument;
    if (!doc?.body) return '';
    try {
      const els = doc.elementsFromPoint(margin() + 12, 130);
      const p = els.find(e => /^(P|H1|H2|H3|LI)$/.test(e.tagName));
      if (p) return (p.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    } catch {}
    return (doc.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  /* ---------- 文档内交互：链接/脚注/图片/翻页手势 ---------- */
  function bindDoc(doc) {
    doc.addEventListener('contextmenu', e => e.preventDefault()); // 长按选字走自己的菜单
    // 选字（原生拖选/长按选词）→ 通知界面层弹选字菜单
    let selTimer = 0;
    doc.addEventListener('selectionchange', () => {
      clearTimeout(selTimer);
      selTimer = setTimeout(() => {
        if (destroyed || doc !== iframe?.contentDocument) return;
        const sel = doc.getSelection?.();
        const text = sel?.toString().trim() || '';
        if (!text || !sel.rangeCount) { onSelect?.(null); return; }
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        onSelect?.({ text, anchor: anchorFromRange(range), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } });
      }, 220);
    });
    doc.addEventListener('click', async e => {
      if (Date.now() < suppressClickUntil) return; // 刚拖完翻页，别误触菜单/链接
      const hl = e.target.closest?.('mark.cl-hl');
      if (hl && !doc.getSelection?.()?.toString().trim()) {
        const rect = hl.getBoundingClientRect();
        onHighlightTap?.(hl.dataset.id, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });
        return;
      }
      if (doc.getSelection?.()?.toString().trim()) return; // 选字状态点按不翻页/不出菜单
      const a = e.target.closest?.('a[href]');
      const img = e.target.closest?.('img');
      const svg = e.target.closest?.('svg');
      // 翻页区优先：两侧点按永远翻页，不误触图片放大；
      // 整页图/封面页（fullbleed）和出血大图点按只翻页/唤菜单，不放大
      const vw = doc.documentElement.clientWidth, vh = doc.documentElement.clientHeight;
      const inTurnZone = cur.mode === 'paginated' && (e.clientX < vw * 0.3 || e.clientX > vw * 0.7);
      const isPageImage = el => {
        if (curFullbleed) return true;
        const r = el.getBoundingClientRect();
        return r.width >= vw * 0.92 && r.height >= vh * 0.42;
      };
      // 正文插图明确点中（中央区）才放大；图片被链接包着时点按是看图，不是跳链接
      if (img && !inTurnZone && !isPageImage(img)) {
        e.preventDefault();
        // srcset 里挑最大的一张（原图），别拿缩略图拉大
        let src = img.currentSrc || img.src;
        const cands = (img.getAttribute('srcset') || '').split(',')
          .map(x => x.trim().split(/\s+/)).filter(x => x[0]);
        if (cands.length > 1) {
          cands.sort((x, y) => (parseFloat(y[1]) || 0) - (parseFloat(x[1]) || 0));
          if (/^(blob:|data:)/.test(cands[0][0])) src = cands[0][0];
        }
        zoomImage(src, img.alt || '');
        return;
      }
      if (a && !(inTurnZone && a.querySelector('img,svg')) && !(a.querySelector('img,svg') && isPageImage(a.querySelector('img,svg')))) {
        const href = a.getAttribute('href') || '';
        if (/^https?:/i.test(href)) { e.preventDefault(); window.open(href, '_blank', 'noopener'); return; }
        if (href.startsWith('blob:') || href.startsWith('data:')) return;
        e.preventDefault();
        const type = a.getAttribute('epub:type') || a.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type') || '';
        const isNote = /noteref/.test(type) || a.getAttribute('role') === 'doc-noteref';
        await followLink(href, isNote);
        return;
      }
      if (svg && svg.querySelector('image') && !inTurnZone && !isPageImage(svg)) {
        e.preventDefault();
        // 直接取 SVG 里嵌的原图地址；序列化整个 SVG 当 <img> 时外部 blob 资源加载不了，
        // 只剩占位/空白被拉满屏（马赛克）
        const inner = svg.querySelector('image');
        const href = inner.getAttribute('href') || inner.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') || '';
        if (/^(blob:|data:)/.test(href)) { zoomImage(href, ''); return; }
        const blob = new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' });
        zoomImage(URL.createObjectURL(blob), '');
        return;
      }
      const w = doc.documentElement.clientWidth;
      if (e.clientX > w * 0.3 && e.clientX < w * 0.7) {
        if (!doc.getSelection?.()?.toString()) onTapCenter?.();
      } else if (cur.mode === 'paginated') {
        // 点按两侧与拖动走同一翻页动画（固定版式/无动画时内部直接换页）
        turnAnimated(e.clientX < w * 0.3 ? -1 : 1);
      }
    });
    // 跟手拖动翻页（pointer 事件统一触摸/鼠标；链接/图片上按下不拖，保留点击/放大）
    doc.addEventListener('pointerdown', e => onPointerDown(doc, e));
    doc.addEventListener('pointermove', e => onPointerMove(e));
    doc.addEventListener('pointerup', e => onPointerUp(e));
    doc.addEventListener('pointercancel', e => onPointerUp(e, true));
    // 分页已 touch-action:none 禁原生横滚，页码只由翻页/定位逻辑改；
    // 不再用 scroll 事件同步页码（程序定位后布局未稳时它会把页码改回去、跳页）
  }
  body.onscroll = () => { syncWithinFromScroll(); report(); };

  async function followLink(href, isNote) {
    const [pathPart, fragment] = href.split('#');
    const targetPath = pathPart ? resolvePath(book.sections[sectionIndex].path, pathPart) : book.sections[sectionIndex].path;
    const targetIndex = book.sections.findIndex(s => s.path === targetPath);
    if (targetIndex < 0) return;
    if (isNote || fragment) {
      const doc = targetIndex === sectionIndex ? iframe.contentDocument : await book.sectionDoc(targetIndex);
      const el = fragment ? (doc.getElementById(fragment) || doc.querySelector(`[name="${CSS.escape(fragment)}"]`)) : null;
      const elType = el?.getAttribute('epub:type') || el?.getAttribute('role') || '';
      if (el && (isNote || /footnote|endnote|doc-footnote|doc-endnote/.test(elType))) {
        await showFootnote(el, targetIndex);
        return;
      }
    }
    await render(targetIndex, { fragment: fragment || '' });
  }

  async function showFootnote(el, fromSection) {
    closePopup();
    const wrap = document.createElement('div');
    wrap.className = 'epub-popup-wrap';
    wrap.id = 'epubPopup';
    const panel = document.createElement('div');
    panel.className = 'epub-popup';
    const head = document.createElement('div');
    head.className = 'epub-popup-head';
    head.innerHTML = '<span>注释</span>';
    const close = document.createElement('button');
    close.className = 'icon-btn'; close.textContent = '✕';
    close.onclick = closePopup;
    head.appendChild(close);
    const content = document.createElement('div');
    content.className = 'epub-popup-body';
    const shadow = content.attachShadow({ mode: 'open' });
    // 把书籍样式带进弹窗，注释保持原排版
    let css = '';
    for (const [path, text] of book.cssTextCache) css += text + '\n';
    if (!css) {
      // 还没加载过 css 时，从当前章节的 link 里补
      const doc = iframe.contentDocument;
      for (const link of doc.querySelectorAll('link[rel="stylesheet"]')) {
        try { css += await (await fetch(link.href)).text(); } catch {}
      }
    }
    const clone = el.cloneNode(true);
    clone.querySelectorAll('a').forEach(a => a.removeAttribute('href'));
    shadow.innerHTML = `<style>${css.replace(/<\/style/gi, '<\\/style')}
      :host{font-size:16px;line-height:1.75;color:#333}img,svg{max-width:100%;height:auto}</style>`;
    shadow.appendChild(clone);
    panel.append(head, content);
    wrap.appendChild(panel);
    wrap.onclick = e => { if (e.target === wrap) closePopup(); };
    root.appendChild(wrap);
  }
  function closePopup() { root.querySelector('#epubPopup')?.remove(); }

  function zoomImage(src, alt) {
    closeZoom();
    const wrap = document.createElement('div');
    wrap.className = 'epub-zoom-wrap';
    wrap.id = 'epubZoom';
    wrap.innerHTML = `<div class="epub-zoom-bar">
        <button class="icon-btn" data-z="out">−</button>
        <button class="icon-btn" data-z="in">＋</button>
        <button class="icon-btn" data-z="close">✕</button></div>
      <div class="epub-zoom-stage"><img alt=""></div>`;
    const img = wrap.querySelector('img');
    img.alt = alt;
    // 小图不拉大成马赛克：显示宽度不超过原图宽；加载失败明确提示不留空白占位
    img.onload = () => { if (img.naturalWidth) img.style.width = `min(100%, ${img.naturalWidth}px)`; };
    img.onerror = () => { wrap.querySelector('.epub-zoom-stage').innerHTML =
      '<div style="color:#ccc;font-size:15px">这张图读不出来</div>'; };
    img.src = src;
    let scale = 1, tx = 0, ty = 0;
    const apply = () => { img.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`; };
    wrap.querySelector('[data-z="close"]').onclick = closeZoom;
    wrap.querySelector('[data-z="in"]').onclick = () => { scale = Math.min(6, scale * 1.35); apply(); };
    wrap.querySelector('[data-z="out"]').onclick = () => { scale = Math.max(0.5, scale / 1.35); if (scale <= 1) { tx = ty = 0; } apply(); };
    img.ondblclick = () => { scale = scale > 1 ? 1 : 2.2; tx = ty = 0; apply(); };
    const pointers = new Map();
    let lastDist = 0;
    const stageEl = wrap.querySelector('.epub-zoom-stage');
    stageEl.addEventListener('pointerdown', e => { pointers.set(e.pointerId, e); stageEl.setPointerCapture(e.pointerId); });
    stageEl.addEventListener('pointermove', e => {
      if (!pointers.has(e.pointerId)) return;
      const prev = pointers.get(e.pointerId);
      pointers.set(e.pointerId, e);
      if (pointers.size === 1 && scale > 1) { tx += e.clientX - prev.clientX; ty += e.clientY - prev.clientY; apply(); }
      if (pointers.size === 2) {
        const [p1, p2] = [...pointers.values()];
        const dist = Math.hypot(p1.clientX - p2.clientX, p1.clientY - p2.clientY);
        if (lastDist) { scale = Math.max(0.5, Math.min(6, scale * dist / lastDist)); apply(); }
        lastDist = dist;
      }
    });
    const endPointer = e => { pointers.delete(e.pointerId); lastDist = 0; };
    stageEl.addEventListener('pointerup', endPointer);
    stageEl.addEventListener('pointercancel', endPointer);
    wrap.onclick = e => { if (e.target === wrap || e.target === stageEl) closeZoom(); };
    root.appendChild(wrap);
  }
  function closeZoom() { root.querySelector('#epubZoom')?.remove(); }

  /* ---------- 翻页动画（仿真卷页 / 滑动 / 覆盖 / 无动画）----------
     参考漫读真卷页（整页位图+折线阴影+背面分条镜像）与 Legado SimulationPageDelegate 的
     分层顺序：下层页+投影 → 当前页平面区 → 卷带背面镜像+光影。精排页是 iframe 图文混排，
     拿不到整页位图，改用克隆 iframe 分层裁切等效：克隆页与真页同一份 HTML/CSS/字体/图片，
     章首图、红章名、词条、天真体、页眉页脚都随页一起卷。背面带用仿射镜像把掀起部分
     压进卷带（漫读是 56 条圆柱非线性压缩，这里单层仿射+渐变光影近似，折线为直线倾斜，
     非 Legado 贝塞尔曲线）。快照在 relocate 后空闲预建，拖动时只改 transform/clip-path。 */
  let anim = { phase: 'idle', dir: 0, dx: 0, dragY: 0, snap: null, layers: null, raf: 0, tweenDone: null };
  let drag = null;
  let suppressClickUntil = 0;
  const snapCache = new Map(); // dir -> snapshot
  let snapHolders = null, prebuildTimer = 0, prebuildToken = 0;

  const pageAnimMode = () => ['simulation', 'slide', 'cover', 'none'].includes(cur.pageAnim) ? cur.pageAnim : 'simulation';
  const bandMax = () => Math.max(64, Math.min(140, body.clientWidth * 0.26));
  const bandFor = lifted => bandMax() * Math.min(1, Math.max(0.3, 0.3 + lifted / Math.max(1, body.clientWidth * 0.55)));
  function canTurn(dir) {
    return dir > 0
      ? page < pageCount - 1 || sectionIndex < book.sections.length - 1
      : page > 0 || sectionIndex > 0;
  }
  function currentInfo() {
    return {
      section: sectionIndex, page, pageCount, fullbleed: curFullbleed,
      chapterTitle: book.toc[tocIndexFor(sectionIndex)]?.label || '',
    };
  }
  function targetInfo(dir) {
    if (dir > 0 && page < pageCount - 1) return { ...currentInfo(), page: page + 1 };
    if (dir < 0 && page > 0) return { ...currentInfo(), page: page - 1 };
    const section = sectionIndex + dir;
    if (section < 0 || section >= book.sections.length) return null;
    return {
      section, page: dir > 0 ? 0 : -1, pageCount: 0, fullbleed: false, adjacent: true,
      chapterTitle: book.toc[tocIndexFor(section)]?.label || '',
    };
  }
  const settingsSig = () => JSON.stringify([cur.mode, cur.pageAnim, cur.bg, cur.font, cur.fs, cur.lhPx, cur.ls, cur.pm, cur.margin, cur.original, cur.justify, cur.indent, body.clientWidth, body.clientHeight]);
  const snapKey = dir => `${dir}|${sectionIndex}|${page}|${settingsSig()}`;

  // 快照层预置在两个固定容器（下层 z3 / 顶层 z5），卷页时只改可见性：
  // 克隆 iframe 一旦被移动 DOM 就会重载、滚动位置重置，下层页会变回第1页
  function ensureSnapHolders() {
    if (!snapHolders) {
      const under = document.createElement('div');
      under.className = 'curl-snap-holder curl-under';
      const top = document.createElement('div');
      top.className = 'curl-snap-holder curl-top';
      root.append(under, top);
      snapHolders = { under, top };
    }
    return snapHolders;
  }
  function chromeEl(info) {
    const el = document.createElement('div');
    el.className = 'curl-chrome';
    el.innerHTML = '<div class="curl-header"></div><div class="curl-status"><span class="curl-clock"></span><span class="curl-page"></span></div>';
    updateChrome(el, info);
    return el;
  }
  function updateChrome(wrap, info) {
    if (!wrap || !info) return;
    const { clock = '', menuOpen = false } = getChromeState?.() || {};
    const header = wrap.querySelector('.curl-header');
    const status = wrap.querySelector('.curl-status');
    if (header) {
      header.textContent = info.chapterTitle || '';
      header.style.display = (!menuOpen && !info.fullbleed && info.page > 0 && info.chapterTitle) ? '' : 'none';
    }
    if (status) {
      status.style.display = (!menuOpen && !info.fullbleed) ? '' : 'none';
      const c = status.querySelector('.curl-clock'); if (c) c.textContent = clock;
      const p = status.querySelector('.curl-page');
      if (p) p.textContent = info.pageCount ? `${info.page + 1} / ${info.pageCount}` : '';
    }
  }
  // 克隆页的正文字体覆盖开关与真页保持一致（书内字体真内嵌时撤掉阅读器字体）
  async function syncBodyFont(doc, index) {
    try {
      const bf = doc.getElementById('cl-body-font');
      if (!bf || !doc.body || !doc.fonts) return;
      if (index === sectionIndex && iframe?.contentDocument) {
        bf.disabled = !!iframe.contentDocument.getElementById('cl-body-font')?.disabled;
        return;
      }
      bf.disabled = true;
      const fam = (getComputedStyle(doc.body).fontFamily.split(',')[0] || '').trim().replace(/^["']|["']$/g, '');
      const generic = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|宋体|黑体|楷体|仿宋|微软雅黑)$/i.test(fam);
      let loaded = false;
      if (fam && !generic) {
        const faces = await doc.fonts.load(`16px "${fam}"`).catch(() => []);
        loaded = faces.length > 0 && [...doc.fonts].some(f => f.family.replace(/["']/g, '') === fam && f.status === 'loaded');
      }
      bf.disabled = loaded;
    } catch {}
  }
  // 克隆池：同章克隆 iframe 按 holder+章节+设置复用，翻页只改 scrollLeft 定位，
  // 不再每页序列化+解析整章（实测节流4x每页重建约1.1s、快翻要等1.4s，是真机卡顿主源；
  // foliate-js 同理单 iframe 整章复用、拖动只滚容器）。每章每方向最多建一次，
  // 跨章后下层克隆正是新章文档，继续复用给下一页。
  const clonePool = new Map(); // `${holder}|${section}|${sig}` -> wrap
  function pruneClonePool() {
    const sig = settingsSig();
    for (const [k, wrap] of clonePool) {
      const [, sec, s] = k.split('|');
      if (s !== sig || Math.abs(Number(sec) - sectionIndex) > 1 || !wrap.isConnected) {
        wrap.remove(); clonePool.delete(k);
      }
    }
  }
  // 克隆一页：同章克隆当前文档序列化，相邻章用同一套 sectionHtml+叠加层构建；
  // 加载后滚到目标页。返回 wrapper（iframe+页眉页脚），info 被补全 page/pageCount/fullbleed。
  async function cloneFrame(info, { back = false, holder = 'top' } = {}) {
    pruneClonePool();
    const poolKey = `${holder}|${info.section}|${settingsSig()}`;
    const pooled = clonePool.get(poolKey);
    if (pooled?.isConnected) {
      const doc = pooled.querySelector('iframe')?.contentDocument;
      if (doc?.body) {
        info.fullbleed = !!pooled._fullbleed;
        if (!info.pageCount) info.pageCount = pooled._pageCount || 1;
        if (info.page < 0) info.page = info.pageCount - 1;
        applyAnnotationsToDoc(doc, info.section);
        if (!info.fullbleed && cur.mode === 'paginated') {
          scrollDocToPage(doc, info.page, Math.max(1, body.clientWidth));
        }
        pooled.style.background = cur.bg || '#ececea';
        pooled.style.visibility = 'hidden';
        pooled.style.transform = '';
        if (pooled.firstElementChild) pooled.firstElementChild.style.transform = '';
        const chrome = pooled.querySelector('.curl-chrome');
        if (chrome) updateChrome(pooled, info);
        else pooled.firstElementChild.appendChild(chromeEl(info));
        pooled._info = info;
        return pooled;
      }
      pooled.remove(); clonePool.delete(poolKey);
    }
    const wrap = document.createElement('div');
    wrap.className = 'curl-layer';
    wrap.style.background = cur.bg || '#ececea';
    wrap.style.visibility = 'hidden';
    const inner = document.createElement('div');
    inner.className = back ? 'curl-back-inner' : 'curl-layer-inner';
    const frame = document.createElement('iframe');
    frame.className = 'curl-frame';
    frame.setAttribute('sandbox', 'allow-same-origin');
    frame.setAttribute('title', 'page');
    inner.appendChild(frame);
    wrap.appendChild(inner);
    ensureSnapHolders()[holder].appendChild(wrap);
    let docHtml, maybeFullbleed = false;
    if (info.section === sectionIndex && iframe?.contentDocument?.documentElement) {
      docHtml = '<!doctype html>\n' + iframe.contentDocument.documentElement.outerHTML;
      maybeFullbleed = curFullbleed;
    } else {
      const html = await book.sectionHtml(info.section);
      ({ docHtml, maybeFullbleed } = sectionDocHtml(info.section, html));
    }
    await new Promise(resolve => { frame.onload = resolve; frame.srcdoc = docHtml; });
    const doc = frame.contentDocument;
    if (!doc) throw new Error('克隆页加载失败');
    await syncBodyFont(doc, info.section);
    // 等待封顶：旧版等全部图片最长 1.5s，预建赶不上拖动、快照迟到造成闪烁；
    // 图片多为 blob 已缓存，字体/图片 350ms 内没好也先上，加载完自然显示
    await Promise.race([
      Promise.all([
        doc.fonts?.ready?.catch(() => {}),
        ...[...doc.images].map(img => img.complete ? null : new Promise(r => { img.onload = img.onerror = r; })),
      ]),
      new Promise(r => setTimeout(r, 180)),
    ]);
    markBleed(doc);
    applyAnnotationsToDoc(doc, info.section); // 克隆页带划线（同章序列化已含、相邻章补画）
    info.fullbleed = maybeFullbleed && isFullbleed(doc);
    if (info.fullbleed) doc.querySelectorAll('svg').forEach(svg => svg.setAttribute('preserveAspectRatio', 'xMidYMid slice'));
    const W = Math.max(1, body.clientWidth);
    if (!info.pageCount) info.pageCount = info.fullbleed ? 1 : Math.max(1, Math.round(doc.documentElement.scrollWidth / W));
    if (info.page < 0) info.page = info.pageCount - 1;
    if (!info.fullbleed && cur.mode === 'paginated') scrollDocToPage(doc, info.page, W);
    inner.appendChild(chromeEl(info));
    wrap._info = info;
    wrap._pageCount = info.pageCount;
    wrap._fullbleed = info.fullbleed;
    wrap._pooled = true;
    clonePool.set(poolKey, wrap);
    return wrap;
  }
  function fillBackText(inner, doc) {
    const W = body.clientWidth, H = body.clientHeight;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const frag = document.createDocumentFragment();
    let count = 0, node;
    const parentRect = new Map();
    while ((node = walker.nextNode()) && count < 500) {
      if (!node.textContent.trim()) continue;
      // 只算可见页的段落：整章逐节点 getClientRects 是预建长任务之一，
      // 先用父元素 rect 粗筛（跨栏段落 rect 横跨多页，仍会进细算，不漏行）
      const parent = node.parentElement;
      if (parent && parent !== doc.body) {
        if (!parentRect.has(parent)) parentRect.set(parent, parent.getBoundingClientRect());
        const pr = parentRect.get(parent);
        if (pr.right < -4 || pr.left > W || pr.bottom < -4 || pr.top > H) continue;
      }
      const range = doc.createRange();
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      let style = null;
      const text = node.textContent;
      const totalW = [...rects].reduce((a, r) => a + r.width, 0) || 1;
      let used = 0;
      for (const r of rects) {
        const n = Math.max(1, Math.round(text.length * r.width / totalW));
        const part = text.slice(used, used + n); used += n;
        if (r.width < 2 || r.left < -4 || r.left > W || r.top < -4 || r.top > H) continue;
        if (!style) style = getComputedStyle(node.parentElement);
        const s = document.createElement('span');
        s.className = 'curl-back-line';
        s.textContent = part;
        s.style.cssText = `left:${r.left}px;top:${r.top}px;width:${Math.ceil(r.width)}px;height:${Math.ceil(r.height)}px;`
          + `font-size:${style.fontSize};font-family:${style.fontFamily};font-weight:${style.fontWeight};color:${style.color}`;
        frag.appendChild(s);
        if (++count >= 500) break;
      }
    }
    inner.appendChild(frag);
  }
  async function buildSnapshot(dir) {
    const key = snapKey(dir);
    const hit = snapCache.get(dir);
    if (hit?.key === key) return hit;
    const target = targetInfo(dir);
    if (!target) return null;
    const mode = pageAnimMode();
    const curInfo = currentInfo();
    const layers = {};
    if (mode === 'simulation') {
      // 背面带用纸面层不克隆 iframe：克隆整章解析是长任务主源，少一层少一半预建成本，
      // 卷带光影由 backGrad 渐变承担（真书背面本就近纸面）
      const back = document.createElement('div');
      back.className = 'curl-layer curl-back-paper';
      back.style.background = cur.bg || '#ececea';
      back.style.visibility = 'hidden';
      back.appendChild(document.createElement('div')).className = 'curl-back-inner';
      ensureSnapHolders().top.appendChild(back);
      layers.back = back;
      if (dir > 0) layers.under = await cloneFrame({ ...target }, { holder: 'under' });
      else layers.flat = await cloneFrame({ ...target }, { holder: 'top' });
      // 背面镜像文字：空闲预建时提取可见页文字行渲染进纸面层，拖动只动 transform
      try {
        const srcDoc = dir > 0 ? iframe?.contentDocument
          : layers.flat.querySelector('iframe')?.contentDocument;
        if (srcDoc) fillBackText(back.firstElementChild, srcDoc);
      } catch {}
    } else if (mode === 'slide' || mode === 'cover') {
      layers.side = await cloneFrame({ ...target }, { holder: dir > 0 || mode === 'slide' ? 'under' : 'top' });
    } else return null;
    const resolvedTarget = (layers.under || layers.flat || layers.side)?._info || target;
    const snap = { key, dir, targetInfo: resolvedTarget, currentInfo: curInfo, layers };
    const old = snapCache.get(dir);
    if (old && old !== snap) releaseSnap(old, new Set(Object.values(layers)));
    // 池中克隆被本快照复用定位后，另一方向旧快照若引用同一层就失效（滚动位置已变）
    const other = snapCache.get(-dir);
    if (other && Object.values(other.layers).some(el => Object.values(layers).includes(el))) {
      releaseSnap(other, new Set(Object.values(layers)));
      snapCache.delete(-dir);
    }
    snapCache.set(dir, snap);
    return snap;
  }
  // 释放快照：池中克隆层只隐藏留复用（搬/删都会重载），背面纸面层直接删
  function releaseSnap(snap, keep = new Set()) {
    Object.values(snap.layers).forEach(el => {
      if (keep.has(el)) return;
      if (el._pooled) { el.style.visibility = 'hidden'; el.style.transform = ''; }
      else el.remove();
    });
  }
  function clearSnapshots(evictPool = false) {
    prebuildToken++;
    clearTimeout(prebuildTimer);
    for (const snap of snapCache.values()) releaseSnap(snap);
    snapCache.clear();
    if (evictPool) {
      for (const wrap of clonePool.values()) wrap.remove();
      clonePool.clear();
    } else pruneClonePool();
  }
  function schedulePrebuild() {
    if (destroyed || cur.mode !== 'paginated' || pageAnimMode() === 'none' || isFixed(sectionIndex)) return;
    clearTimeout(prebuildTimer);
    const token = ++prebuildToken;
    const sec = sectionIndex, pg = page;
    prebuildTimer = setTimeout(async () => {
      for (const dir of [1, -1]) {
        // 预建克隆是长任务（序列化+解析整章）：下一页空闲120ms建（克隆池复用只定位+背面文字），上一页1.5秒空闲后建，
        // 不抢翻页后紧接着的拖动帧（照 Readest 拖动中不预载相邻章）
        if (dir < 0) await new Promise(r => setTimeout(r, 1500));
        if (snapCache.get(dir)?.key === snapKey(dir)) continue;
        if (token !== prebuildToken || destroyed || anim.phase !== 'idle') return;
        if (sectionIndex !== sec || page !== pg || !canTurn(dir)) continue;
        const t = targetInfo(dir);
        if (!t || isFixed(t.section)) continue;
        try { await buildSnapshot(dir); } catch {}
      }
    }, 120);
  }
  async function ensureSnapshot(dir) {
    const hit = snapCache.get(dir);
    if (hit?.key === snapKey(dir)) return hit;
    try { return await buildSnapshot(dir); } catch { return null; }
  }

  function shadeDiv(cls) {
    const el = document.createElement('div');
    el.className = cls;
    return el;
  }
  function buildOverlay(dir, snap) {
    const mode = pageAnimMode();
    const underOverlay = document.createElement('div');
    underOverlay.className = 'curl-overlay curl-under';
    const topOverlay = document.createElement('div');
    topOverlay.className = 'curl-overlay curl-top';
    const layers = { underOverlay, topOverlay };
    const mainChrome = document.createElement('div');
    mainChrome.className = 'curl-layer curl-main-chrome';
    mainChrome.appendChild(chromeEl(snap.currentInfo));
    layers.mainChrome = mainChrome;
    // 快照层不搬节点（搬 iframe 会重载丢滚动），只显示；阴影/页眉页脚走覆盖层
    // 先保持隐藏，buildOverlay 返回后由调用方 applyAnim 定位再显示，防首帧整页闪现
    Object.values(snap.layers).forEach(el => { updateChrome(el, el._info); });
    if (mode === 'simulation') {
      layers.shadow = shadeDiv('curl-shadow-under');
      layers.flatShade = shadeDiv('curl-flat-shade');
      layers.backGrad = shadeDiv('curl-back-grad');
      layers.foldLine = shadeDiv('curl-line');
      layers.bandLine = shadeDiv('curl-line');
      if (dir > 0) {
        underOverlay.append(layers.shadow);
        topOverlay.append(layers.backGrad, layers.flatShade, mainChrome, layers.foldLine, layers.bandLine);
      } else {
        // 当前页眉页脚在真页之上、卷入页之下（被卷入页盖住的部分自然消失）
        snap.layers.flat.parentNode.insertBefore(mainChrome, snap.layers.flat);
        topOverlay.append(layers.shadow, layers.flatShade, layers.backGrad, layers.foldLine, layers.bandLine);
      }
    } else if (mode === 'slide') {
      topOverlay.append(mainChrome);
    } else if (mode === 'cover') {
      layers.shadow = shadeDiv('curl-cover-shadow');
      if (dir > 0) {
        topOverlay.append(layers.shadow, mainChrome);
      } else {
        snap.layers.side.parentNode.insertBefore(mainChrome, snap.layers.side);
        topOverlay.append(layers.shadow);
      }
    }
    root.append(underOverlay, topOverlay);
    root.classList.add('curling');
    root.classList.toggle('curl-sim', mode === 'simulation');
    // 调用方紧接着同步 applyAnim 定位，同帧内显示不闪
    Object.values(snap.layers).forEach(el => { el.style.visibility = 'visible'; });
    anim.layers = layers;
    anim.snap = snap;
    anim.W = body.clientWidth; anim.H = body.clientHeight; // 拖动中不再读布局尺寸
  }
  let applyRaf = 0;
  function scheduleApply() {
    if (applyRaf) return;
    applyRaf = requestAnimationFrame(() => { applyRaf = 0; if (anim.layers) applyAnim(); });
  }
  function applyAnim() {
    const { layers, dir, dx } = anim;
    if (!layers) return;
    const W = anim.W || body.clientWidth, H = anim.H || body.clientHeight;
    const mode = pageAnimMode();
    const snap = anim.snap;
    if (mode === 'slide') {
      stage.style.transform = `translate3d(${dx}px,0,0)`;
      layers.mainChrome.style.transform = `translate3d(${dx}px,0,0)`;
      snap.layers.side.style.transform = `translate3d(${dx + dir * W}px,0,0)`;
      return;
    }
    if (mode === 'cover') {
      if (dir > 0) {
        stage.style.transform = `translate3d(${dx}px,0,0)`;
        layers.mainChrome.style.transform = `translate3d(${dx}px,0,0)`;
        layers.shadow.style.transform = `translate3d(${W + dx}px,0,0)`;
      } else {
        snap.layers.side.style.transform = `translate3d(${dx - W}px,0,0)`;
        layers.shadow.style.transform = `translate3d(${dx}px,0,0)`;
      }
      return;
    }
    // 仿真卷页几何：折线 fold、卷带 band、触摸 Y 决定倾斜（照漫读/Legado）
    const lifted = Math.abs(dx);
    const band = bandFor(lifted);
    const fold = dir > 0 ? W + dx : dx - band;
    const tilt = Math.max(-36, Math.min(36, (0.5 - anim.dragY / Math.max(1, H)) * 72));
    const skew = Math.atan2(-2 * tilt, H) * 180 / Math.PI;
    // transform-only 遮罩（照 foliate-js 只动合成层）：不用 clip-path——它每帧逼 WebView
    // 重绘整屏 iframe 层，真机拖动卡。改溢出容器位移+内层反向位移，内容净静止、只合成。
    // 平面区容器右缘=fold；下层页揭示容器左缘=fold+band，压在真页之上显示目标页。
    const flatMask = (el, inner) => {
      el.style.transform = `translate3d(${fold - W}px,0,0) skewY(${skew}deg)`;
      if (inner) inner.style.transform = `skewY(${-skew}deg) translate3d(${W - fold}px,0,0)`;
    };
    if (dir > 0) {
      const under = snap.layers.under;
      under.style.transform = `translate3d(${fold + band}px,0,0) skewY(${skew}deg)`;
      under.firstElementChild.style.transform = `skewY(${-skew}deg) translate3d(${-(fold + band)}px,0,0)`;
      flatMask(layers.mainChrome, layers.mainChrome.firstElementChild);
    } else {
      flatMask(snap.layers.flat, snap.layers.flat.firstElementChild);
    }
    // 背面镜像：源区 [fold, W] 仿射压进卷带 [fold, fold+band] 并反转，页眉页脚一起镜像；
    // 外层容器位移+缩放裁出卷带，内层反解保持净映射与旧版一致
    const srcSpan = Math.max(1, W - fold);
    const a = -band / srcSpan;
    const b = fold + W * band / srcSpan;
    const back = snap.layers.back;
    back.style.transform = `translate3d(${fold}px,0,0) skewY(${skew}deg) scaleX(${band / W})`;
    back.firstElementChild.style.transform =
      `scaleX(${W / band}) skewY(${-skew}deg) translate3d(${-fold}px,0,0) translate3d(${b}px,0,0) skewY(${skew}deg) scaleX(${a})`;
    layers.backGrad.style.transform = `translate3d(${fold}px,0,0) skewY(${skew}deg) scaleX(${band / 110})`;
    layers.shadow.style.transform = `translate3d(${fold + band}px,0,0) skewY(${skew}deg)`;
    layers.flatShade.style.transform = `translate3d(${fold - 34}px,0,0) skewY(${skew}deg)`;
    layers.foldLine.style.transform = `translate3d(${fold}px,0,0) skewY(${skew}deg)`;
    layers.bandLine.style.transform = `translate3d(${fold + band}px,0,0) skewY(${skew}deg)`;
  }
  function cleanupAnim() {
    cancelAnimationFrame(anim.raf);
    cancelAnimationFrame(applyRaf); applyRaf = 0;
    if (anim.tweenDone) { const done = anim.tweenDone; anim.tweenDone = null; done(false); }
    if (anim.layers) {
      // 快照层原地隐藏留缓存（回弹后可复用；换页后预建会替换），不搬节点
      if (anim.snap) Object.values(anim.snap.layers).forEach(el => {
        el.style.clipPath = ''; el.style.transform = ''; el.style.visibility = 'hidden';
        if (el.firstElementChild) el.firstElementChild.style.transform = '';
      });
      anim.layers.mainChrome?.remove();
      anim.layers.underOverlay.remove();
      anim.layers.topOverlay.remove();
    }
    if (stage) { stage.style.clipPath = ''; stage.style.transform = ''; }
    root.classList.remove('curling', 'curl-committing', 'curl-sim');
    anim = { phase: 'idle', dir: 0, dx: 0, dragY: 0, snap: null, layers: null, raf: 0, tweenDone: null };
  }
  function cancelAnim() {
    if (anim.phase === 'idle') return;
    cleanupAnim();
  }
  function tweenDx(to, duration) {
    return new Promise(resolve => {
      const from = anim.dx;
      const start = performance.now();
      anim.tweenDone = resolve;
      const step = now => {
        if (anim.phase === 'idle') return;
        const t = Math.min(1, (now - start) / Math.max(1, duration));
        const e = 1 - (1 - t) * (1 - t); // easeOutQuad，照 foliate-js
        anim.dx = from + (to - from) * e;
        applyAnim();
        if (t < 1) anim.raf = requestAnimationFrame(step);
        else { anim.tweenDone = null; resolve(true); }
      };
      anim.raf = requestAnimationFrame(step);
    });
  }
  async function settle(commit) {
    const dir = anim.dir;
    const W = body.clientWidth;
    const mode = pageAnimMode();
    const travel = mode === 'simulation' ? W + bandMax() : W;
    const target = commit ? (dir > 0 ? -travel : travel) : 0;
    const dist = Math.abs(target - anim.dx);
    anim.phase = 'settle';
    const ok = await tweenDx(target, Math.max(160, Math.min(300, dist / Math.max(1, travel) * 300))); // 点按整程300ms，照 Readest
    if (!ok || anim.phase === 'idle') return;
    if (!commit) { cleanupAnim(); schedulePrebuild(); return; }
    anim.phase = 'committing';
    const snap = anim.snap;
    const targetInfo2 = snap?.targetInfo;
    // 提交期把目标页克隆层提到最上（curl-committing，照漫读目标位图压顶）：
    // 跨章 render 新建的 stage 带背景色且 z 高于下层克隆，新 iframe 未画出时会露一帧空白（真机实测闪）
    root.classList.add('curl-committing');
    const painted = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    if (targetInfo2 && targetInfo2.section === sectionIndex) {
      scrollToPage(targetInfo2.page);
      report();
      await painted(); // 真页滚动重绘完成再撤克隆层，同帧切换
      if (anim.phase === 'idle') return;
      cleanupAnim();
      schedulePrebuild();
    } else if (targetInfo2) {
      // 跨章：新章在目标页克隆层下渲染完、真页画出两帧再撤覆盖层，进度按 within 定位不跳页
      await render(targetInfo2.section, { within: dir > 0 ? 0 : 1 }, { keepOverlay: true });
      await painted();
      if (anim.phase === 'idle') return;
      cleanupAnim();
      clearSnapshots();
      schedulePrebuild();
    } else {
      cleanupAnim();
    }
  }
  async function turnAnimated(dir) {
    if (destroyed || cur.mode !== 'paginated' || anim.phase !== 'idle') return false;
    const target = targetInfo(dir);
    if (!target) return false;
    if (pageAnimMode() === 'none' || isFixed(sectionIndex) || isFixed(target.section)) {
      if (dir > 0) await next(); else await prev();
      return true;
    }
    anim = { phase: 'drag', dir, dx: 0, dragY: body.clientHeight / 2, snap: null, layers: null, raf: 0, tweenDone: null };
    const snap = await ensureSnapshot(dir);
    if (anim.phase === 'idle') return false;
    if (!snap) {
      anim.phase = 'idle';
      if (dir > 0) await next(); else await prev();
      return true;
    }
    buildOverlay(dir, snap);
    applyAnim();
    await settle(true);
    return true;
  }
  const clampDx = (dx, dir) => {
    const travel = pageAnimMode() === 'simulation' ? body.clientWidth + bandMax() : body.clientWidth;
    return dir > 0 ? Math.max(-travel, Math.min(0, dx)) : Math.min(travel, Math.max(0, dx));
  };
  function onPointerDown(doc, e) {
    if ((cur.mode !== 'paginated' && !onPullDown) || anim.phase !== 'idle' || (e.button ?? 0) > 0) return;
    // 图片/链接上也能拖翻页；没拖动的点按仍走 click（放大/脚注），拖完靠 suppressClickUntil 区分
    drag = {
      id: e.pointerId, startX: e.clientX, startY: e.clientY,
      samples: [{ x: e.clientX, t: performance.now() }],
      active: false, dir: 0, boundary: false, longPressed: false,
    };
    try { e.target.setPointerCapture?.(e.pointerId); } catch {}
    // 长按选词：分页 touch-action:none 下原生选字不可靠，自己选（标点为界、上限30字）
    const thisDrag = drag;
    drag.longTimer = setTimeout(() => {
      if (!drag || drag !== thisDrag || drag.active) return;
      if (selectWordAt(doc, e.clientX, e.clientY)) {
        drag.longPressed = true;
        suppressClickUntil = Date.now() + 500;
        try { navigator.vibrate?.(12); } catch {}
      }
    }, 520);
  }
  function selectWordAt(doc, x, y) {
    try {
      let range = null;
      if (doc.caretRangeFromPoint) range = doc.caretRangeFromPoint(x, y);
      else if (doc.caretPositionFromPoint) {
        const pos = doc.caretPositionFromPoint(x, y);
        if (pos) { range = doc.createRange(); range.setStart(pos.offsetNode, pos.offset); range.collapse(true); }
      }
      const node = range?.startContainer;
      if (!node || node.nodeType !== 3) return false;
      const text = node.textContent;
      let a = range.startOffset, b = range.startOffset;
      const stop = ch => /[\s，。！？；：、,.!?;:""''「」『』（）()【】《》…—·]/.test(ch);
      while (a > 0 && !stop(text[a - 1]) && range.startOffset - a < 15) a--;
      while (b < text.length && !stop(text[b]) && b - range.startOffset < 15) b++;
      if (b <= a) return false;
      const sel = doc.getSelection();
      sel.removeAllRanges();
      const r = doc.createRange();
      r.setStart(node, a); r.setEnd(node, b);
      sel.addRange(r);
      return true;
    } catch { return false; }
  }
  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    if (Math.abs(e.clientX - drag.startX) > 8 || Math.abs(e.clientY - drag.startY) > 8) {
      clearTimeout(drag.longTimer);
    }
    const now = performance.now();
    drag.samples.push({ x: e.clientX, t: now });
    drag.samples = drag.samples.filter(s => now - s.t < 90);
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    // 下拉添加书签（见山式）：纵向下拉与横向翻页分流，一次拖动只触发一次
    if (!drag.active && !drag.pulled && dy > 80 && Math.abs(dx) < 48) {
      drag.pulled = true;
      suppressClickUntil = Date.now() + 500;
      clearTimeout(drag.longTimer);
      try { navigator.vibrate?.(12); } catch {}
      onPullDown?.();
      return;
    }
    if (cur.mode !== 'paginated') return;
    if (!drag.active) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
      let dir = dx < 0 ? 1 : -1;
      if (book.dir === 'rtl') dir = -dir;
      drag.active = true;
      drag.dir = dir;
      iframe?.contentDocument?.getSelection?.()?.removeAllRanges?.();
      const target = targetInfo(dir);
      if (!target) { drag.boundary = true; return; }
      anim = { phase: 'drag', dir, dx: clampDx(dx, dir), dragY: e.clientY, snap: null, layers: null, raf: 0, tweenDone: null };
      if (pageAnimMode() === 'none' || isFixed(sectionIndex) || isFixed(target.section)) return;
      ensureSnapshot(dir).then(snap => {
        if (!snap || anim.phase !== 'drag' || anim.dir !== dir || anim.layers) return;
        buildOverlay(dir, snap);
        applyAnim();
      });
      return;
    }
    if (drag.boundary || anim.phase !== 'drag') return;
    anim.dx = clampDx(dx, anim.dir);
    anim.dragY = e.clientY;
    scheduleApply(); // 拖动事件可达 120Hz，合并到帧率再改样式（照漫读 scheduleCurlDraw）
  }
  function onPointerUp(e, cancelled = false) {
    if (!drag || e.pointerId !== drag.id) return;
    clearTimeout(drag.longTimer);
    const wasActive = drag.active;
    const boundary = drag.boundary;
    const samples = drag.samples;
    drag = null;
    if (!wasActive) return;
    suppressClickUntil = Date.now() + 350;
    if (boundary) { anim.phase = 'idle'; return; }
    const dir = anim.dir;
    const target = targetInfo(dir);
    if (pageAnimMode() === 'none' || isFixed(sectionIndex) || (target && isFixed(target.section))) {
      const dx = anim.dx;
      anim.phase = 'idle';
      if (!cancelled && Math.abs(dx) > 48) { if (dir > 0) next(); else prev(); }
      return;
    }
    if (!anim.layers) {
      // 快照还没建好就松手：过阈值直接换页，不过就当没拖，不卡死
      const dx = anim.dx;
      anim.phase = 'idle';
      if (!cancelled && Math.abs(dx) > body.clientWidth * 0.22) { if (dir > 0) next(); else prev(); }
      return;
    }
    let velocity = 0;
    // 停住再松手速度归零：样本按松手时刻过期，不能拿拖动中段的速度误判甩页
    const now = performance.now();
    const recent = [...samples, { x: e.clientX, t: now }].filter(s => now - s.t < 90); // 速度窗90ms，照 foliate-js
    if (recent.length > 1) {
      const first = recent[0], last = recent[recent.length - 1];
      if (last.t > first.t) velocity = (last.x - first.x) / (last.t - first.t);
    }
    const commit = !cancelled && (Math.abs(anim.dx) > body.clientWidth * 0.22
      || (dir > 0 ? velocity < -0.3 : velocity > 0.3));
    settle(commit);
  }

  /* ---------- 导航 ---------- */
  async function next() {
    if (cur.mode === 'paginated' && !isFixed(sectionIndex) && page < pageCount - 1) {
      scrollToPage(page + 1); report(); return;
    }
    if (sectionIndex < book.sections.length - 1) await render(sectionIndex + 1, { within: 0 });
  }
  async function prev() {
    if (cur.mode === 'paginated' && !isFixed(sectionIndex) && page > 0) {
      scrollToPage(page - 1); report(); return;
    }
    if (sectionIndex > 0) {
      const target = sectionIndex - 1;
      await render(target, { within: 1 });
      if (cur.mode === 'paginated' && !isFixed(target)) { scrollToPage(pageCount - 1); report(); }
    }
  }

  // 初始定位
  const savedCfi = saved?.cfi ? parseCfi(saved.cfi) : null;
  const startSection = savedCfi?.section ?? saved?.chapter ?? 0;
  await render(startSection, { cfi: saved?.cfi, within: saved?.within ?? saved?.fractionWithin ?? 0 });

  return {
    book,
    toc: book.toc,
    get sectionIndex() { return sectionIndex; },
    get page() { return page; },
    get pageCount() { return pageCount; },
    next, prev, turnAnimated,
    /* 阅读功能批 */
    setAnnotations(list) { annotations = Array.isArray(list) ? list : []; refreshAnnotationMarks(); },
    get annotations() { return annotations; },
    searchBook, gotoHit,
    cancelSearch() { searchToken++; },
    chapterSentences, highlightSentence, clearSentenceHighlight, pageExcerpt,
    clearSelection() { iframe?.contentDocument?.getSelection?.()?.removeAllRanges?.(); },
    gotoAnchor(ann) {
      return (async () => {
        if (ann.section !== sectionIndex) await render(ann.section, { within: 0 });
        const doc = iframe?.contentDocument;
        const range = doc ? resolveAnchor(doc, ann) : null;
        if (range) {
          const el = range.startContainer.parentElement;
          if (el) gotoElement(el);
          report();
          return true;
        }
        return false;
      })();
    },
    setPageAnim(mode) {
      cur.pageAnim = mode;
      cancelAnim();
      clearSnapshots();
      schedulePrebuild();
    },
    get animationState() {
      return {
        phase: anim.phase, dir: anim.dir, dx: Math.round(anim.dx), mode: pageAnimMode(),
        overlay: !!anim.layers,
        readyNext: snapCache.get(1)?.key === snapKey(1),
        readyPrev: snapCache.get(-1)?.key === snapKey(-1),
      };
    },
    async gotoToc(i) {
      const t = book.toc[i];
      if (t) await render(t.index, { fragment: t.fragment });
    },
    async gotoSection(i, within = 0) { await render(i, { within }); },
    async gotoFraction(frac) {
      const target = Math.max(0, Math.min(1, frac)) * book.totalSize;
      let acc = 0, idx = 0;
      for (let i = 0; i < book.sections.length; i++) {
        if (acc + book.sections[i].size >= target) { idx = i; break; }
        acc += book.sections[i].size; idx = i;
      }
      const size = book.sections[idx]?.size || 1;
      await render(idx, { within: Math.max(0, Math.min(1, (target - acc) / size)) });
    },
    async applySettings(nextSettings) {
      cancelAnim();
      clearSnapshots();
      const cfi = currentCfi();
      const frac = within;
      cur = { ...nextSettings };
      relocating = true;
      await render(sectionIndex, { cfi, within: frac });
      relocating = false;
      report();
    },
    destroy() {
      destroyed = true;
      cancelAnim();
      clearSnapshots(true);
      snapHolders?.under.remove();
      snapHolders?.top.remove();
      closePopup(); closeZoom();
      body.onscroll = null;
      book.destroy();
    },
  };
}
