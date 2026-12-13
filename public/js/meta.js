// Parça bilgisi: MP3 ID3v2 etiketleri (başlık, sanatçı, albüm, kapak),
// yoksa dosya adından "Sanatçı - Başlık" tahmini.

function syncsafe(b, i) {
  return (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
}

function readText(bytes) {
  if (!bytes.length) return '';
  const enc = bytes[0];
  const body = bytes.subarray(1);
  let s;
  try {
    if (enc === 0) s = new TextDecoder('latin1').decode(body);
    else if (enc === 1) s = new TextDecoder('utf-16').decode(body);
    else if (enc === 2) s = new TextDecoder('utf-16be').decode(body);
    else s = new TextDecoder('utf-8').decode(body);
  } catch { return ''; }
  return s.replace(/\u0000+$/g, '').split('\u0000')[0].trim();
}

function parseApic(bytes, v2) {
  const enc = bytes[0];
  let i = 1;
  let mime = 'image/jpeg';
  if (v2) { i += 3; } else {
    const start = i;
    while (i < bytes.length && bytes[i] !== 0) i++;
    mime = new TextDecoder('latin1').decode(bytes.subarray(start, i)) || mime;
    i++;
  }
  i++; // resim türü
  // açıklama (kodlamaya göre 1 veya 2 bayt sonlandırıcı)
  if (enc === 1 || enc === 2) {
    while (i + 1 < bytes.length && !(bytes[i] === 0 && bytes[i + 1] === 0)) i += 2;
    i += 2;
  } else {
    while (i < bytes.length && bytes[i] !== 0) i++;
    i++;
  }
  if (!mime.includes('/')) mime = 'image/' + mime.toLowerCase().replace('jpg', 'jpeg');
  return new Blob([bytes.subarray(i)], { type: mime });
}

export function readId3(buf) {
  const b = new Uint8Array(buf);
  const out = {};
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return out;
  const ver = b[3];
  const flags = b[5];
  const size = syncsafe(b, 6);
  let i = 10;
  const end = Math.min(b.length, 10 + size);
  if (flags & 0x40 && ver >= 3) i += ver === 4 ? syncsafe(b, i) : (b[i] << 24 | b[i + 1] << 16 | b[i + 2] << 8 | b[i + 3]) + 4;
  const v2 = ver === 2;
  const idLen = v2 ? 3 : 4;
  const hdrLen = v2 ? 6 : 10;
  while (i + hdrLen < end) {
    const id = String.fromCharCode(...b.subarray(i, i + idLen));
    if (!/^[A-Z0-9]+$/.test(id)) break;
    let fsize;
    if (v2) fsize = (b[i + 3] << 16) | (b[i + 4] << 8) | b[i + 5];
    else if (ver === 4) fsize = syncsafe(b, i + 4);
    else fsize = (b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7];
    const data = b.subarray(i + hdrLen, i + hdrLen + fsize);
    if (fsize <= 0 || i + hdrLen + fsize > end) break;
    if (id === 'TIT2' || id === 'TT2') out.title = readText(data);
    else if (id === 'TPE1' || id === 'TP1') out.artist = readText(data);
    else if (id === 'TALB' || id === 'TAL') out.album = readText(data);
    else if ((id === 'APIC' || id === 'PIC') && !out.cover) {
      try { out.cover = parseApic(data, v2); } catch { /* bozuk kapak */ }
    }
    i += hdrLen + fsize;
  }
  return out;
}

export function guessFromName(name) {
  const base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/^\d{1,3}[\s.\-_]+/, '').trim();
  const parts = base.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
  return { title: base };
}

// Kapak resmini küçük bir JPEG veri URL'sine çevir (ağda ucuz taşınsın)
export async function thumbnail(blob, size = 220) {
  try {
    const img = await createImageBitmap(blob);
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');
    const s = Math.min(img.width, img.height);
    g.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
    return c.toDataURL('image/jpeg', 0.82);
  } catch {
    return null;
  }
}

// Kapaktan baskın renk (arayüz vurgusu için)
export function dominantColor(img) {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 24;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, 24, 24);
    const d = g.getImageData(0, 0, 24, 24).data;
    let r = 0, gg = 0, bb = 0, w = 0;
    for (let i = 0; i < d.length; i += 4) {
      const max = Math.max(d[i], d[i + 1], d[i + 2]);
      const min = Math.min(d[i], d[i + 1], d[i + 2]);
      const sat = max ? (max - min) / max : 0;
      const weight = 0.2 + sat * 2 * (max > 40 ? 1 : 0.1);
      r += d[i] * weight; gg += d[i + 1] * weight; bb += d[i + 2] * weight; w += weight;
    }
    r /= w; gg /= w; bb /= w;
    // Koyu arka planda okunabilir kalsın diye aydınlat
    const lum = 0.299 * r + 0.587 * gg + 0.114 * bb;
    const k = lum < 120 ? 120 / Math.max(lum, 1) : 1;
    const f = (v) => Math.round(Math.min(255, v * k));
    return `rgb(${f(r)}, ${f(gg)}, ${f(bb)})`;
  } catch {
    return null;
  }
}
