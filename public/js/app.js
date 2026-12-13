import { Net } from './net.js';
import { Peers } from './peers.js';
import { Library } from './transfer.js';
import { SyncPlayer } from './player.js';
import { readId3, guessFromName, thumbnail, dominantColor } from './meta.js';
import {
  SpotifyApi, beginLogin, completeLogin, needsPaste, pendingLogin, registeredUri, parseTrackId,
} from './spotify.js';
import { SpotifyEngine, browserPlaybackSupported } from './spotify-player.js';

// ------------------------------------------------------------ yardımcılar
const $ = (id) => document.getElementById(id);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};
const mb = (b) => (b / 1048576).toFixed(1) + ' MB';
const initial = (n) => (n || '?').trim().charAt(0).toLocaleUpperCase('tr');
const randomId = (n = 12) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => (b % 36).toString(36)).join('');

function toast(msg, ms = 2600) {
  const el = h('div', { class: 'toast', text: msg });
  $('toasts').append(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, ms);
}

function avatar(m, extra = '') {
  return h('div', { class: `avatar ${extra}`, style: `background:${m.color}`, title: m.name, text: initial(m.name) });
}

// ------------------------------------------------------------ çekirdek
const net = new Net();
const peers = new Peers(net);
const lib = new Library(peers, net);
const player = new SyncPlayer(net);
const spApi = new SpotifyApi();
const spotify = new SpotifyEngine(net, spApi, {
  latency: () => player.userLatency,
  volume: () => player.volume,
});
const SP_ICON = 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm4.6 14.4a.6.6 0 0 1-.9.2c-2.4-1.5-5.3-1.8-8.8-1a.6.6 0 1 1-.3-1.2c3.8-.9 7.1-.5 9.8 1.1.3.2.4.6.2.9zm1.2-2.7a.8.8 0 0 1-1 .3c-2.7-1.7-6.9-2.2-10.2-1.2a.8.8 0 1 1-.4-1.5c3.7-1.1 8.3-.6 11.4 1.4.3.2.4.7.2 1zm.1-2.8C14.6 9 9.2 8.8 6.1 9.7a.9.9 0 1 1-.5-1.8c3.6-1.1 9.5-.9 13.2 1.3a.9.9 0 0 1-.9 1.7z';
function spIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'fill');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', SP_ICON);
  svg.append(path);
  return svg;
}

let clientId = sessionStorage.getItem('jam.cid');
if (!clientId) { clientId = randomId(); sessionStorage.setItem('jam.cid', clientId); }

let me = null;
let room = null;
const covers = new Map();
let chatLog = [];
let activeTab = 'queue';
let lastTrackId = null;
let seeking = null; // sürükleme sırasında önizleme konumu

player.getBytes = (id) => lib.get(id);
player.onReady = (id) => net.send({ t: 'ready', id });
player.onStateChange = () => renderState();
spotify.onReady = (id) => net.send({ t: 'ready', id });
spotify.onStateChange = () => { renderState(); renderSpotify(); };
spApi.onChange = () => renderSpotify(true);
lib.onComplete = (id) => { preparePlayer(); renderQueue(); };
lib.onProgress = throttle(() => { renderQueue(); renderState(); }, 250);

function throttle(fn, ms) {
  let t = 0, timer = null;
  return (...a) => {
    const now = Date.now();
    if (now - t >= ms) { t = now; fn(...a); } else if (!timer) {
      timer = setTimeout(() => { timer = null; t = Date.now(); fn(...a); }, ms - (now - t));
    }
  };
}

const isHost = () => room && room.hostId === me;
const canControl = () => room && (isHost() || room.settings.guestControl);
const canAdd = () => room && (isHost() || room.settings.guestQueue);
const canManage = (t) => room && (isHost() || room.settings.guestManage || (t && t.addedBy === me));
const member = (id) => room?.members.find((m) => m.id === id);
const currentTrack = () => room?.tracks[room.current] || null;
const isSpotifyTrack = (t) => t?.kind === 'spotify';
// Şu anki parçayı hangi motor çalıyor?
const engine = () => (isSpotifyTrack(currentTrack()) ? spotify : player);

// ------------------------------------------------------------ giriş
const nameInput = $('nameInput');
nameInput.value = sessionStorage.getItem('jam.name') || localStorage.getItem('jam.name') || '';
const pathCode = (location.pathname.match(/^\/r\/([A-Za-z0-9]{4,8})/) || [])[1];
if (pathCode) $('codeInput').value = pathCode.toUpperCase();

function getName() {
  const n = nameInput.value.trim() || sessionStorage.getItem('jam.name') || localStorage.getItem('jam.name')
    || `Dinleyici ${Math.floor(Math.random() * 900 + 100)}`;
  localStorage.setItem('jam.name', n);
  sessionStorage.setItem('jam.name', n);
  return n;
}

async function enter(code, create) {
  $('landingError').hidden = true;
  await player.unlock(); // kullanıcı dokunuşu sırasında sesi aç
  const name = getName();
  net.connect({ t: 'join', clientId, name, room: code || '', create: !!create });
}

$('createBtn').onclick = () => enter('', true);
$('joinForm').onsubmit = (e) => {
  e.preventDefault();
  const code = $('codeInput').value.trim().toUpperCase();
  if (code.length < 4) { $('codeInput').focus(); return; }
  enter(code, false);
};
$('codeInput').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });

// Sayfa yenilendiyse odaya otomatik dön (ses için tek dokunuş gerekebilir)
const savedRoom = sessionStorage.getItem('jam.room');
if (savedRoom && (!pathCode || pathCode.toUpperCase() === savedRoom)) {
  player.init();
  net.connect({ t: 'join', clientId, name: getName(), room: savedRoom, create: false });
}

