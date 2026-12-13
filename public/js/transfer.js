// Dosya dağıtımı (sürü / swarm mantığı):
// Bir parçayı tamamen indiren herkes onu başkalarına da sunar. İndirme,
// parçaya sahip eşlerden birinden yapılır; eş düşerse veya takılırsa
// kalınan yerden başka bir eşe geçilir.

const STALL_MS = 6000;
const MAX_PARALLEL = 2;

export class Library {
  constructor(peers, net) {
    this.peers = peers;
    this.net = net;
    this.files = new Map();     // id -> ArrayBuffer (tam dosya)
    this.partial = new Map();   // id -> {buf, got, size, from, xfer, last}
    this.failed = new Map();    // `${id}:${peer}` -> zaman
    this.uploads = new Map();   // xfer -> {cancelled}
    this.wanted = [];           // öncelik sırasıyla id'ler
    this.tracks = {};           // oda parça meta verisi
    this.onComplete = null;     // (id) => void
    this.onProgress = null;
    this.stats = { up: 0, down: 0, p2pDown: 0, relayDown: 0 };

    peers.onMessage = (from, h, payload) => this._onMessage(from, h, payload);
    setInterval(() => this._watchdog(), 1000);
  }

  has(id) {
    return this.files.has(id);
  }

  get(id) {
    return this.files.get(id) || null;
  }

  addLocal(id, arrayBuffer) {
    this.files.set(id, arrayBuffer);
  }

  progress(id) {
    if (this.files.has(id)) return 1;
    const p = this.partial.get(id);
    return p ? p.got / p.size : 0;
  }

  loadingInfo() {
    for (const [id, p] of this.partial) return { id, pct: Math.round((p.got / p.size) * 100) };
    return null;
  }

  // Oda durumu güncellendiğinde çağrılır
  update(tracks, order) {
    this.tracks = tracks;
    this.wanted = order.filter((id) => tracks[id] && !this.files.has(id));
    this._pump();
  }

  // Elimizdekileri sunucuya yeniden bildir (yeniden bağlanmada)
  announceAll() {
    for (const id of this.files.keys()) this.net.send({ t: 'have', id });
  }

  _holders(id) {
    const t = this.tracks[id];
    if (!t) return [];
    return t.holders.filter((h) => h !== this.peers.myId);
  }

  _pickSource(id) {
    const now = Date.now();
    const holders = this._holders(id);
    if (!holders.length) return null;
    const fresh = holders.filter((h) => now - (this.failed.get(`${id}:${h}`) || 0) > 15000);
    const pool = fresh.length ? fresh : holders;
    // Doğrudan (P2P) bağlantısı olanları ve şu an az yüklenenleri tercih et
    const busy = new Map();
    for (const p of this.partial.values()) busy.set(p.from, (busy.get(p.from) || 0) + 1);
    const scored = pool.map((h) => ({
      h,
      s: (this.peers.via(h) === 'p2p' ? 0 : 10) + (busy.get(h) || 0) * 3 + Math.random(),
    }));
    scored.sort((a, b) => a.s - b.s);
    return scored[0].h;
  }

  _pump() {
    // İstenmeyen yarım indirmeleri bırak
    for (const id of [...this.partial.keys()]) {
      if (!this.tracks[id]) this._abort(id);
    }
    for (const id of this.wanted) {
      if (this.partial.size >= MAX_PARALLEL) break;
      if (this.files.has(id) || this.partial.has(id)) continue;
      this._request(id, 0, null);
    }
  }

  _request(id, offset, prev) {
    const t = this.tracks[id];
    const from = this._pickSource(id);
    if (!t || !from) {
      if (prev) this.partial.delete(id);
      return;
    }
    const xfer = Math.random().toString(36).slice(2, 10);
    const p = prev || { buf: new Uint8Array(t.size), got: 0, size: t.size };
    p.got = offset;
    p.from = from;
    p.xfer = xfer;
    p.last = Date.now();
    p.via = this.peers.via(from);
    this.partial.set(id, p);
    this.peers.send(from, { k: 'req', id, off: offset, xfer });
  }

  _abort(id) {
    const p = this.partial.get(id);
    if (p) this.peers.send(p.from, { k: 'cancel', xfer: p.xfer });
    this.partial.delete(id);
  }

  _watchdog() {
    const now = Date.now();
    for (const [id, p] of this.partial) {
      const holders = this._holders(id);
      const sourceGone = !holders.includes(p.from);
      // Sunucu üzerinden başlayan indirme, P2P kanalı açılınca doğrudan yola geçsin
      const upgrade = p.via === 'relay' && this.peers.via(p.from) === 'p2p';
      if (upgrade && !sourceGone) {
        this.peers.send(p.from, { k: 'cancel', xfer: p.xfer });
        this._request(id, p.got, p);
        continue;
      }
      if (sourceGone || now - p.last > STALL_MS) {
        this.failed.set(`${id}:${p.from}`, now);
        this.peers.send(p.from, { k: 'cancel', xfer: p.xfer });
        // Kalınan yerden devam et (sıfırdan değil)
        this._request(id, p.got, p);
      }
    }
    this._pump();
  }

  _onMessage(from, h, payload) {
    switch (h.k) {
      case 'req': return this._serve(from, h);
      case 'cancel': {
        const u = this.uploads.get(h.xfer);
        if (u) u.cancelled = true;
        return;
      }
      case 'chunk': return this._onChunk(from, h, payload);
      case 'nohave': {
        const p = this.partial.get(h.id);
        if (p && p.xfer === h.xfer) {
          this.failed.set(`${h.id}:${from}`, Date.now());
          this._request(h.id, p.got, p);
        }
        return;
      }
      default:
    }
  }

  async _serve(to, { id, off, xfer }) {
    const file = this.files.get(id);
    if (!file) {
      this.peers.send(to, { k: 'nohave', id, xfer });
      return;
    }
    const u = { cancelled: false };
    this.uploads.set(xfer, u);
    const bytes = new Uint8Array(file);
    let pos = Math.max(0, off | 0);
    // Aktarım boyunca tek yol kullan: iki yol karışırsa sıra bozulur
    const mode = this.peers.via(to);
    const size = mode === 'p2p' ? 16 * 1024 : 64 * 1024;
    try {
      while (pos < bytes.length && !u.cancelled) {
        const end = Math.min(bytes.length, pos + size);
        await this.peers.send(to, { k: 'chunk', id, xfer, off: pos }, bytes.subarray(pos, end), mode);
        this.stats.up += end - pos;
        pos = end;
      }
    } finally {
      this.uploads.delete(xfer);
    }
  }

  _onChunk(from, h, payload) {
    const p = this.partial.get(h.id);
    if (!p || p.xfer !== h.xfer || !payload) return;
    // P2P ile sunucu aktarımı karışabilir: sadece beklenen konumdaki parçayı kabul et
    if (h.off !== p.got) return;
    if (p.got + payload.byteLength > p.size) return;
    p.buf.set(payload, p.got);
    p.got += payload.byteLength;
    p.last = Date.now();
    this.stats.down += payload.byteLength;
    if (this.peers.via(from) === 'p2p') this.stats.p2pDown += payload.byteLength;
    else this.stats.relayDown += payload.byteLength;
    this.onProgress?.(h.id, p.got / p.size);
    if (p.got === p.size) {
      this.partial.delete(h.id);
      this.files.set(h.id, p.buf.buffer);
      this.net.send({ t: 'have', id: h.id });
      this.onComplete?.(h.id);
      this._pump();
    }
  }
}
