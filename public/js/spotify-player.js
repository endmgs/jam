// Spotify senkron çalar.
//
// Spotify'da ses dosyasına erişilemez (DRM); sadece "şu parçayı şu konumdan çal"
// komutu verilebilir. Bu yüzden yerel moddaki örnek hassasiyeti mümkün değil.
// Yine de:
//   * Komutlar ortak saate göre, gecikme önceden hesaplanarak zamanlanır.
//   * Tarayıcı modunda parça sessizce önceden yüklenip doğru konumda bekletilir;
//     başlangıçta sadece "devam et" gönderilir (en düşük gecikme).
//   * Konum sürekli ölçülür; sapma eşiği aşılırsa ileri/geri sarılır.
//   * Her cihazın komut gecikmesi ölçülüp öğrenilir, sonraki komutlar ona göre verilir.

const MODES = {
  browser: { tick: 500, thresh: 0.035, cooldown: 2500, window: 3 },
  device: { tick: 2000, thresh: 0.12, cooldown: 6000, window: 1 },
};
const MAX_CORRECTIONS = 4;          // 30 sn içinde en fazla
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

let sdkPromise = null;
function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = new Promise((resolve, reject) => {
      if (window.Spotify) return resolve(window.Spotify);
      window.onSpotifyWebPlaybackSDKReady = () => resolve(window.Spotify);
      const s = document.createElement('script');
      s.src = 'https://sdk.scdn.co/spotify-player.js';
      s.onerror = () => { sdkPromise = null; reject(new Error('Spotify oynatıcısı yüklenemedi')); };
      document.head.append(s);
    });
  }
  return sdkPromise;
}

export function browserPlaybackSupported() {
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  // Web Playback SDK şifreli medya (EME) kullanır: güvenli bağlam şart, mobilde desteklenmez
  return !mobile && window.isSecureContext && !!navigator.requestMediaKeySystemAccess;
}

export class SpotifyEngine {
  constructor(net, api, { latency, volume }) {
    this.net = net;
    this.api = api;
    this.getLatency = latency;       // kullanıcı gecikme telafisi (ms)
    this.getVolume = volume;
    this.mode = localStorage.getItem('jam.sp.mode') || (browserPlaybackSupported() ? 'browser' : 'device');
    if (this.mode === 'browser' && !browserPlaybackSupported()) this.mode = 'device';
    this.deviceId = localStorage.getItem('jam.sp.device') || null; // cihaz modu için
    this.sdk = null;
    this.sdkDevice = null;
    this.sdkStatus = 'off';          // off | loading | ready | error
    this.pb = null;
    this.track = null;
    this.gen = 0;
    this.state = 'off';
    this.error = null;
    this.drift = null;
    this.drifts = [];
    this.loadedUri = null;           // tarayıcı oynatıcısına yüklenmiş parça
    this.prepared = null;            // {uri, pos, seq}
    this.active = false;
    this.busy = false;
    this.pendingLearn = null;        // 'start' | 'resume' | 'seek'
    this.lastCorrection = 0;
    this.corrections = [];
    this.lat = JSON.parse(localStorage.getItem('jam.sp.lat') || '{}');
    this.lat.resume ??= 80;          // tarayıcı: devam komutu → ses (ms)
    this.lat.startBrowser ??= 450;   // tarayıcı: Web API "çal" → ses
    this.lat.startDevice ??= 700;    // uygulama: Web API "çal" → ses
    this.lat.seekBrowser ??= 60;
    this.lat.seekDevice ??= 500;
    this.onReady = null;             // (trackId) => void  — "beklemede" kapısı için
    this.onStateChange = null;
    this.timer = null;
    this._restartTimer();
  }

  get cfg() { return MODES[this.mode]; }

  get usable() {
    if (!this.api.connected) return false;
    return this.mode === 'browser' ? this.sdkStatus === 'ready' : !!this.deviceId;
  }

  get targetDevice() {
    return this.mode === 'browser' ? this.sdkDevice : this.deviceId;
  }