// ------------------------------------------------------------ sunucu olayları
net.on('welcome', (msg) => {
  me = msg.you;
  room = msg.room;
  peers.setSelf(me);
  for (const [id, data] of Object.entries(msg.covers || {})) covers.set(id, data);
  chatLog = msg.chat || [];
  sessionStorage.setItem('jam.room', room.code);
  // Yeniden bağlanmada aynı odaya dön; sunucu yeniden başladıysa oda aynı kodla kurulur
  net.joinMsg = { ...net.joinMsg, room: room.code, create: true };
  if (location.pathname !== `/r/${room.code}`) history.replaceState(null, '', `/r/${room.code}`);
  $('landing').hidden = true;
  $('app').hidden = false;
  $('roomCode').textContent = room.code;
  $('renameInput').value = member(me)?.name || '';
  // Elimizdekileri yeniden bildir (yeniden bağlanma / sunucu yeniden kurulumu)
  lib.announceAll();
  for (const id of player.decoded.keys()) net.send({ t: 'ready', id });
  peers.restartAll();
  applyRoom();
  if (spApi.connected && spotify.mode === 'browser') spotify.initBrowser();
  renderChat();
  checkUnlock();
  $('netBadge').textContent = '';
  $('netBadge').classList.remove('bad');
});

net.on('state', (msg) => { room = msg.room; applyRoom(); });

net.on('members', (msg) => {
  if (!room) return;
  room.members = msg.members;
  room.hostId = msg.hostId;
  room.skipNeeded = msg.skipNeeded;
  peers.sync(room.members.filter((m) => m.connected).map((m) => m.id));
  renderPeople();
  renderAvatars();
  renderControls();
});

net.on('holders', ({ id, holders }) => {
  if (room?.tracks[id]) {
    room.tracks[id].holders = holders;
    lib.update(room.tracks, downloadOrder());
  }
});

net.on('cover', ({ id, data }) => {
  covers.set(id, data);
  renderQueue();
  if (room?.current === id) renderNowPlaying(true);
});

net.on('chat', ({ msg }) => {
  chatLog.push(msg);
  if (chatLog.length > 200) chatLog.shift();
  appendChat(msg, true);
  if (activeTab !== 'chat' && msg.from !== me) $('chatUnread').hidden = false;
});

net.on('react', ({ emoji, name }) => floatReaction(emoji, name));
net.on('toast', ({ msg }) => toast(msg));
net.on('peerJoined', ({ name }) => { toast(`${name} odaya katıldı 👋`); systemChat(`${name} katıldı`); });
net.on('kicked', () => { toast('Odadan çıkarıldın'); leave(); });

net.on('error', (msg) => {
  if (msg.code === 'noroom' || msg.code === 'banned') {
    sessionStorage.removeItem('jam.room');
    net.close();
    $('app').hidden = true;
    $('landing').hidden = false;
    $('landingError').textContent = msg.msg;
    $('landingError').hidden = false;
    history.replaceState(null, '', '/');
  }
});

net.on('close', () => {
  if (!room) return;
  $('netBadge').textContent = '● yeniden bağlanıyor…';
  $('netBadge').classList.add('bad');
});

// ------------------------------------------------------------ durum
function downloadOrder() {
  // Önce çalan parça, sonra kuyruk sırası, en son geçmiş (geri dönmek için)
  const order = [];
  if (room.current) order.push(room.current);
  order.push(...room.queue);
  order.push(...[...room.history].reverse().slice(0, 5));
  // Spotify parçaları indirilmez
  return [...new Set(order)].filter((id) => room.tracks[id] && !isSpotifyTrack(room.tracks[id]));
}

function preparePlayer() {
  if (!room) return;
  const next = room.queue.find((id) => room.tracks[id]?.holders.length && !isSpotifyTrack(room.tracks[id]));
  player.prepare([isSpotifyTrack(currentTrack()) ? null : room.current, next]);
}

function applyRoom() {
  peers.sync(room.members.filter((m) => m.connected).map((m) => m.id));
  lib.update(room.tracks, downloadOrder());
  preparePlayer();
  spApi.setClientId(room.settings.spotifyClientId);
  const t = currentTrack();
  // Parça türüne göre doğru motora ver; diğeri sussun
  if (isSpotifyTrack(t)) {
    player.setPlayback({ ...room.playback, trackId: null }, null);
    spotify.setPlayback(room.playback, t);
  } else {
    spotify.setPlayback(room.playback, null);
    player.setPlayback(room.playback, t);
  }
  renderAll();
}

function renderAll() {
  renderNowPlaying();
  renderControls();
  renderQueue();
  renderPeople();
  renderAvatars();
  renderSettings();
  renderSpotify();
  renderState();
  updateMediaSession();
}

// ------------------------------------------------------------ çalan parça
function renderNowPlaying(force = false) {
  const t = room.tracks[room.current];
  const changed = room.current !== lastTrackId;
  if (!changed && !force) return;
  lastTrackId = room.current;
  const img = $('coverImg');
  if (!t) {
    $('npSpotify').hidden = true;
    $('npTitle').textContent = 'Henüz bir şey çalmıyor';
    $('npArtist').textContent = room.queue.length ? 'Çalmak için ▶ tuşuna bas' : 'Kuyruğa şarkı ekleyerek başla';
    $('npAdded').textContent = '';
    img.hidden = true;
    $('artFallback').hidden = false;
    setAccent(null);
    document.title = 'Jam';
    return;
  }
  $('npTitle').textContent = t.title;
  $('npArtist').textContent = [t.artist, t.album].filter(Boolean).join(' · ') || 'Bilinmeyen sanatçı';
  $('npAdded').textContent = `${t.addedByName} ekledi`;
  const spLink = $('npSpotify');
  spLink.hidden = !isSpotifyTrack(t);
  if (isSpotifyTrack(t)) spLink.href = `https://open.spotify.com/track/${t.uri.split(':').pop()}`;
  document.title = `${t.title} — Jam`;
  const cover = covers.get(t.id);
  if (cover) {
    img.src = cover;
    img.hidden = false;
    $('artFallback').hidden = true;
    if (cover.startsWith('data:')) img.onload = () => setAccent(dominantColor(img));
    else {
      // Spotify kapağı başka alan adında: rengi CORS ile ayrı bir kopyadan oku
      img.onload = null;
      const probe = new Image();
      probe.crossOrigin = 'anonymous';
      probe.onload = () => setAccent(dominantColor(probe) || hashColor(t.title + t.artist));
      probe.onerror = () => setAccent(hashColor(t.title + t.artist));
      probe.src = cover;
    }
  } else {
    img.hidden = true;
    $('artFallback').hidden = false;
    setAccent(hashColor(t.title + t.artist));
  }
}

