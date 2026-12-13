// Sunucu bağlantısı + ortak saat (NTP benzeri, en düşük RTT örneklerinden).

export class Net {
  constructor() {
    this.ws = null;
    this.handlers = new Map();
    this.binaryHandler = null;
    this.joinMsg = null;
    this.retry = 0;
    this.closedByUser = false;

    // saat senkronu
    this.offset = 0;          // sunucuSaati - performance.now()  (ms)
    this.synced = false;
    this.samples = [];        // {rtt, offset, at}
    this.rtt = null;
    this.pingTimer = null;
    this.pending = new Map();
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
  }

  emit(type, data) {
    for (const fn of this.handlers.get(type) || []) {
      try { fn(data); } catch (e) { console.error(type, e); }
    }
  }

  serverNow() {
    return performance.now() + this.offset;
  }

  connect(joinMsg) {
    this.joinMsg = joinMsg;
    this.closedByUser = false;
    this._open();
  }

  _open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.emit('open');
      this.send(this.joinMsg);
      this._burst();
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') {
        if (this.binaryHandler) this.binaryHandler(ev.data);
        return;
      }
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'pong') return this._onPong(msg);
      this.emit(msg.t, msg);
    };

    ws.onclose = () => {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.ws !== ws) return;
      this.emit('close');
      if (this.closedByUser) return;
      const delay = Math.min(5000, 300 * 2 ** this.retry++);
      setTimeout(() => { if (!this.closedByUser) this._open(); }, delay);
    };
  }

  close() {
    this.closedByUser = true;
    this.ws?.close();
  }

  get isOpen() {
    return this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  send(obj) {
    if (this.isOpen) this.ws.send(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (this.isOpen) this.ws.send(buf);
  }

  get bufferedAmount() {
    return this.ws ? this.ws.bufferedAmount : 0;
  }

  // ---------------- saat senkronu ----------------
  _ping() {
    if (!this.isOpen) return;
    const c = performance.now();
    this.ws.send(JSON.stringify({ t: 'ping', c }));
  }

  _burst() {
    clearInterval(this.pingTimer);
    let n = 0;
    // Hızlı başlangıç: 15 örnek, sonra 2 sn'de bir
    this.pingTimer = setInterval(() => {
      this._ping();
      if (++n >= 15) {
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => this._ping(), 2000);
      }
    }, 70);
  }

  _onPong({ c, s }) {
    const t1 = performance.now();
    const rtt = t1 - c;
    if (rtt < 0 || rtt > 10000) return;
    // Sunucu yanıtı gidiş-dönüşün ortasında üretildi varsayımı
    const off = s - (c + t1) / 2;
    this.samples.push({ rtt, offset: off, at: t1 });
    if (this.samples.length > 40) this.samples.shift();

    // En düşük RTT'li örnekler kuyruk gecikmesinden en az etkilenenlerdir.
    const best = [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, 5);
    const offsets = best.map((x) => x.offset).sort((a, b) => a - b);
    const est = offsets[Math.floor(offsets.length / 2)];
    this.rtt = best[0].rtt;

    if (!this.synced || this.samples.length < 15 || Math.abs(est - this.offset) > 60) {
      this.offset = est;
    } else {
      // Ani sıçrama yerine yavaşça kaydır (ses motorunu sarsmamak için)
      const d = est - this.offset;
      this.offset += Math.max(-1.5, Math.min(1.5, d));
    }
    if (this.samples.length >= 5 && !this.synced) {
      this.synced = true;
      this.emit('synced');
    }
  }

  // Bağlantı yeniden kurulduğunda eski örnekler geçersiz olabilir
  resetClock() {
    this.samples = [];
    this.synced = false;
  }
}
