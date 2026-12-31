// 原生桥接（安卓 App 内才有；网页原型下全部为无操作/不可用，回归路径不变）。
// 插件 JingpaiNative（android 工程内 Java 实现）：
//  - pickBooks：系统文件/文件夹选择器（SAF），只引用原文件不复制本体，
//    返回 [{name,size,lastModified,uri,relativePath}]，持久授权重启后仍可读
//  - readRange：按 Uri 区间读原文件（解析元数据/抽样指纹，不读整本）
//  - refBlob：整本阅读经 /__jingpai_ref__/ 拦截流式读原文件，不落盘
//  - checkRefs：批量查原文件还在不在（移动/删除/授权失效）
//  - deleteFile / cleanupOrphans：只删旧版复制进 App 的副本，绝不删原文件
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
  return { files: r.files || [], grantFailed: r.grantFailed || 0 };
}
const b64ToBuf = b64 => {
  const bin = atob(b64 || '');
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8.buffer;
};
export async function nativeReadRange(uri, offset, length) {
  const p = plugin();
  if (!p?.readRange) throw new Error('不在 App 内');
  const r = await p.readRange({ uri, offset, length });
  return b64ToBuf(r.base64);
}
// 整本读原文件。原文件没了抛带 code='REF_MISSING' 的错，前端给重新关联入口。
export async function nativeRefBlob(uri, name) {
  const p = plugin();
  if (!p?.refUrl) throw new Error('不在 App 内');
  const { url } = await p.refUrl({ uri, name: name || '' });
  const r = await fetch(url);
  if (!r.ok) {
    const e = new Error('原文件找不到了');
    e.code = 'REF_MISSING';
    throw e;
  }
  // 流式分块读再拼 Blob：36MB 大书直接 r.blob() 在 WebView 里会 ERR_FAILED
  if (r.body?.getReader) {
    const reader = r.body.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    return new Blob(chunks, { type: r.headers.get('content-type') || '' });
  }
  return await r.blob();
}
export async function nativeCheckRefs(uris) {
  const p = plugin();
  if (!p?.checkRefs || !uris.length) return [];
  const r = await p.checkRefs({ uris });
  return r.missing || [];
}
// 旧版副本文件（App 私有目录）读取，迁移转引用后删掉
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

// 备份导出：安卓 WebView 里 a.download 不落地，走系统保存对话框（SAF）让用户选位置。
// 返回 null=不在 App 内（网页版走下载）；{saved:false}=用户取消；{saved:true,name}=已保存。
export async function nativeSaveTextFile(name, content) {
  const p = plugin();
  if (!p || typeof p.saveTextFile !== 'function') return null;
  return await p.saveTextFile({ name, content });
}

export function onBackButton(cb) {
  safe(() => plugin()?.addListener('backButton', () => cb()));
}
export function nativeExitApp() {
  safe(() => plugin()?.exitApp());
}