function hashColor(s) {
  let x = 0;
  for (const c of s) x = (x * 31 + c.charCodeAt(0)) | 0;
  return `hsl(${Math.abs(x) % 360} 70% 62%)`;
}

function setAccent(color) {
  document.documentElement.style.setProperty('--accent', color || '#7c5cff');
}

function renderControls() {
  if (!room) return;
  const ctl = canControl();
  const pb = room.playback;
  for (const id of ['prevBtn', 'nextBtn', 'playBtn']) $(id).disabled = !ctl;
  $('playBtn').disabled = !ctl || (!room.current && !room.queue.length);
  const playing = pb.playing;
  // SVG öğelerinde .hidden özelliği yok; özniteliği doğrudan değiştir
  $('playIcon').toggleAttribute('hidden', playing);
  $('pauseIcon').toggleAttribute('hidden', !playing);
  const host = isHost();
  $('shuffleBtn').disabled = !host;
  $('repeatBtn').disabled = !host;
  $('shuffleBtn').classList.toggle('on', room.settings.shuffle);
  $('repeatBtn').classList.toggle('on', room.settings.repeat !== 'off');
  $('repeatOne').hidden = room.settings.repeat !== 'one';
  $('repeatBtn').title = { off: 'Tekrar: kapalı', all: 'Tekrar: tümü', one: 'Tekrar: bu şarkı' }[room.settings.repeat];
  $('bar').classList.toggle('locked', !ctl);
  const votes = room.skipVotes || [];
  $('skipVoteBtn').disabled = !room.current;
  $('skipVoteBtn').classList.toggle('on', votes.includes(me));
  $('skipCount').textContent = `${votes.length}/${room.skipNeeded}`;
  $('art').classList.toggle('playing', playing && !pb.buffering);
  $('dropZone').classList.toggle('disabled', !canAdd());
}

function renderState() {
  if (!room) return;
  const pb = room.playback;
  let msg = '';
  const s = player.state;
  const spTrack = isSpotifyTrack(currentTrack());
  $('spResync').hidden = !(spTrack && pb.playing && ['error', 'playing'].includes(spotify.state) && spApi.connected);
  if (spTrack) {
    $('stateMsg').textContent = spotifyStateText(pb);
    checkUnlock();
    return;
  }
  if (!pb.trackId) msg = room.queue.length ? '' : 'Kuyruk boş — ilk şarkıyı sen ekle 🎶';
  else if (s === 'loading') {
    const pct = Math.round(lib.progress(pb.trackId) * 100);
    msg = lib.has(pb.trackId) ? 'Ses hazırlanıyor…' : `Şarkı arkadaşlarından indiriliyor… %${pct}`;
  } else if (pb.buffering) msg = 'Herkesin hazır olması bekleniyor…';
  else if (s === 'blocked') msg = 'Sesi başlatmak için ekrana dokun';
  else if (s === 'waiting') msg = 'Hazırlanıyor…';
  $('stateMsg').textContent = msg;
  checkUnlock();
}

function spotifyStateText(pb) {
  const st = spotify.state;
  if (!room.settings.spotifyClientId) return 'Bu oda için Spotify ayarlanmamış';
  if (!spApi.connected) return 'Bu şarkı Spotify\'dan çalıyor — dinlemek için Ayarlar > Spotify\'a bağlan';
  if (st === 'error') return spotify.error || 'Spotify hatası';
  if (st === 'nodevice') return 'Ayarlar > Spotify\'dan çalacağın cihazı seç';
  if (st === 'loading') return 'Spotify oynatıcısı hazırlanıyor…';
  if (st === 'preparing') return 'Spotify\'da hazırlanıyor…';
  if (pb.buffering) return 'Herkesin hazır olması bekleniyor…';
  if (st === 'waiting') return 'Başlıyor…';
  if (st === 'playing') return spotify.mode === 'browser' ? 'Spotify · bu tarayıcıda çalıyor' : 'Spotify · kendi uygulamanda çalıyor';
  return '';
}

$('spResync').onclick = () => { spotify.activate(); spotify.resync(); };

// ------------------------------------------------------------ ilerleme çubuğu (her karede)
function frame() {
  requestAnimationFrame(frame);
  if (!room) return;
  const t = room.tracks[room.current];
  const dur = t?.duration || 0;
  const pos = seeking != null ? seeking : Math.min(dur, Math.max(0, engine().position()));
  const pct = dur ? (pos / dur) * 100 : 0;
  $('barFill').style.width = pct + '%';
  $('barKnob').style.left = pct + '%';
  $('barLoad').style.width = (t ? (isSpotifyTrack(t) ? 1 : lib.progress(t.id)) * 100 : 0) + '%';
  $('tCur').textContent = fmt(pos);
  $('tDur').textContent = fmt(dur);
  drawViz();
}
requestAnimationFrame(frame);

