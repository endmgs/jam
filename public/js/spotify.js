// Spotify girişi (Authorization Code + PKCE, istemci sırrı gerekmez) ve Web API.
//
// Spotify yönlendirme adresi olarak yalnızca HTTPS veya http://127.0.0.1:PORT
// kabul eder ("localhost" kabul edilmez). Yerel ağdaki http://192.168.x.x
// adresinden girenler için "adresi yapıştır" yöntemi kullanılır.

const SCOPES = [
  'streaming', 'user-read-email', 'user-read-private',
  'user-read-playback-state', 'user-modify-playback-state',
].join(' ');
const CALLBACK_PATH = '/spotify/callback';
const TOKEN_KEY = 'jam.sp.token';
const PENDING_KEY = 'jam.sp.pending';
const enc = new TextEncoder();

// ------------------------------------------------------------ yönlendirme
function isLoopback() {
  const h = location.hostname;
  return h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

// Bu sayfadan giriş yapıldığında Spotify'ın döneceği adres
export function redirectUri() {
  if (isLoopback() || location.protocol === 'https:') return location.origin + CALLBACK_PATH;
  // http yerel ağ: Spotify kabul etmez; kayıtlı loopback adresine döner, kullanıcı yapıştırır
  return `http://127.0.0.1:${location.port || 80}${CALLBACK_PATH}`;
}

// Spotify panelinde kayıtlı olması gereken adres (PKCE'de loopback portu serbest)
export function registeredUri() {
  if (location.protocol === 'https:') return location.origin + CALLBACK_PATH;
  return `http://127.0.0.1:3000${CALLBACK_PATH}`;
}

export function needsPaste() {
  return !(isLoopback() || location.protocol === 'https:');
}

export function pendingLogin() {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY)); } catch { return null; }
}

// ------------------------------------------------------------ PKCE
function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256(text) {
  const data = enc.encode(text);
  // crypto.subtle yalnızca güvenli bağlamda var; http yerel ağ için yedek
  if (window.crypto?.subtle && window.isSecureContext) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  }
  return sha256js(data);
}

export async function beginLogin(clientId, returnTo) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const challenge = b64url(await sha256(verifier));
  const redirect = redirectUri();
  localStorage.setItem(PENDING_KEY, JSON.stringify({ verifier, state, clientId, redirect, returnTo, at: Date.now() }));
  const url = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirect,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    scope: SCOPES,
    state,
  });
  if (needsPaste()) window.open(url, '_blank', 'noopener');
  else location.href = url;
}

