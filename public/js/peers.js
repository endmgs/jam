// Eşler arası (P2P) ağ: her üye çiftiyle bir WebRTC veri kanalı.
// Kanal kurulamazsa (sıkı NAT vb.) aynı mesajlar sunucu üzerinden aktarılır;
// üst katman farkı görmez.

const enc = new TextEncoder();
const dec = new TextDecoder();

const ICE = new URLSearchParams(location.search).has('nostun')
  ? []
  : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

export function encodeFrame(header, payload) {
  const hb = enc.encode(JSON.stringify(header));
  const plen = payload ? payload.byteLength : 0;
  const out = new Uint8Array(2 + hb.length + plen);
  new DataView(out.buffer).setUint16(0, hb.length);
  out.set(hb, 2);
  if (payload) out.set(payload instanceof Uint8Array ? payload : new Uint8Array(payload), 2 + hb.length);
  return out.buffer;
}

export function decodeFrame(buf) {
  const view = new DataView(buf);
  const hlen = view.getUint16(0);
  const header = JSON.parse(dec.decode(new Uint8Array(buf, 2, hlen)));
  const payload = buf.byteLength > 2 + hlen ? new Uint8Array(buf, 2 + hlen) : null;
  return { header, payload };
}

class Peer {
  constructor(mgr, id) {
    this.mgr = mgr;
    this.id = id;
    this.pc = null;
    this.dc = null;
    this.initiator = mgr.myId < id;
    this.connectTimer = null;
    this.retryTimer = null;
    this.closed = false;
    this.pendingCandidates = [];
    this.attempts = 0;
  }

  get open() {
    return this.dc && this.dc.readyState === 'open';
  }

  start() {
    if (this.closed) return;
    this._teardown();
    this.attempts++;
    const pc = new RTCPeerConnection({ iceServers: ICE });
    this.pc = pc;
    pc.onicecandidate = (e) => {
      if (e.candidate) this.mgr.signal(this.id, { cand: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      if (pc.connectionState === 'failed') this._fail();
      if (pc.connectionState === 'disconnected') {
        // kısa kopmalar kendiliğinden düzelebilir; düzelmezse yeniden dene
        setTimeout(() => { if (pc === this.pc && pc.connectionState === 'disconnected') this._fail(); }, 4000);
      }
    };
    pc.ondatachannel = (e) => this._bind(e.channel);
    if (this.initiator) {
      this._bind(pc.createDataChannel('jam', { ordered: true }));
      pc.createOffer()
        .then((o) => pc.setLocalDescription(o))
        .then(() => this.mgr.signal(this.id, { sdp: pc.localDescription.toJSON() }))
        .catch((e) => console.warn('offer', e));
    }
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => { if (!this.open) this._fail(); }, 12000);
  }

  _bind(dc) {
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 256 * 1024;
    this.dc = dc;
    dc.onopen = () => {
      clearTimeout(this.connectTimer);
      this.attempts = 0;
      this.mgr._changed();
    };
    dc.onclose = () => {
      if (dc !== this.dc) return;
      this.mgr._changed();
      if (!this.closed) this._fail();
    };
    dc.onmessage = (e) => {
      if (typeof e.data === 'string') return;
      try {
        const { header, payload } = decodeFrame(e.data);
        this.mgr._deliver(this.id, header, payload);
      } catch (err) { console.warn('frame', err); }
    };
  }

  async onSignal(data) {
    if (this.closed) return;
    if (data.sdp) {
      if (data.sdp.type === 'offer') {
        // Teklifleri sadece karşı taraf başlatır; her teklif yeni bir bağlantıdır
        this._teardown();
        this._createAnswerer();
        const pc = this.pc;
        await pc.setRemoteDescription(data.sdp);
        await this._flushCandidates();
        const ans = await pc.createAnswer();
        await pc.setLocalDescription(ans);
        this.mgr.signal(this.id, { sdp: pc.localDescription.toJSON() });
      } else if (data.sdp.type === 'answer' && this.pc && this.pc.signalingState === 'have-local-offer') {
        await this.pc.setRemoteDescription(data.sdp);
        await this._flushCandidates();
      }
    } else if (data.cand) {
      if (this.pc && this.pc.remoteDescription) {
        try { await this.pc.addIceCandidate(data.cand); } catch { /* eski aday */ }
      } else {
        this.pendingCandidates.push(data.cand);
      }
    }
  }

  _createAnswerer() {
    const pc = new RTCPeerConnection({ iceServers: ICE });
    this.pc = pc;
    pc.onicecandidate = (e) => {
      if (e.candidate) this.mgr.signal(this.id, { cand: e.candidate.toJSON() });
    };
    pc.ondatachannel = (e) => this._bind(e.channel);
    pc.onconnectionstatechange = () => {
      if (pc === this.pc && pc.connectionState === 'failed') this._teardown();
    };
  }

  async _flushCandidates() {
    const list = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const c of list) {
      try { await this.pc.addIceCandidate(c); } catch { /* yoksay */ }
    }
  }