// Sürükleyerek konum değiştirme
(() => {
  const bar = $('bar');
  const posFrom = (e) => {
    const r = bar.getBoundingClientRect();
    const t = room?.tracks[room.current];
    return t ? Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * t.duration : null;
  };
  bar.addEventListener('pointerdown', (e) => {
    if (!canControl() || !room.current) return;
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('dragging');
    seeking = posFrom(e);
  });
  bar.addEventListener('pointermove', (e) => { if (seeking != null) seeking = posFrom(e); });
  const end = (e) => {
    if (seeking == null) return;
    const p = posFrom(e) ?? seeking;
    seeking = null;
    bar.classList.remove('dragging');
    net.send({ t: 'seek', pos: p });
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', () => { seeking = null; bar.classList.remove('dragging'); });
})();

// ------------------------------------------------------------ kontroller
$('playBtn').onclick = togglePlay;
$('nextBtn').onclick = () => net.send({ t: 'next' });
$('prevBtn').onclick = () => net.send({ t: 'prev' });
$('shuffleBtn').onclick = () => net.send({ t: 'settings', settings: { shuffle: !room.settings.shuffle } });
$('repeatBtn').onclick = () => {
  const order = ['off', 'all', 'one'];
  const next = order[(order.indexOf(room.settings.repeat) + 1) % 3];
  net.send({ t: 'settings', settings: { repeat: next } });
};
$('skipVoteBtn').onclick = () => net.send({ t: 'skipVote' });

function togglePlay() {
  if (!canControl()) return;
  player.unlock();
  spotify.activate();
  net.send({ t: room.playback.playing ? 'pause' : 'play' });
}

const vol = $('volume');
vol.value = player.volume;
vol.oninput = () => { player.setVolume(Number(vol.value)); spotify.setVolume(Number(vol.value)); };

$('reactions').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) net.send({ t: 'react', emoji: b.textContent });
});

function floatReaction(emoji, name) {
  const layer = $('reactLayer');
  const el = h('div', { class: 'floater', style: `left:${10 + Math.random() * 75}%` }, emoji, h('small', { text: name }));
  layer.append(el);
  setTimeout(() => el.remove(), 2700);
}

document.addEventListener('keydown', (e) => {
  if (!room || e.target.closest('input, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowRight' && canControl()) net.send({ t: 'seek', pos: engine().position() + 10 });
  else if (e.key === 'ArrowLeft' && canControl()) net.send({ t: 'seek', pos: Math.max(0, engine().position() - 10) });
  else if (e.key.toLowerCase() === 'n' && canControl()) net.send({ t: 'next' });
  else if (e.key.toLowerCase() === 'p' && canControl()) net.send({ t: 'prev' });
});

// Ses kilidi (tarayıcı otomatik oynatma politikası)
function checkUnlock() {
  const needs = room && player.ctx && player.ctx.state !== 'running' && room.playback.playing
    && !isSpotifyTrack(currentTrack());
  $('unlockOverlay').hidden = !needs;
}
$('unlockBtn').onclick = async () => { await player.unlock(); checkUnlock(); };
document.addEventListener('pointerdown', () => {
  spotify.activate();
  if (player.ctx && player.ctx.state !== 'running') player.unlock().then(checkUnlock);
});

// ------------------------------------------------------------ dosya ekleme
const AUDIO_RE = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|webm|mp4)$/i;

$('fileInput').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!room || !e.dataTransfer.types.includes('Files')) return;
  dragDepth++;
  $('dropOverlay').hidden = false;
});
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropOverlay').hidden = true; } });
window.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  dragDepth = 0;
  $('dropOverlay').hidden = true;
  if (room) addFiles([...e.dataTransfer.files]);
});

async function addFiles(files) {
  if (!canAdd()) return toast('Bu odada şarkı ekleme izni sadece oda sahibinde');
  const list = files.filter((f) => f.type.startsWith('audio/') || AUDIO_RE.test(f.name));
  if (!list.length) return toast('Ses dosyası bulunamadı');
  await player.unlock();
  let added = 0;
  for (const f of list) {
    if (f.size > 150 * 1048576) { toast(`${f.name}: 150 MB'tan büyük`); continue; }
    try {
      const buf = await f.arrayBuffer();
      const id = randomId();
      let audio;
      try { audio = await player.decode(id, buf); } catch {
        toast(`${f.name} çözülemedi (desteklenmeyen biçim)`);
        continue;
      }
      const tags = readId3(buf);
      const guess = guessFromName(f.name);
      let cover = null;
      if (tags.cover) cover = await thumbnail(tags.cover);
      if (cover) covers.set(id, cover);
      lib.addLocal(id, buf);
      net.send({
        t: 'addTrack',
        track: {
          id,
          title: tags.title || guess.title,
          artist: tags.artist || guess.artist || '',
          album: tags.album || '',
          duration: audio.duration,
          size: buf.byteLength,
          mime: f.type,
          cover,
        },
      });
      added++;
    } catch (err) {
      console.error(err);
      toast(`${f.name} eklenemedi`);
    }
  }
  if (added) toast(`${added} şarkı kuyruğa eklendi`);
}

// ------------------------------------------------------------ kuyruk
let dragId = null;

function trackRow(id, idx, { history = false } = {}) {
  const t = room.tracks[id];
  if (!t) return null;
  const cover = covers.get(id);
  const sp = isSpotifyTrack(t);
  const prog = sp ? 1 : lib.progress(id);
  const downloading = prog > 0 && prog < 1;
  const noSource = !sp && !t.holders.length;
  const voted = t.votes.includes(me);
  const adder = member(t.addedBy);

  const thumb = h('div', { class: 'thumb' },
    cover ? h('img', { src: cover, alt: '' }) : '♪',
    downloading ? h('div', { class: 'ring', text: `%${Math.round(prog * 100)}` }) : null);

  const sub = h('div', { class: 't-sub' },
    sp ? h('span', { class: 'sp-tag', title: 'Spotify' }, spIcon()) : null,
    t.artist ? `${t.artist} · ` : '',
    h('span', { class: 'who' }, h('i', { style: `background:${adder?.color || '#666'}` }), t.addedByName),
    ` · ${fmt(t.duration)}`,
    noSource ? h('span', { class: 't-warn', text: ' · kaynak çevrimdışı' }) : null);

  const actions = h('div', { class: 't-actions' });
  if (!history) {
    actions.append(h('button', {
      class: `vote ${voted ? 'on' : ''}`, title: 'Oy ver',
      onclick: () => net.send({ t: 'vote', id }),
    }, `▲ ${t.votes.length || ''}`));
  }
  if (canControl() && !noSource) {
    actions.append(h('button', { class: 'hover-only', title: 'Şimdi çal', onclick: () => net.send({ t: 'playTrack', id }) }, '▶'));
  }
  if (!history && canManage(t)) {
    actions.append(h('button', { class: 'hover-only', title: 'Kuyruktan çıkar', onclick: () => net.send({ t: 'remove', id }) }, '✕'));
  }

  const li = h('li', { class: 'track', 'data-id': id },
    thumb, h('div', { class: 't-main' }, h('div', { class: 't-title', text: t.title }), sub), actions);

  if (!history && canManage(t) && !room.settings.voteSort) {
    li.draggable = true;
    li.addEventListener('dragstart', (e) => {
      dragId = id;
      li.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
    });
    li.addEventListener('dragend', () => { dragId = null; li.classList.remove('dragging'); clearDropMarks(); });
  }
  if (!history) {
    li.addEventListener('dragover', (e) => {
      if (!dragId || dragId === id) return;
      e.preventDefault();
      const r = li.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      clearDropMarks();
      li.classList.add(after ? 'drop-after' : 'drop-before');
    });
    li.addEventListener('drop', (e) => {
      if (!dragId || dragId === id) return;
      e.preventDefault();
      e.stopPropagation();
      const r = li.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      const from = room.queue.indexOf(dragId);
      let to = idx + (after ? 1 : 0);
      if (from < to) to--;
      net.send({ t: 'move', id: dragId, to });
      clearDropMarks();
    });
  }
  return li;
}

