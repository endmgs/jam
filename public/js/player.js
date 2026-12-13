// Senkron ses motoru.
//
// Her istemci parçanın tamamına sahiptir (P2P ile indirilir) ve Web Audio ile
// örnek hassasiyetinde, ortak sunucu saatine göre zamanlanmış olarak çalar.
// Sapma sürekli ölçülür: küçük sapmalar fark edilmeyecek kadar küçük hız
// ayarıyla (±%0.5), büyük sapmalar kısa bir geçişle anında düzeltilir.

const HARD_RESYNC = 0.040;   // sn: bunun üzerinde anında yeniden hizala
const DEADBAND = 0.004;      // sn: bunun altında hiçbir şey yapma
const MAX_RATE_DELTA = 0.005;
const CORRECTION_TIME = 2.5; // sn: küçük sapmayı bu sürede eritmeye çalış

export class SyncPlayer {
  constructor(net) {
    this.net = net;
    this.ctx = null;
    this.master = null;
    this.analyser = null;
    this.decoded = new Map();   // id -> AudioBuffer
    this.decoding = new Map();  // id -> Promise<AudioBuffer>
    this.keep = new Set();
    this.src = null;            // {node, gain, trackId, seq, ctx0, pos0, rate, duration}
    this.pb = null;
    this.track = null;
    this.ctxOffsets = [];       // ctxTime(sn) - perfTime(sn) örnekleri
    this.ctxOffset = null;
    this.drifts = [];
    this.lastResync = 0;
    this.drift = null;          // ms, gösterim için
    this.state = 'idle';        // idle | loading | waiting | playing | paused | blocked
    this.userLatency = Number(localStorage.getItem('jam.latency') || 0); // ms
    this.volume = Number(localStorage.getItem('jam.volume') ?? 0.9);
    this.onReady = null;        // (trackId) => void
    this.getBytes = null;       // (trackId) => ArrayBuffer | null
    this.onStateChange = null;
    this.timer = null;
  }

  init() {
    if (this.ctx) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Ctx({ latencyHint: 'playback' });
    this.master = this.ctx.createGain();
    this.master.gain.value = this.volume;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.smoothingTimeConstant = 0.8;
    this.master.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
    this.timer = setInterval(() => this._tick(), 200);
    this.ctx.onstatechange = () => this._apply();
  }

  async unlock() {
    this.init();
    if (this.ctx.state !== 'running') {
      try { await this.ctx.resume(); } catch { /* yoksay */ }
    }
    this._apply();
    return this.ctx.state === 'running';
  }

  get blocked() {
    return !this.ctx || this.ctx.state !== 'running';
  }