  _fail() {
    this._teardown();
    this.mgr._changed();
    if (this.closed || !this.initiator) return;
    // Geri çekilerek yeniden dene; bu sırada sunucu aktarımı kullanılır
    const delay = Math.min(60000, 3000 * 2 ** Math.min(this.attempts, 4));
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.start(), delay);
  }

  _teardown() {
    clearTimeout(this.connectTimer);
    if (this.dc) { this.dc.onclose = null; try { this.dc.close(); } catch { /* */ } }
    if (this.pc) { try { this.pc.close(); } catch { /* */ } }
    this.dc = null;
    this.pc = null;
    this.pendingCandidates = [];
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this._teardown();
  }
}

export class Peers {
  constructor(net) {
    this.net = net;
    this.myId = null;
    this.peers = new Map();
    this.onMessage = null;   // (fromId, header, payload)
    this.onChange = null;
    this.p2pEnabled = !new URLSearchParams(location.search).has('nop2p') && 'RTCPeerConnection' in window;

    net.on('signal', ({ from, data }) => {
      if (!this.p2pEnabled) return;
      let p = this.peers.get(from);
      if (!p) {
        p = new Peer(this, from);
        this.peers.set(from, p);
      }
      p.onSignal(data).catch((e) => console.warn('signal', e));
    });
    net.binaryHandler = (buf) => {
      try {
        const { header, payload } = decodeFrame(buf);
        const from = header.from;
        delete header.from;
        this._deliver(from, header, payload);
      } catch (e) { console.warn('relay frame', e); }
    };
  }

  setSelf(id) {
    this.myId = id;
  }

  // Bağlı üye listesine göre bağlantıları kur / kapat
  sync(memberIds) {
    const want = new Set(memberIds.filter((id) => id !== this.myId));
    for (const [id, p] of this.peers) {
      if (!want.has(id)) { p.close(); this.peers.delete(id); }
    }
    for (const id of want) {
      if (!this.peers.has(id)) {
        const p = new Peer(this, id);
        this.peers.set(id, p);
        if (this.p2pEnabled && p.initiator) p.start();
      }
    }
    this._changed();
  }

  // Sunucuyla bağlantı yenilendiğinde P2P'yi tazele
  restartAll() {
    for (const p of this.peers.values()) {
      if (!p.open && p.initiator && this.p2pEnabled) p.start();
    }
  }

  signal(to, data) {
    this.net.send({ t: 'signal', to, data });
  }

  via(id) {
    const p = this.peers.get(id);
    return p && p.open ? 'p2p' : 'relay';
  }

  viaMap() {
    const out = {};
    for (const id of this.peers.keys()) out[id] = this.via(id);
    return out;
  }

  // Mesaj gönder; tıkanıklık varsa boşalana kadar bekle (geri basınç)
  async send(to, header, payload, mode) {
    const p = this.peers.get(to);
    if (mode !== 'relay' && p && p.open) {
      const dc = p.dc;
      if (dc.bufferedAmount > 1024 * 1024) {
        await new Promise((res) => {
          const done = () => { dc.removeEventListener('bufferedamountlow', done); clearTimeout(t); res(); };
          const t = setTimeout(done, 3000);
          dc.addEventListener('bufferedamountlow', done);
        });
      }
      if (dc.readyState === 'open') {
        dc.send(encodeFrame(header, payload));
        return 'p2p';
      }
    }
    while (this.net.bufferedAmount > 2 * 1024 * 1024) {
      await new Promise((r) => setTimeout(r, 25));
    }
    this.net.sendBinary(encodeFrame({ ...header, to }, payload));
    return 'relay';
  }

  _deliver(from, header, payload) {
    this.onMessage?.(from, header, payload);
  }

  _changed() {
    this.onChange?.();
  }
}