function clearDropMarks() {
  document.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
}

function renderQueue() {
  if (!room) return;
  const list = $('queueList');
  list.replaceChildren(...room.queue.map((id, i) => trackRow(id, i)).filter(Boolean));
  if (!room.queue.length) list.append(h('li', { class: 'empty', text: 'Sırada şarkı yok. Bir şeyler ekle!' }));
  $('queueCount').textContent = room.queue.length || '';
  const hist = [...room.history].reverse();
  $('historyList').replaceChildren(...hist.map((id, i) => trackRow(id, i, { history: true })).filter(Boolean));
  $('historyCount').textContent = hist.length || '';
  $('historyBox').hidden = !hist.length;
  const hints = [];
  if (room.settings.voteSort) hints.push('Kuyruk oylara göre sıralanıyor ▲');
  if (room.settings.shuffle) hints.push('Karışık çalma açık');
  $('queueHint').textContent = hints.join(' · ');
}

// ------------------------------------------------------------ kişiler
function syncClass(m) {
  if (!m.connected) return 'bad';
  if (m.sync !== 'playing' || m.drift == null) return '';
  const d = Math.abs(m.drift);
  return d < 12 ? 'good' : d < 40 ? 'warn' : 'bad';
}

const SYNC_TEXT = {
  playing: null, paused: 'duraklatıldı', idle: 'boşta', loading: 'indiriyor', waiting: 'bekliyor',
  blocked: 'ses kapalı', init: 'bağlanıyor', preparing: 'hazırlanıyor',
  off: 'Spotify bağlı değil', nodevice: 'Spotify cihazı seçmedi', error: 'Spotify sorunu',
};

function renderPeople() {
  if (!room) return;
  const list = $('peopleList');
  const host = isHost();
  list.replaceChildren(...room.members.map((m) => {
    const stat = h('div', { class: 'stat' });
    if (!m.connected) stat.append('bağlantı koptu, bekleniyor…');
    else {
      const d = m.sync === 'playing' && m.drift != null ? `±${Math.abs(m.drift).toFixed(1)} ms` : SYNC_TEXT[m.sync] || m.sync;
      stat.append(h('span', {}, h('i', { class: `qdot ${syncClass(m)}` }), d));
      if (m.rtt != null) stat.append(h('span', { text: `ping ${Math.round(m.rtt)} ms` }));
      if (m.id !== me) {
        const via = peers.via(m.id);
        stat.append(h('span', { class: `tag ${via}`, text: via === 'p2p' ? 'P2P' : 'sunucu üzerinden' }));
      }
      if (m.loading) stat.append(h('span', { text: `↓ %${m.loading.pct}` }));
    }
    const acts = h('div', { class: 'acts' });
    if (host && m.id !== me && m.connected) {
      acts.append(
        h('button', { title: 'Oda sahipliğini ver', onclick: () => net.send({ t: 'makeHost', id: m.id }) }, '👑'),
        h('button', { title: 'Odadan çıkar', onclick: () => { if (confirm(`${m.name} odadan çıkarılsın mı?`)) net.send({ t: 'kick', id: m.id }); } }, 'Çıkar'),
      );
    }
    return h('li', { class: 'person' },
      avatar(m, m.connected ? '' : 'off'),
      h('div', {},
        h('div', { class: 'name' }, m.name, m.id === room.hostId ? ' 👑' : '', m.id === me ? h('span', { class: 'you', text: '(sen)' }) : null),
        stat),
      acts);
  }));
  $('peopleCount').textContent = room.members.filter((m) => m.connected).length;
  renderNetStats();
}

function renderNetStats() {
  const s = lib.stats;
  const links = [...peers.peers.keys()];
  const p2p = links.filter((id) => peers.via(id) === 'p2p').length;
  const rows = [
    ['Doğrudan (P2P) bağlantı', `${p2p} / ${links.length}`],
    ['Saat hassasiyeti', net.rtt != null ? `±${(net.rtt / 2).toFixed(1)} ms` : '—'],
    ['Kendi sapman', engine().drift != null ? `${engine().drift >= 0 ? '+' : ''}${engine().drift.toFixed(1)} ms` : '—'],
    ['İndirilen (P2P / sunucu)', `${mb(s.p2pDown)} / ${mb(s.relayDown)}`],
    ['Paylaşılan', mb(s.up)],
    ['Ses çıkış gecikmesi', player.ctx ? `${Math.round(((player.ctx.outputLatency || 0) + (player.ctx.baseLatency || 0)) * 1000)} ms` : '—'],
  ];
  $('netStats').replaceChildren(...rows.flatMap(([k, v]) => [h('span', { text: k }), h('b', { text: v })]));
}