// Dönüş adresini (callback sayfası veya yapıştırılan bağlantı) işle
export async function completeLogin(urlString) {
  let url;
  try { url = new URL(urlString.trim()); } catch { throw new Error('Geçerli bir bağlantı değil'); }
  const p = url.searchParams;
  if (p.get('error')) throw new Error(p.get('error') === 'access_denied' ? 'Spotify girişi iptal edildi' : `Spotify hatası: ${p.get('error')}`);
  const code = p.get('code');
  const pending = pendingLogin();
  if (!code) throw new Error('Bağlantıda giriş kodu yok');
  if (!pending || pending.state !== p.get('state')) throw new Error('Bu giriş bu tarayıcıda başlatılmamış; tekrar "Spotify\'a bağlan"a bas');
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: pending.redirect,
      client_id: pending.clientId,
      code_verifier: pending.verifier,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Spotify girişi başarısız: ${data.error_description || data.error || res.status}`);
  saveToken(pending.clientId, data);
  localStorage.removeItem(PENDING_KEY);
  return pending.returnTo || '/';
}

function saveToken(clientId, data, old = {}) {
  const tok = {
    clientId,
    access: data.access_token,
    refresh: data.refresh_token || old.refresh, // Spotify yenilemeyi döndürmeyebilir
    expires: Date.now() + (data.expires_in || 3600) * 1000,
  };
  localStorage.setItem(TOKEN_KEY, JSON.stringify(tok));
  return tok;
}

function loadToken() {
  try { return JSON.parse(localStorage.getItem(TOKEN_KEY)); } catch { return null; }
}

// ------------------------------------------------------------ Web API
export class SpotifyError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

export class SpotifyApi {
  constructor() {
    this.clientId = '';
    this.tok = loadToken();
    this.refreshing = null;
    this.profile = null;
    this.onChange = null;
  }

  setClientId(id) {
    if (id === this.clientId) return;
    this.clientId = id || '';
    this.tok = loadToken();
    this.profile = null;
    this.onChange?.();
  }

  reload() {
    this.tok = loadToken();
    this.profile = null;
    this.onChange?.();
  }

  get connected() {
    return !!(this.clientId && this.tok && this.tok.clientId === this.clientId && this.tok.refresh);
  }

  logout() {
    localStorage.removeItem(TOKEN_KEY);
    this.tok = null;
    this.profile = null;
    this.onChange?.();
  }

  async token() {
    if (!this.connected) throw new SpotifyError(401, 'Spotify bağlı değil');
    if (Date.now() < this.tok.expires - 60_000) return this.tok.access;
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const res = await fetch('https://accounts.spotify.com/api/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.tok.refresh, client_id: this.clientId }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (data.error === 'invalid_grant') this.logout();
          throw new SpotifyError(401, 'Spotify oturumu yenilenemedi, tekrar bağlan');
        }
        this.tok = saveToken(this.clientId, data, this.tok);
      })().finally(() => { this.refreshing = null; });
    }
    await this.refreshing;
    return this.tok.access;
  }

  async call(method, path, { query, body, retry = true } = {}) {
    const url = 'https://api.spotify.com/v1' + path + (query ? '?' + new URLSearchParams(query) : '');
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204 || res.status === 202) return null;
    if (res.status === 401 && retry) {
      this.tok.expires = 0;
      return this.call(method, path, { query, body, retry: false });
    }
    if (res.status === 429 && retry) {
      const wait = Math.min(10, Number(res.headers.get('Retry-After') || 1));
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.call(method, path, { query, body, retry: false });
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* boş veya düz metin */ }
    if (!res.ok) {
      const err = data?.error || {};
      throw new SpotifyError(res.status, explain(res.status, err.reason, err.message || text), err.reason);
    }
    return data;
  }

  async me() {
    if (!this.profile) this.profile = await this.call('GET', '/me');
    return this.profile;
  }

  async search(q) {
    const data = await this.call('GET', '/search', { query: { q, type: 'track', limit: 10 } });
    return data?.tracks?.items || [];
  }

  track(id) {
    return this.call('GET', `/tracks/${encodeURIComponent(id)}`);
  }

  devices() {
    return this.call('GET', '/me/player/devices').then((d) => d?.devices || []);
  }

  playbackState() {
    return this.call('GET', '/me/player');
  }

  play(deviceId, uri, positionMs) {
    return this.call('PUT', '/me/player/play', {
      query: deviceId ? { device_id: deviceId } : undefined,
      body: { uris: [uri], position_ms: Math.max(0, Math.round(positionMs)) },
    });
  }

  pause(deviceId) {
    return this.call('PUT', '/me/player/pause', { query: deviceId ? { device_id: deviceId } : undefined });
  }

  seek(deviceId, positionMs) {
    const query = { position_ms: Math.max(0, Math.round(positionMs)) };
    if (deviceId) query.device_id = deviceId;
    return this.call('PUT', '/me/player/seek', { query });
  }

  transfer(deviceId, play = false) {
    return this.call('PUT', '/me/player', { body: { device_ids: [deviceId], play } });
  }
}

function explain(status, reason, msg) {
  if (reason === 'PREMIUM_REQUIRED') return 'Bu özellik için Spotify Premium gerekiyor';
  if (reason === 'NO_ACTIVE_DEVICE') return 'Aktif Spotify cihazı yok — Spotify uygulamanı aç';
  if (status === 403 && /registered|developer dashboard|not been granted/i.test(msg || '')) {
    return 'Bu Spotify hesabı, oda sahibinin geliştirici uygulamasına eklenmemiş (Kullanıcı Yönetimi)';
  }
  if (status === 404) return 'Spotify cihazı bulunamadı — uygulamanın açık olduğundan emin ol';
  return `Spotify hatası (${status}): ${msg || reason || 'bilinmiyor'}`;
}

// Spotify bağlantısından / URI'sinden parça kimliği
export function parseTrackId(text) {
  const m = String(text).match(/(?:open\.spotify\.com\/(?:intl-[a-z]+\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/);
  return m ? m[1] : null;
}

// ------------------------------------------------------------ SHA-256 (yedek)
function sha256js(bytes) {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const len = bytes.length;
  const total = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor((len * 8) / 2 ** 32));
  dv.setUint32(total - 4, (len * 8) >>> 0);
  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i]);
  return out;
}

export const _test = { sha256js };