  _restartTimer() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this._tick(), this.cfg.tick);
  }

  _set(state, error = null) {
    this.error = error;
    if (this.state !== state || error) {
      this.state = state;
      this.onStateChange?.(state);
    }
  }

  _saveLat() {
    localStorage.setItem('jam.sp.lat', JSON.stringify(this.lat));
  }

  // ---------------------------------------------------------- kurulum
  async setMode(mode) {
    if (mode === 'browser' && !browserPlaybackSupported()) return;
    if (this.active && this.targetDevice) {
      try { await this._pauseRemote(); } catch { /* yoksay */ }
    }
    this.mode = mode;
    localStorage.setItem('jam.sp.mode', mode);
    this.loadedUri = null;
    this.prepared = null;
    this._restartTimer();
    if (mode === 'browser') await this.initBrowser();
    this.apply();
  }

  setDevice(id) {
    this.deviceId = id || null;
    if (id) localStorage.setItem('jam.sp.device', id); else localStorage.removeItem('jam.sp.device');
    this.loadedUri = null;
    this.apply();
  }

  // Kullanıcı dokunuşu sırasında çağrılmalı (tarayıcı ses izni)
  activate() {
    try { this.sdk?.activateElement?.(); } catch { /* eski SDK */ }
  }

  async initBrowser() {
    if (this.mode !== 'browser' || !this.api.connected) return;
    if (this.sdk && this.sdkStatus !== 'error') return;
    this.sdkStatus = 'loading';
    this.onStateChange?.(this.state);
    try {
      const Spotify = await loadSdk();
      const player = new Spotify.Player({
        name: 'Jam (tarayıcı)',
        getOAuthToken: (cb) => this.api.token().then(cb, () => cb('')),
        volume: this.getVolume(),
      });
      this.sdk = player;
      player.addListener('ready', ({ device_id: id }) => {
        this.sdkDevice = id;
        this.sdkStatus = 'ready';
        this.loadedUri = null;
        this.apply();
      });
      player.addListener('not_ready', () => {
        this.sdkStatus = 'loading';
        this._set('error', 'Spotify oynatıcısı bağlantısı koptu, yeniden deneniyor…');
      });
      const fail = (msg) => ({ message }) => {
        this.sdkStatus = 'error';
        this._set('error', msg || message);
      };
      player.addListener('initialization_error', fail('Bu tarayıcı Spotify oynatıcısını desteklemiyor'));
      player.addListener('authentication_error', fail('Spotify oturumu geçersiz, tekrar bağlan'));
      player.addListener('account_error', fail('Tarayıcıda çalmak için Spotify Premium gerekiyor'));
      player.addListener('playback_error', ({ message }) => console.warn('spotify playback', message));
      player.addListener('player_state_changed', (s) => {
        // Başka bir cihaz çalmayı devraldıysa
        if (!s && this.active) this.loadedUri = null;
      });
      const ok = await player.connect();
      if (!ok) throw new Error('Spotify oynatıcısına bağlanılamadı');
    } catch (e) {
      this.sdkStatus = 'error';
      this._set('error', e.message);
    }
  }

  async disconnect() {
    try { if (this.active) await this._pauseRemote(); } catch { /* */ }
    this.sdk?.disconnect();
    this.sdk = null;
    this.sdkDevice = null;
    this.sdkStatus = 'off';
    this.loadedUri = null;
    this.active = false;
    this._set('off');
  }

  setVolume(v) {
    if (this.sdk && this.sdkStatus === 'ready') this.sdk.setVolume(v).catch(() => {});
  }

  // ---------------------------------------------------------- zaman yardımcıları
  _expected(serverMs) {
    const pb = this.pb;
    if (!pb) return 0;
    if (!pb.playing || pb.buffering || pb.anchor == null) return pb.pos;
    return pb.pos + Math.max(0, serverMs - pb.anchor) / 1000;
  }

  position() {
    return this._expected(this.net.serverNow());
  }

  _uriMatches(uri, linked) {
    const want = this.track?.uri;
    return !!want && (uri === want || linked === want);
  }

  // Şu an gerçekten çalan konum (sn) ve bunun ölçüldüğü sunucu zamanı
  async _measure() {
    if (this.mode === 'browser') {
      const t0 = performance.now();
      const s = await this.sdk.getCurrentState();
      const t1 = performance.now();
      if (!s) return null;
      const cur = s.track_window?.current_track;
      let pos = s.position;
      let at = (t0 + t1) / 2;
      // SDK konumu son durum değişikliği anına aittir; zaman damgası varsa ileri taşı
      if (!s.paused && typeof s.timestamp === 'number' && Math.abs(Date.now() - s.timestamp) < 600_000) {
        pos = s.position + (Date.now() - s.timestamp);
        at = t1;
      }
      return {
        pos: pos / 1000, paused: s.paused, at: at + this.net.offset,
        match: this._uriMatches(cur?.uri, cur?.linked_from?.uri),
      };
    }
    const t0 = performance.now();
    const s = await this.api.playbackState();
    const t1 = performance.now();
    if (!s || !s.item) return null;
    return {
      pos: s.progress_ms / 1000, paused: !s.is_playing, at: (t0 + t1) / 2 + this.net.offset,
      match: this._uriMatches(s.item.uri, s.item.linked_from?.uri) && (!this.deviceId || s.device?.id === this.deviceId),
    };
  }

  // ---------------------------------------------------------- uzaktan komutlar
  async _pauseRemote() {
    if (this.mode === 'browser') return this.sdk?.pause();
    return this.api.pause(this.deviceId).catch((e) => { if (e.status !== 403) throw e; });
  }

  async _seekTo(pos) {
    if (this.mode === 'browser') return this.sdk.seek(Math.max(0, pos * 1000));
    return this.api.seek(this.deviceId, pos * 1000);
  }

  async _playFrom(pos) {
    await this.api.play(this.targetDevice, this.track.uri, pos * 1000);
    this.loadedUri = this.track.uri;
  }

  // Tarayıcı modu: parçayı sessizce yükle ve istenen konumda duraklat
  async _prepare(gen, pos) {
    const uri = this.track.uri;
    if (this.mode !== 'browser') return;
    if (this.loadedUri !== uri) {
      await this.sdk.setVolume(0);
      try {
        await this._playFrom(pos);
        const until = performance.now() + 8000;
        while (performance.now() < until) {
          if (gen !== this.gen) return;
          const s = await this.sdk.getCurrentState();
          const cur = s?.track_window?.current_track;
          if (s && !s.paused && this._uriMatches(cur?.uri, cur?.linked_from?.uri)) break;
          await sleep(100);
        }
        await this.sdk.pause();
      } finally {
        await this.sdk.setVolume(this.getVolume());
      }
    } else {
      await this.sdk.pause();
    }
    // Kullanıcının gecikme telafisi de hazırlık konumuna dahil
    await this.sdk.seek(Math.max(0, (pos + this.getLatency() / 1000) * 1000));
    this.prepared = { uri, pos, seq: this.pb.seq };
  }

  // ---------------------------------------------------------- durum uygulama
  setPlayback(pb, track) {
    const changed = !this.pb || !pb || pb.seq !== this.pb.seq || pb.trackId !== this.pb.trackId
      || pb.playing !== this.pb.playing || pb.buffering !== this.pb.buffering || pb.anchor !== this.pb.anchor;
    this.pb = pb;
    this.track = track;
    if (changed) this.apply();
  }

  apply() {
    const gen = ++this.gen;
    this._run(gen).catch((e) => {
      if (gen !== this.gen) return;
      console.warn('spotify', e);
      this._set('error', e.message);
      // Hata alan kişi odadaki diğerlerini bekletmesin
      if (this.pb?.buffering && this.track) this.onReady?.(this.track.id);
    });
  }

  async _run(gen) {
    const pb = this.pb;
    const t = this.track;
    const isSpotify = t && t.kind === 'spotify' && pb && pb.trackId === t.id;

    if (!isSpotify) {
      if (this.active && this.usable) { this.active = false; await this._pauseRemote().catch(() => {}); }
      this.active = false;
      return this._set(this.api.connected ? 'idle' : 'off');
    }
    if (!this.usable) {
      // Bu kişi Spotify ile dinlemiyor: başkalarını bekletme
      if (pb.buffering) this.onReady?.(t.id);
      if (this.api.connected && this.mode === 'browser' && this.sdkStatus === 'off') this.initBrowser();
      return this._set(this.api.connected ? (this.mode === 'device' ? 'nodevice' : 'loading') : 'off', this.error);
    }
    this.active = true;
    this.drifts = [];

    if (!pb.playing) {
      if (this.loadedUri === t.uri) {
        await this._pauseRemote();
        if (gen !== this.gen) return;
        await this._seekTo(Math.max(0, pb.pos + this.getLatency() / 1000)).catch(() => {});
        if (this.mode === 'browser') this.prepared = { uri: t.uri, pos: pb.pos, seq: pb.seq };
      }
      return this._set('paused');
    }

    if (pb.buffering) {
      this._set('preparing');
      await this._prepare(gen, pb.pos);
      if (gen !== this.gen) return;
      this.onReady?.(t.id);
      return this._set('waiting');
    }

    // Çalma: anchor anında ses çıkacak şekilde komut ver
    const browser = this.mode === 'browser';
    const preparedHere = browser && this.prepared && this.prepared.uri === t.uri
      && this.loadedUri === t.uri && Math.abs(this.prepared.pos - pb.pos) < 0.05;
    const now = this.net.serverNow();

    if (browser && !preparedHere && this.loadedUri !== t.uri && pb.anchor - now > this.lat.startBrowser + 1500) {
      // Vakit varsa önceden sessizce hazırla (en hassas başlangıç)
      this._set('preparing');
      await this._prepare(gen, pb.pos);
      if (gen !== this.gen) return;
      return this._startAt(gen, 'resume');
    }
    // resume: hazır bekliyor · seek: tarayıcıda zaten yüklü (hızlı yerel atlama) · start: Web API ile çal
    const kind = preparedHere ? 'resume' : browser && this.loadedUri === t.uri ? 'seek' : 'start';
    return this._startAt(gen, kind);
  }

  async _startAt(gen, kind) {
    const pb = this.pb;
    const browser = this.mode === 'browser';
    const latKey = { resume: 'resume', seek: 'seekBrowser' }[kind] || (browser ? 'startBrowser' : 'startDevice');
    const lat = this.lat[latKey];
    this._set('waiting');
    const wait = pb.anchor - lat - this.net.serverNow();
    if (wait > 0) await sleep(wait);
    if (gen !== this.gen) return;
    const late = this.net.serverNow() + lat - pb.anchor; // ms: komut sese dönüştüğünde geçen süre
    const user = this.getLatency() / 1000;
    let key = latKey;
    if (kind === 'resume' && late < 40) {
      await this.sdk.resume();
    } else if (kind === 'resume' || kind === 'seek') {
      // Komut indiği anda olunması gereken konuma atla; duruyorsa başlat
      await this.sdk.seek(Math.max(0, (this._expected(this.net.serverNow() + this.lat.seekBrowser) + user) * 1000));
      key = 'seekBrowser';
      const s = await this.sdk.getCurrentState();
      if (!s || s.paused) await this.sdk.resume();
    } else {
      await this._playFrom(this._expected(this.net.serverNow() + lat) + user);
    }
    if (gen !== this.gen) return;
    this.prepared = null;
    this.pendingLearn = key;
    this.lastCorrection = 0; // başlangıçtan sonraki ilk ölçümde hemen düzeltilebilsin
    this.drifts = [];
    this._set('playing');
  }

  // ---------------------------------------------------------- sapma düzeltme
  async _tick() {
    if (this.busy || this.state !== 'playing' || !this.usable) return;
    const pb = this.pb;
    if (!pb || !pb.playing || pb.buffering || pb.anchor == null) return;
    const nowS = this.net.serverNow();
    if (nowS < pb.anchor + 600) return; // başlangıcın oturmasını bekle
    const gen = this.gen;
    this.busy = true;
    try {
      // Parça sonunda Spotify'ın kendi "otomatik çal"ına geçmesini engelle
      const dur = this.track?.duration || 0;
      if (dur && this._expected(nowS) > dur - 0.35) {
        await this._pauseRemote();
        this._set('waiting');
        return;
      }
      const m = await this._measure();
      if (gen !== this.gen || !m) return;
      // Uygulama modunda durum bilgisi geç güncellenebilir: iki kez üst üste bak
      this.mismatch = m.match ? 0 : (this.mismatch || 0) + 1;
      if (this.mismatch === 1) return;
      if (!m.match) {
        this.loadedUri = null;
        return this._set('error', 'Spotify\'da başka bir şey çalıyor — "Yeniden senkronla"ya bas');
      }
      this.pausedSeen = m.paused ? (this.pausedSeen || 0) + 1 : 0;
      if (this.pausedSeen === 1) return;
      if (m.paused) {
        return this._set('error', 'Spotify duraklatılmış — "Yeniden senkronla"ya bas');
      }
      const expected = this._expected(m.at) + this.getLatency() / 1000;
      const d = m.pos - expected;
      this.drifts.push(d);
      if (this.drifts.length > this.cfg.window) this.drifts.shift();
      const sorted = [...this.drifts].sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      this.drift = med * 1000;

      // Son komutun gerçek gecikmesini öğren (sonraki komutlar daha isabetli olsun)
      if (this.pendingLearn) {
        const key = this.pendingLearn;
        this.pendingLearn = null;
        this.lat[key] = Math.max(0, Math.min(3000, this.lat[key] - d * 1000 * 0.7));
        this._saveLat();
      }

      const nowP = performance.now();
      this.corrections = this.corrections.filter((t) => nowP - t < 30_000);
      if (Math.abs(med) > this.cfg.thresh && nowP - this.lastCorrection > this.cfg.cooldown
          && this.corrections.length < MAX_CORRECTIONS) {
        const key = this.mode === 'browser' ? 'seekBrowser' : 'seekDevice';
        const target = this._expected(this.net.serverNow() + this.lat[key]) + this.getLatency() / 1000;
        await this._seekTo(target);
        this.lastCorrection = performance.now();
        this.corrections.push(this.lastCorrection);
        this.pendingLearn = key;
        this.drifts = [];
      }
    } catch (e) {
      if (gen === this.gen) this._set('error', e.message);
    } finally {
      this.busy = false;
    }
  }

  resync() {
    this.loadedUri = null;
    this.prepared = null;
    this.corrections = [];
    this.apply();
  }
}