function renderAvatars() {
  if (!room) return;
  const ms = room.members.filter((m) => m.connected);
  const box = $('avatars');
  box.replaceChildren(...ms.slice(0, 6).map((m) => {
    const a = avatar(m);
    if (m.id === room.hostId) a.append(h('span', { class: 'crown', text: '👑' }));
    return a;
  }));
  if (ms.length > 6) box.append(h('div', { class: 'avatar', style: 'background:#444;color:#fff', text: `+${ms.length - 6}` }));
}

// ------------------------------------------------------------ sohbet
function chatEntry(m) {
  const mem = member(m.from) || { name: m.name, color: m.color };
  const time = new Date(m.ts * 1000).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
  return h('div', { class: 'msg' },
    avatar({ name: m.name, color: mem.color || m.color }),
    h('div', { class: 'body' },
      h('div', { class: 'meta' }, h('b', { style: `color:${m.color}`, text: m.name }), time),
      h('div', { class: 'text', text: m.text })));
}

function renderChat() {
  $('chatLog').replaceChildren(...chatLog.map(chatEntry));
  scrollChat();
}

function appendChat(m) {
  $('chatLog').append(chatEntry(m));
  scrollChat();
}

function systemChat(text) {
  $('chatLog').append(h('div', { class: 'msg sys', text }));
  scrollChat();
}

function scrollChat() {
  const log = $('chatLog');
  log.scrollTop = log.scrollHeight;
}

$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const input = $('chatInput');
  const text = input.value.trim();
  if (text) net.send({ t: 'chat', text });
  input.value = '';
};

// ------------------------------------------------------------ sekmeler
document.querySelector('.tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  activeTab = b.dataset.tab;
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab-body').forEach((x) => { x.hidden = x.dataset.tab !== activeTab; });
  if (activeTab === 'chat') { $('chatUnread').hidden = true; scrollChat(); $('chatInput').focus(); }
});

// ------------------------------------------------------------ ayarlar
function renderSettings() {
  const host = isHost();
  document.querySelectorAll('[data-setting]').forEach((el) => {
    el.checked = !!room.settings[el.dataset.setting];
    el.disabled = !host;
  });
  $('hostOnlyNote').hidden = host;
  $('clearQueueBtn').hidden = !host;
}

document.querySelectorAll('[data-setting]').forEach((el) => {
  el.onchange = () => net.send({ t: 'settings', settings: { [el.dataset.setting]: el.checked } });
});
$('clearQueueBtn').onclick = () => { if (confirm('Kuyruktaki tüm şarkılar kaldırılsın mı?')) net.send({ t: 'clearQueue' }); };

$('renameForm').onsubmit = (e) => {
  e.preventDefault();
  const n = $('renameInput').value.trim();
  if (!n) return;
  localStorage.setItem('jam.name', n);
  sessionStorage.setItem('jam.name', n);
  net.send({ t: 'rename', name: n });
  toast('Adın güncellendi');
};

const lat = $('latency');
lat.value = player.userLatency;
const showLat = () => { $('latencyVal').textContent = `${player.userLatency > 0 ? '+' : ''}${player.userLatency} ms`; };
showLat();
lat.oninput = () => { player.setLatency(Number(lat.value)); showLat(); };
$('latencyReset').onclick = () => { lat.value = 0; player.setLatency(0); showLat(); };

$('roomCodeBtn').onclick = async () => {
  const url = `${location.origin}/r/${room.code}`;
  try {
    if (navigator.share && matchMedia('(pointer: coarse)').matches) await navigator.share({ title: 'Jam odama gel', url });
    else { await navigator.clipboard.writeText(url); toast('Davet bağlantısı kopyalandı 🔗'); }
  } catch {
    prompt('Bu bağlantıyı paylaş:', url);
  }
};

$('leaveBtn').onclick = leave;

function leave() {
  sessionStorage.removeItem('jam.room');
  net.close();
  location.href = '/';
}

// ------------------------------------------------------------ periyodik durum bildirimi
setInterval(() => {
  if (!room || !net.isOpen) return;
  net.send({
    t: 'status',
    rtt: net.rtt != null ? Math.round(net.rtt * 10) / 10 : null,
    drift: engine().drift != null ? Math.round(engine().drift * 10) / 10 : null,
    sync: engine().state,
    loading: lib.loadingInfo(),
    via: peers.viaMap(),
  });
  if (activeTab === 'people') renderNetStats();
  syncBadge();
}, 1000);

function syncBadge() {
  const b = $('syncBadge');
  b.className = 'sync-badge';
  const eng = engine();
  if (eng.state === 'playing' && eng.drift != null) {
    const d = Math.abs(eng.drift);
    // Spotify'da ölçüm kaba olduğu için eşikler daha geniş
    const [good, warn] = eng === spotify ? [40, 120] : [12, 40];
    b.textContent = `senkron ±${d.toFixed(eng === spotify ? 0 : 1)} ms`;
    b.classList.add(d < good ? 'good' : d < warn ? 'warn' : 'bad');
  } else if (net.synced) {
    b.textContent = `saat kilitli · ±${(net.rtt / 2).toFixed(1)} ms`;
    b.classList.add('good');
  } else b.textContent = 'saat eşitleniyor…';
}

// ------------------------------------------------------------ görselleştirici
const viz = $('viz');
const vctx = viz.getContext('2d');
let vizData = null;
function drawViz() {
  const w = viz.clientWidth, hgt = viz.clientHeight;
  if (viz.width !== w * devicePixelRatio) { viz.width = w * devicePixelRatio; viz.height = hgt * devicePixelRatio; }
  vctx.clearRect(0, 0, viz.width, viz.height);
  if (!player.analyser || player.state !== 'playing' || engine() !== player) return;
  if (!vizData) vizData = new Uint8Array(player.analyser.frequencyBinCount);
  player.analyser.getByteFrequencyData(vizData);
  const n = 64;
  const bw = viz.width / n;
  vctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent');
  for (let i = 0; i < n; i++) {
    const v = vizData[Math.floor((i / n) * vizData.length * 0.75)] / 255;
    const bh = v * v * viz.height;
    vctx.globalAlpha = 0.25 + v * 0.6;
    vctx.fillRect(i * bw + 1, viz.height - bh, bw - 2, bh);
  }
  vctx.globalAlpha = 1;
}