  setVolume(v) {
    this.volume = v;
    localStorage.setItem('jam.volume', String(v));
    if (this.master) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  setLatency(ms) {
    this.userLatency = ms;
    localStorage.setItem('jam.latency', String(ms));
  }

  // ---------------- çözme / bellek ----------------
  isDecoded(id) {
    return this.decoded.has(id);
  }

  async decode(id, bytes) {
    this.init();
    if (this.decoded.has(id)) return this.decoded.get(id);
    if (this.decoding.has(id)) return this.decoding.get(id);
    // decodeAudioData ArrayBuffer'ı devralır: kopyasını ver
    const copy = bytes.slice(0);
    const p = new Promise((resolve, reject) => {
      this.ctx.decodeAudioData(copy, resolve, reject);
    }).then((buf) => {
      this.decoded.set(id, buf);
      this.decoding.delete(id);
      this._evict();
      this.onReady?.(id);
      this._apply();
      return buf;
    }, (err) => {
      this.decoding.delete(id);
      throw err;
    });
    this.decoding.set(id, p);
    return p;
  }

  // Sadece şimdiki ve sıradaki parçaları çözülmüş tut (bellek dostu)
  prepare(ids) {
    this.keep = new Set(ids.filter(Boolean));
    for (const id of this.keep) {
      if (this.decoded.has(id) || this.decoding.has(id)) continue;
      const bytes = this.getBytes?.(id);
      if (bytes) this.decode(id, bytes).catch((e) => console.warn('decode', id, e));
    }
    this._evict();
  }

  _evict() {
    for (const id of [...this.decoded.keys()]) {
      if (!this.keep.has(id) && this.src?.trackId !== id) this.decoded.delete(id);
    }
  }

  // ---------------- zaman eşlemesi ----------------
  _sampleClock() {
    const ctx = this.ctx;
    let ctxT, perfT;
    const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
    if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
      ctxT = ts.contextTime;
      perfT = ts.performanceTime;
    } else {
      // Yedek: şu an işlenen örnek, çıkış gecikmesi kadar sonra duyulur
      const lat = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
      ctxT = ctx.currentTime - lat;
      perfT = performance.now();
    }
    const off = ctxT - perfT / 1000;
    this.ctxOffsets.push(off);
    if (this.ctxOffsets.length > 15) this.ctxOffsets.shift();
    const sorted = [...this.ctxOffsets].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    // Ses saati ile performans saati arasında yavaş kayma olur; medyanı izle
    this.ctxOffset = this.ctxOffset == null || Math.abs(med - this.ctxOffset) > 0.05
      ? med
      : this.ctxOffset + (med - this.ctxOffset) * 0.3;
  }

  // Sunucu zamanı (ms) -> hoparlörden o anda çıkacak AudioContext zamanı (sn)
  _ctxAtServer(serverMs) {
    const perf = serverMs - this.net.offset;
    return perf / 1000 + this.ctxOffset;
  }

  // Belirli bir sunucu zamanında parçanın olması gereken konumu (sn)
  _expectedPos(serverMs) {
    const pb = this.pb;
    if (!pb || !pb.playing || pb.buffering || pb.anchor == null) return pb ? pb.pos : 0;
    return pb.pos + Math.max(0, serverMs - pb.anchor) / 1000;
  }

  // UI için: şu anki konum
  position() {
    if (!this.pb) return 0;
    if (this.src && this.ctxOffset != null && this.ctx) {
      const out = performance.now() / 1000 + this.ctxOffset;
      if (out >= this.src.ctx0) return this._srcPosAt(out);
      return this.src.pos0;
    }
    return this._expectedPos(this.net.serverNow());
  }

  _srcPosAt(ctxTime) {
    const s = this.src;
    return s.pos0 + (ctxTime - s.ctx0) * s.rate;
  }

  // ---------------- durum uygulama ----------------
  setPlayback(pb, track) {
    this.pb = pb;
    this.track = track;
    this._apply();
  }

  _setState(s) {
    if (this.state !== s) {
      this.state = s;
      this.onStateChange?.(s);
    }
  }

  _apply() {
    const pb = this.pb;
    if (!this.ctx) return;
    if (!pb || !pb.trackId) {
      this._stop();
      return this._setState('idle');
    }
    if (!pb.playing) {
      this._stop();
      return this._setState('paused');
    }
    if (pb.buffering) {
      this._stop();
      return this._setState(this.decoded.has(pb.trackId) ? 'waiting' : 'loading');
    }
    if (this.ctx.state !== 'running') {
      this._stop();
      return this._setState('blocked');
    }
    const buf = this.decoded.get(pb.trackId);
    if (!buf) {
      this._stop();
      const bytes = this.getBytes?.(pb.trackId);
      if (bytes && !this.decoding.has(pb.trackId)) {
        this.decode(pb.trackId, bytes).catch(() => {});
      }
      return this._setState('loading');
    }
    if (this.src && this.src.trackId === pb.trackId && this.src.seq === pb.seq) {
      return this._setState('playing'); // zaten doğru şeyi çalıyor; sapmayı _tick yönetir
    }
    this._start(buf);
  }

