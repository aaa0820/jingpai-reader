// 原生桥接（安卓 App 内才有；网页原型下全部为无操作/不可用，回归路径不变）。
// 插件 JingpaiNative（android 工程内 Java 实现）：
//  - pickBooks：系统文件/文件夹选择器（SAF），选中文件由原生复制进 App 私有目录 books/
//  - deleteFile / cleanupOrphans：删书、清未入库的暂存文件
//  - ttsSpeak/ttsStop：系统默认 TTS 引擎（不挑发音人），完成/出错事件回传
//  - setKeepAwake / setImmersive：常亮、沉浸全屏
//  - volumeKey 事件：音量键原生拦截后通知前端翻页
const cap = () => window.Capacitor;
// 桥接完整才算原生：v1.0.1 手动构建漏拷 native-bridge.js 时 Plugins stub 在、
// nativePromise/addListener 不在，同步抛错把启动打死白屏。缺任何一环都当网页版跑。
const plugin = () => {
  const c = cap();
  if (!c || typeof c.nativePromise !== 'function' || typeof c.addListener !== 'function') return null;
  return c.Plugins?.JingpaiNative || null;
};
export const isNative = () => !!plugin();
const safe = fn => { try { const r = fn(); if (r?.catch) r.catch(() => {}); } catch {} };

export async function pickBooks(folder) {
  const p = plugin();
  if (!p) throw new Error('不在 App 内');
  const r = await p.pickBooks({ folder: !!folder });
  return r.files || []; // [{name, size, path}] path 为 App 私有目录内绝对路径
}
export async function nativeFileBlob(path) {
  const url = cap().convertFileSrc(path);
  const r = await fetch(url);
  if (!r.ok) throw new Error('文件读不出来');
  return await r.blob();
}
export async function deleteNativeFile(path) {
  try { await plugin()?.deleteFile({ path }); } catch {}
}
export async function cleanupOrphans(keepPaths) {
  try { await plugin()?.cleanupOrphans({ keep: keepPaths }); } catch {}
}
export async function nativeKeepAwake(on) {
  const p = plugin();
  if (!p) return false;
  await p.setKeepAwake({ on: !!on });
  return true;
}
export function nativeImmersive(on = true) {
  const p = plugin();
  if (!p) return Promise.resolve(false);
  return p.setImmersive({ on: !!on }).then(() => true).catch(() => false);
}
export function onVolumeKey(cb) {
  safe(() => plugin()?.addListener('volumeKey', e => cb(e.direction)));
}
export function nativeSetVolumeKeys(on) {
  safe(() => plugin()?.setVolumeKeys({ on: !!on }));
}
export function onImportProgress(cb) {
  safe(() => plugin()?.addListener('importProgress', e => cb(e.done, e.total)));
}

/* ---------- 原生 TTS：逐句说，完成事件按 id 对应 ---------- */
let ttsSeq = 0;
let ttsPending = null; // {id, onend, onerror}
let ttsListenerReady = false;
function ensureTtsListeners() {
  const p = plugin();
  if (!p || ttsListenerReady) return;
  ttsListenerReady = true;
  safe(() => p.addListener('ttsDone', e => {
    if (ttsPending && e.id === ttsPending.id) { const cb = ttsPending.onend; ttsPending = null; cb?.(); }
  }));
  safe(() => p.addListener('ttsError', e => {
    if (ttsPending && e.id === ttsPending.id) { const cb = ttsPending.onerror; ttsPending = null; cb?.(e.message || '朗读出错'); }
  }));
}
export function nativeTtsSpeak(text, rate, onend, onerror) {
  const p = plugin();
  if (!p) { onerror?.('不在 App 内'); return; }
  ensureTtsListeners();
  const id = ++ttsSeq;
  ttsPending = { id, onend, onerror };
  let speakPromise;
  try { speakPromise = p.ttsSpeak({ id, text, rate: rate || 1 }); }
  catch (e) { ttsPending = null; onerror?.(e.message || '朗读出错'); return; }
  speakPromise?.catch(e => {
    if (ttsPending?.id === id) { ttsPending = null; onerror?.(e.message || '朗读出错'); }
  });
}
export function nativeTtsStop() {
  ttsPending = null;
  safe(() => plugin()?.ttsStop());
}

export function onBackButton(cb) {
  safe(() => plugin()?.addListener('backButton', () => cb()));
}
export function nativeExitApp() {
  safe(() => plugin()?.exitApp());
}