// ------------------------------------------------------------ kilit ekranı / medya tuşları
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const t = room?.tracks[room.current];
  if (!t) { navigator.mediaSession.metadata = null; return; }
  const cover = covers.get(t.id);
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title, artist: t.artist || '', album: t.album || `Jam · ${room.code}`,
    artwork: cover ? [{ src: cover, sizes: '220x220', type: 'image/jpeg' }] : [],
  });
  navigator.mediaSession.playbackState = room.playback.playing ? 'playing' : 'paused';
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => canControl() && net.send({ t: 'play' }));
  ms.setActionHandler('pause', () => canControl() && net.send({ t: 'pause' }));
  ms.setActionHandler('nexttrack', () => canControl() && net.send({ t: 'next' }));
  ms.setActionHandler('previoustrack', () => canControl() && net.send({ t: 'prev' }));
}

// ------------------------------------------------------------ Spotify: ayarlar
let spDevices = [];
let spRenderKey = '';
let spProfileName = null;
let spDevicesFetched = false;

function spButton(text, onclick, cls = 'btn small') {
  return h('button', { class: cls, type: 'button', onclick }, text);
}

async function refreshDevices() {
  try {
    spDevices = await spApi.devices();
    if (!spotify.deviceId) {
      const active = spDevices.find((d) => d.is_active) || spDevices[0];
      if (active) spotify.setDevice(active.id);
    }
  } catch (e) {
    toast(e.message);
  }
  renderSpotify(true);
}

function renderSpotify(force = false) {
  if (!room) return;
  const cid = room.settings.spotifyClientId;
  const host = isHost();
  const connected = spApi.connected;
  const pending = pendingLogin();

  // Arama kutusu (kuyruk sekmesi)
  $('spSearchBox').hidden = !cid;
  $('spSearchForm').hidden = !connected;
  $('spConnectHint').hidden = connected;

  // Kullanıcı yazarken paneli baştan çizme: sadece içerik değiştiyse çiz
  const key = JSON.stringify([cid, host, connected, spotify.mode, spotify.deviceId, spotify.sdkStatus,
    spotify.state, spotify.error, spProfileName, spDevices.map((d) => d.id + d.is_active), !!pending]);
  if (!force && key === spRenderKey) return;
  spRenderKey = key;

  if (connected && spProfileName == null) {
    spProfileName = '';
    spApi.me().then((p) => { spProfileName = p?.display_name || p?.id || 'Spotify'; renderSpotify(true); })
      .catch((e) => { spProfileName = null; toast(e.message); });
  }
  if (!connected) spProfileName = null;
  if (connected && spotify.mode === 'device' && !spDevicesFetched) {
    spDevicesFetched = true;
    refreshDevices();
  }

  const parts = [h('h3', {}, 'Spotify ', h('span', { class: 'muted', text: '(her dinleyicide Premium gerekir)' }))];

  if (!cid) {
    parts.push(h('p', { class: 'small-text muted', text: host
      ? 'Odada Spotify şarkıları çalmak için aşağıdaki kurulumu bir kez yap.'
      : 'Oda sahibi bu oda için henüz Spotify\'ı ayarlamadı.' }));
  } else if (!connected) {
    parts.push(spButton('Spotify\'a bağlan', () => beginLogin(cid, `/r/${room.code}`), 'btn small sp-btn'));
    if (needsPaste()) {
      const input = h('input', { placeholder: 'http://127.0.0.1:…/spotify/callback?code=…' });
      parts.push(h('div', { class: 'sp-status' },
        h('p', { class: 'small-text', text: 'Bu cihaz yerel ağ adresinden bağlı olduğu için giriş iki adımlı:' }),
        h('ol', { class: 'sp-steps' },
          h('li', {}, 'Yukarıdaki düğmeye bas, açılan sekmede Spotify\'a izin ver.'),
          h('li', {}, '"Bu siteye ulaşılamıyor" sayfası açılacak — ', h('b', { text: 'bu normal' }), '. O sayfanın adres çubuğundaki bağlantının tamamını kopyala.'),
          h('li', {}, 'Buraya yapıştır ve Tamamla\'ya bas:')),
        h('form', {
          class: 'row', style: 'margin-top:8px',
          onsubmit: async (e) => {
            e.preventDefault();
            try {
              await completeLogin(input.value);
              spApi.reload();
              toast('Spotify bağlandı ✓');
              if (spotify.mode === 'browser') spotify.initBrowser();
              spotify.apply();
            } catch (err) { toast(err.message, 5000); }
          },
        }, input, h('button', { class: 'btn small', type: 'submit' }, 'Tamamla'))));
    }
  } else {
    parts.push(h('div', { class: 'row between' },
      h('span', { class: 'sp-status' }, 'Bağlı: ', h('b', { text: spProfileName || '…' })),
      spButton('Bağlantıyı kes', async () => { await spotify.disconnect(); spApi.logout(); }, 'btn ghost small')));

    const canBrowser = browserPlaybackSupported();
    const radio = (mode, title, desc, disabled) => h('label', { class: 'radio' },
      h('input', {
        type: 'radio', name: 'spmode', checked: spotify.mode === mode, disabled,
        onchange: () => { spotify.activate(); spotify.setMode(mode).then(() => mode === 'device' && refreshDevices()); },
      }),
      h('span', {}, title, h('small', { text: desc })));
    parts.push(
      radio('browser', 'Bu tarayıcıda çal', canBrowser
        ? 'En iyi senkron. Ses bu sekmeden gelir.'
        : 'Bu cihazda kullanılamıyor (telefon tarayıcısı veya güvenli olmayan http bağlantısı).', !canBrowser),
      radio('device', 'Kendi Spotify uygulamamda çal', 'Telefonundaki / bilgisayarındaki Spotify uygulaması çalar. Senkron biraz daha kabadır.', false));

    if (spotify.mode === 'device') {
      const sel = h('select', { onchange: (e) => spotify.setDevice(e.target.value) },
        h('option', { value: '', text: spDevices.length ? 'Cihaz seç…' : 'Cihaz bulunamadı — Spotify uygulamasını aç' }),
        ...spDevices.map((d) => h('option', { value: d.id, selected: d.id === spotify.deviceId, text: `${d.name} (${d.type})${d.is_active ? ' • aktif' : ''}` })));
      parts.push(h('div', { class: 'row' }, sel, spButton('↻', refreshDevices, 'btn small')));
    } else if (spotify.sdkStatus === 'loading') {
      parts.push(h('div', { class: 'sp-status', text: 'Tarayıcı oynatıcısı hazırlanıyor…' }));
    }
    if (spotify.state === 'error' && spotify.error) parts.push(h('div', { class: 'sp-error', text: spotify.error }));
  }

  if (host) {
    const uri = registeredUri();
    const idInput = h('input', { placeholder: 'Client ID (32 karakter)', value: cid, maxlength: 32, spellcheck: 'false' });
    parts.push(h('details', { class: 'sp-setup', open: !cid },
      h('summary', {}, 'Kurulum (oda sahibi, bir kez)'),
      h('ol', { class: 'sp-steps' },
        h('li', {}, h('a', { href: 'https://developer.spotify.com/dashboard', target: '_blank', rel: 'noopener', text: 'Spotify Developer Dashboard' }),
          '\'a gir (hesabında Premium olmalı) ve ', h('b', { text: 'Create app' }), ' de.'),
        h('li', {}, h('b', { text: 'Redirect URI' }), ' olarak tam olarak şunu ekle:',
          h('div', { class: 'sp-uri' }, h('code', { text: uri }),
            spButton('Kopyala', () => navigator.clipboard?.writeText(uri).then(() => toast('Kopyalandı')).catch(() => prompt('Kopyala:', uri)), 'btn ghost small'))),
        h('li', {}, 'API seçiminde ', h('b', { text: 'Web API' }), ' ve ', h('b', { text: 'Web Playback SDK' }), '\'yı işaretle, kaydet.'),
        h('li', {}, 'Uygulamanın ', h('b', { text: 'User Management' }), ' bölümüne birlikte dinleyeceğin herkesin Spotify e-postasını ekle ', h('span', { class: 'muted', text: '(Spotify kuralı: en fazla 5 kişi)' }), '.'),
        h('li', {}, h('b', { text: 'Client ID' }), '\'yi kopyalayıp buraya yapıştır:',
          h('form', {
            class: 'row', style: 'margin-top:6px',
            onsubmit: (e) => {
              e.preventDefault();
              const v = idInput.value.trim();
              if (v && !/^[0-9a-fA-F]{32}$/.test(v)) return toast('Client ID 32 karakterlik bir kod olmalı');
              net.send({ t: 'settings', settings: { spotifyClientId: v } });
              toast(v ? 'Spotify bu oda için açıldı' : 'Spotify kapatıldı');
            },
          }, idInput, h('button', { class: 'btn small', type: 'submit' }, 'Kaydet')))),
    ));
  }
  $('spGroup').replaceChildren(...parts);
}

