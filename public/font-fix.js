// 自备字体导入修正：部分字体（如天真体超大字库）vhea 表版本号写成 0x00010001，
// 安卓阅读器容忍、浏览器/WebView 的 OTS 直接拒载（Failed to decode downloaded font）。
// 导入时修正为 1.0 并同步表校验和与 head.checkSumAdjustment，修正后才存本机。
// 逻辑移植自云端书库 src/worker.js 的 fixFontVhea（原型 server.mjs 直供时用的同一套）。
export function fixFontVhea(buf) {
  const dv = new DataView(buf);
  if (buf.byteLength < 12) return buf;
  const sfnt = dv.getUint32(0);
  if (sfnt !== 0x00010000 && sfnt !== 0x4f54544f && sfnt !== 0x74727565) return buf; // 非 sfnt（woff/woff2/ttc）不处理
  const numTables = dv.getUint16(4);
  let vhea = null, headOff = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > buf.byteLength) return buf;
    const tag = String.fromCharCode(...new Uint8Array(buf, rec, 4));
    if (tag === 'vhea') vhea = { rec, off: dv.getUint32(rec + 8), len: dv.getUint32(rec + 12) };
    if (tag === 'head') headOff = dv.getUint32(rec + 8);
  }
  if (!vhea || vhea.len < 4 || vhea.off + 4 > buf.byteLength) return buf;
  const ver = dv.getUint32(vhea.off);
  if (ver === 0x00010000 || ver === 0x00011000) return buf;
  const out = buf.slice(0);
  const odv = new DataView(out);
  odv.setUint32(vhea.off, 0x00010000);
  const delta = (0x00010000 - ver) >>> 0; // 表校验和按 32 位字累加，差值同步
  odv.setUint32(vhea.rec + 4, (odv.getUint32(vhea.rec + 4) + delta) >>> 0);
  if (headOff >= 0 && headOff + 12 <= out.byteLength) {
    // head.checkSumAdjustment 使全字体校验和 = 0xB1B0AFBA。表内容变 delta、目录里
    // 该表校验和字段也变 delta，两处都在总和内，故反向补偿 2*delta 才保持魔数
    //（云端 worker/server 原逻辑只补偿 1*delta，总和差 delta，OTS 容忍但不合规范）。
    odv.setUint32(headOff + 8, (odv.getUint32(headOff + 8) - 2 * delta) >>> 0);
  }
  return out;
}

// Blob 版：无需修正时原样返回（同一对象），修正后返回新 Blob（类型保留）。
export async function fixFontBlob(blob) {
  const buf = await blob.arrayBuffer();
  const fixed = fixFontVhea(buf);
  return fixed === buf ? blob : new Blob([fixed], { type: blob.type || 'font/ttf' });
}