  _start(buf) {
    const pb = this.pb;
    this._sampleClock();
    const nowS = this.net.serverNow();
    // Gelecekte bir noktaya zamanla: zamanlayıcı titremesinden etkilenmez
    const startServer = Math.max(pb.anchor, nowS + 60);
    const lat = this.userLatency / 1000;
    let pos = this._expectedPos(startServer) + lat;
    let when = this._ctxAtServer(startServer);
    if (pos < 0) { when += -pos; pos = 0; }
    if (pos >= buf.duration - 0.05) {
      this._stop();
      return this._setState('waiting');
    }
    // Hedef zaman bağlamda geçmişte kalırsa (çok nadir) konumu ileri al
    const minWhen = this.ctx.currentTime + 0.02;
    if (when < minWhen) { pos += minWhen - when; when = minWhen; }

    const old = this.src;
    const node = this.ctx.createBufferSource();
    node.buffer = buf;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(1, when + 0.012);
    node.connect(gain).connect(this.master);
    node.start(when, pos);
    const entry = { node, gain, trackId: pb.trackId, seq: pb.seq, ctx0: when, pos0: pos, rate: 1, duration: buf.duration };
    node.onended = () => {
      if (this.src === entry) { this.src = null; this._setState('waiting'); }
    };
    this.src = entry;
    if (old) this._fadeOut(old, when);
    this.drifts = [];
    this.lastResync = performance.now();
    this._setState('playing');
  }

  _fadeOut(s, at) {
    const t = Math.max(this.ctx.currentTime, at ?? this.ctx.currentTime);
    try {
      s.gain.gain.cancelScheduledValues(t);
      s.gain.gain.setValueAtTime(s.gain.gain.value, t);
      s.gain.gain.linearRampToValueAtTime(0, t + 0.015);
      s.node.onended = null;
      s.node.stop(t + 0.02);
    } catch { /* zaten durmuş */ }
  }

  _stop() {
    if (this.src) {
      this._fadeOut(this.src);
      this.src = null;
    }
    this.drift = null;
  }

  // ---------------- sapma düzeltme döngüsü ----------------
  _tick() {
    if (!this.ctx || this.ctx.state !== 'running') return;
    this._sampleClock();
    const s = this.src;
    const pb = this.pb;
    if (!s || !pb || !pb.playing || pb.buffering) return;

    const perfNow = performance.now();
    const outNow = perfNow / 1000 + this.ctxOffset;
    if (outNow < s.ctx0 + 0.1) return; // henüz başlamadı / yeni başladı

    const actual = this._srcPosAt(outNow);
    const expected = this._expectedPos(perfNow + this.net.offset) + this.userLatency / 1000;
    const d = actual - expected;
    this.drifts.push(d);
    if (this.drifts.length > 7) this.drifts.shift();
    const sorted = [...this.drifts].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    this.drift = med * 1000;

    if (this.drifts.length >= 3 && Math.abs(med) > HARD_RESYNC && perfNow - this.lastResync > 1500) {
      const buf = this.decoded.get(s.trackId);
      if (buf) { this._start(buf); return; }
    }

    // Küçük sapma: sesi duyulmayacak kadar hafif hızlandır/yavaşlat
    let rate = 1;
    if (Math.abs(med) > DEADBAND) {
      rate = 1 - Math.max(-MAX_RATE_DELTA, Math.min(MAX_RATE_DELTA, med / CORRECTION_TIME));
    }
    if (Math.abs(rate - s.rate) > 0.0002) {
      const t = this.ctx.currentTime;
      // Konumu yeni hız bölümüne bağla
      const posAtT = this._srcPosAt(Math.max(t, s.ctx0));
      s.pos0 = posAtT;
      s.ctx0 = Math.max(t, s.ctx0);
      s.rate = rate;
      s.node.playbackRate.setValueAtTime(rate, s.ctx0);
    }
  }
}