$('spGoSettings').onclick = (e) => {
  e.preventDefault();
  document.querySelector('.tabs button[data-tab="settings"]').click();
};

// ------------------------------------------------------------ Spotify: arama
function spDuration(ms) { return fmt(ms / 1000); }

function pickCover(images) {
  if (!images?.length) return null;
  const sorted = [...images].sort((a, b) => (a.width || 0) - (b.width || 0));
  return (sorted.find((i) => (i.width || 0) >= 200) || sorted[sorted.length - 1]).url;
}

function addSpotifyTrack(item, playNext = false) {
  if (!canAdd()) return toast('Bu odada şarkı ekleme izni sadece oda sahibinde');
  const cover = pickCover(item.album?.images);
  const id = randomId();
  if (cover) covers.set(id, cover);
  net.send({
    t: 'addTrack',
    playNext,
    track: {
      id,
      kind: 'spotify',
      uri: item.uri,
      title: item.name,
      artist: (item.artists || []).map((a) => a.name).join(', '),
      album: item.album?.name || '',
      duration: item.duration_ms / 1000,
      size: 0,
      mime: '',
      cover,
    },
  });
  toast(`${item.name} ${playNext ? 'sıradaki şarkı oldu' : 'kuyruğa eklendi'}`);
}

function renderResults(items) {
  $('spResults').replaceChildren(...items.map((it) => {
    const cover = pickCover(it.album?.images);
    return h('li', { class: 'track' },
      h('div', { class: 'thumb' }, cover ? h('img', { src: cover, alt: '', loading: 'lazy' }) : '♪'),
      h('div', { class: 't-main' },
        h('div', { class: 't-title', text: it.name }),
        h('div', { class: 't-sub', text: `${(it.artists || []).map((a) => a.name).join(', ')} · ${spDuration(it.duration_ms)}` })),
      h('div', { class: 't-actions' },
        h('button', { title: 'Sıradaki yap', onclick: () => addSpotifyTrack(it, true) }, '⤴'),
        h('button', { title: 'Kuyruğa ekle', onclick: () => addSpotifyTrack(it) }, '＋')));
  }));
}

let spSearchSeq = 0;
async function spSearch(q) {
  const seq = ++spSearchSeq;
  q = q.trim();
  if (!q) { $('spResults').replaceChildren(); return; }
  try {
    const id = parseTrackId(q);
    const items = id ? [await spApi.track(id)] : await spApi.search(q);
    if (seq === spSearchSeq) renderResults(items.filter(Boolean));
  } catch (e) {
    if (seq === spSearchSeq) toast(e.message, 4000);
  }
}

let spDebounce = null;
$('spSearchInput').addEventListener('input', (e) => {
  clearTimeout(spDebounce);
  spDebounce = setTimeout(() => spSearch(e.target.value), 450);
});
$('spSearchForm').onsubmit = (e) => {
  e.preventDefault();
  clearTimeout(spDebounce);
  spSearch($('spSearchInput').value);
};

// hata ayıklama için
window.jam = { net, peers, lib, player, spotify, spApi, get room() { return room; } };
