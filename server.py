"""
Jam sunucusu.

Görevleri (kasıtlı olarak küçük tutuldu):
  * Oda durumunun tek doğru kaynağı (kuyruk, çalma durumu, izinler).
  * Ortak saat: istemciler ping/pong ile bu sunucunun monotonik saatine kilitlenir.
  * WebRTC sinyalleşmesi (SDP / ICE iletimi).
  * P2P bağlantı kurulamayan eşler için yedek aktarım (binary relay).

Ses dosyalarının kendisi sunucuda SAKLANMAZ; eşler arasında (P2P) dağıtılır.
"""

import asyncio
import json
import math
import os
import random
import re
import secrets
import socket
import struct
import sys
import time
import webbrowser
from pathlib import Path

from aiohttp import WSMsgType, web

FROZEN = getattr(sys, "frozen", False)  # PyInstaller ile paketlenmiş mi?
ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
PUBLIC = ROOT / "public"

RECONNECT_GRACE = 25.0  # sn: kopan kullanıcı bu süre içinde dönerse yeri korunur
EMPTY_ROOM_TTL = 120.0  # sn: boş oda bu süre sonra silinir
WAIT_ALL_TIMEOUT = 10.0  # sn: "herkes hazır olsun" beklemesinin üst sınırı
MAX_CHAT = 150
MAX_HISTORY = 200
SPOTIFY_EXTRA_LEAD = 900.0  # ms: Spotify uzaktan komutları yerel sesten yavaş başlar
SPOTIFY_URI = re.compile(r"spotify:track:[A-Za-z0-9]{22}")
SPOTIFY_COVER = re.compile(r"https://i\.scdn\.co/image/[A-Za-z0-9]{20,64}")
CLIENT_ID = re.compile(r"[0-9a-fA-F]{32}")
COLORS = ["#ff5d73", "#ffb547", "#4ade80", "#38bdf8", "#a78bfa", "#f472b6",
          "#facc15", "#2dd4bf", "#fb923c", "#818cf8", "#34d399", "#e879f9"]


def now_ms() -> float:
    """Monotonik sunucu saati (ms). Duvar saati değişse bile kaymaz."""
    return time.monotonic() * 1000.0


def clean_text(value, limit):
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


class Member:
    def __init__(self, cid, name, ws, color):
        self.id = cid
        self.name = name
        self.ws = ws
        self.color = color
        self.connected = True
        self.joined_at = now_ms()
        self.drop_handle = None
        self.ready = set()  # çözülmüş ve çalmaya hazır parça id'leri
        self.rtt = None
        self.drift = None
        self.sync = "init"
        self.loading = None  # {"id":..., "pct":...}
        self.via = {}  # peerId -> "p2p" | "relay"

    def public(self, room):
        return {
            "id": self.id, "name": self.name, "color": self.color,
            "connected": self.connected, "isHost": room.host_id == self.id,
            "rtt": self.rtt, "drift": self.drift, "sync": self.sync,
            "loading": self.loading, "via": self.via,
        }


class Room:
    def __init__(self, code):
        self.code = code
        self.members: dict[str, Member] = {}
        self.host_id = None
        self.banned = set()
        self.tracks: dict[str, dict] = {}
        self.covers: dict[str, str] = {}
        self.queue: list[str] = []
        self.history: list[str] = []
        self.current = None
        self.skip_votes = set()
        self.chat = []
        self.settings = {
            "guestControl": True,   # misafirler çal/duraklat/atla yapabilir
            "guestQueue": True,     # misafirler parça ekleyebilir
            "guestManage": False,   # misafirler başkasının parçasını silip taşıyabilir
            "waitForAll": True,     # parça başlarken herkesin hazır olmasını bekle
            "voteSort": False,      # kuyruğu oy sayısına göre sırala
            "shuffle": False,
            "repeat": "off",        # off | all | one
            "spotifyClientId": "",  # oda sahibinin Spotify geliştirici uygulaması (gizli değil)
        }
        self.pb = {"trackId": None, "playing": False, "pos": 0.0,
                   "anchor": now_ms(), "buffering": False, "seq": 0}
        self.end_handle = None
        self.wait_handle = None
        self.empty_handle = None
        self.color_i = random.randrange(len(COLORS))

    # ---------- yardımcılar ----------
    def connected(self):
        return [m for m in self.members.values() if m.connected]

    def next_color(self):
        self.color_i = (self.color_i + 1) % len(COLORS)
        return COLORS[self.color_i]

    def position(self, at=None):
        pb = self.pb
        if not pb["playing"] or pb["buffering"] or pb["anchor"] is None:
            return pb["pos"]
        at = now_ms() if at is None else at
        return pb["pos"] + max(0.0, at - pb["anchor"]) / 1000.0

    def available(self, tid):
        t = self.tracks.get(tid)
        if t and t.get("kind") == "spotify":
            return True  # Spotify parçaları dosya sahibine bağlı değil
        return bool(t and t["holders"])

    def snapshot(self):
        return {
            "code": self.code,
            "hostId": self.host_id,
            "settings": self.settings,
            "members": [m.public(self) for m in self.members.values()],
            "tracks": {tid: {**t, "holders": sorted(t["holders"]), "votes": sorted(t["votes"])}
                       for tid, t in self.tracks.items()},
            "queue": self.queue,
            "history": self.history[-50:],
            "current": self.current,
            "playback": self.pb,
            "skipVotes": sorted(self.skip_votes),
            "skipNeeded": self.skip_needed(),
        }

    def skip_needed(self):
        return max(1, math.ceil(len(self.connected()) / 2))

    def lead_ms(self):
        """Başlatma için ileri tarih: herkesin komutu zamanında alması için."""
        rtts = [m.rtt for m in self.connected() if isinstance(m.rtt, (int, float))]
        worst = max(rtts) if rtts else 100
        return min(1500.0, max(350.0, worst * 1.5 + 150.0))

    def sort_queue(self):
        if self.settings["voteSort"]:
            order = {tid: i for i, tid in enumerate(self.queue)}
            self.queue.sort(key=lambda tid: (-len(self.tracks[tid]["votes"]), order[tid]))


rooms: dict[str, Room] = {}


def new_code():
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    while True:
        code = "".join(secrets.choice(alphabet) for _ in range(5))
        if code not in rooms:
            return code


# ---------------------------------------------------------------- gönderim
async def send(member: Member, payload):
    if not member.connected or member.ws.closed:
        return
    try:
        if isinstance(payload, (bytes, bytearray)):
            await member.ws.send_bytes(payload)
        else:
            await member.ws.send_str(json.dumps(payload, separators=(",", ":")))
    except (ConnectionResetError, RuntimeError):
        pass


async def broadcast(room: Room, payload, exclude=None):
    data = json.dumps(payload, separators=(",", ":"))
    tasks = [m.ws.send_str(data) for m in room.connected()
             if m.id != exclude and not m.ws.closed]
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def push_state(room: Room):
    await broadcast(room, {"t": "state", "room": room.snapshot(), "now": now_ms()})


async def push_members(room: Room):
    await broadcast(room, {"t": "members", "members": [m.public(room) for m in room.members.values()],
                           "hostId": room.host_id, "skipNeeded": room.skip_needed()})


def schedule(room: Room):
    """Parça bitişi zamanlayıcısı + bekleme zaman aşımı."""
    loop = asyncio.get_running_loop()
    if room.end_handle:
        room.end_handle.cancel()
        room.end_handle = None
    pb = room.pb
    if pb["playing"] and not pb["buffering"] and pb["trackId"]:
        t = room.tracks.get(pb["trackId"])
        if t and t.get("duration"):
            end_at = pb["anchor"] + (t["duration"] - pb["pos"]) * 1000.0
            delay = max(0.0, (end_at - now_ms()) / 1000.0)
            seq = pb["seq"]
            room.end_handle = loop.call_later(
                delay, lambda: asyncio.ensure_future(on_track_end(room, seq)))


async def on_track_end(room: Room, seq):
    if room.pb["seq"] != seq:
        return
    await advance(room, auto=True)


def all_ready(room: Room, tid):
    return all(tid in m.ready for m in room.connected())


def start_playback(room: Room, pos: float, playing=True, gate=True):
    """Çalma durumunu ayarla. İstemciler bu nesneden kesin zamanı hesaplar."""
    room.pb["seq"] += 1
    if room.wait_handle:
        room.wait_handle.cancel()
        room.wait_handle = None
    tid = room.current
    if tid is None:
        room.pb.update(trackId=None, playing=False, pos=0.0, anchor=now_ms(), buffering=False)
    elif not playing:
        room.pb.update(trackId=tid, playing=False, pos=pos, anchor=now_ms(), buffering=False)
    elif gate and room.settings["waitForAll"] and not all_ready(room, tid):
        room.pb.update(trackId=tid, playing=True, pos=pos, anchor=None, buffering=True)
        seq = room.pb["seq"]
        room.wait_handle = asyncio.get_running_loop().call_later(
            WAIT_ALL_TIMEOUT, lambda: asyncio.ensure_future(release_wait(room, seq)))
    else:
        lead = room.lead_ms()
        if room.tracks.get(tid, {}).get("kind") == "spotify":
            lead += SPOTIFY_EXTRA_LEAD
        room.pb.update(trackId=tid, playing=True, pos=pos,
                       anchor=now_ms() + lead, buffering=False)
    schedule(room)


async def release_wait(room: Room, seq):
    if room.pb["seq"] != seq or not room.pb["buffering"]:
        return
    # Zaman aşımı: hazır olanlarla başla, geç kalanlar doğru konumdan katılır.
    start_playback(room, room.pb["pos"], True, gate=False)
    await push_state(room)


async def advance(room: Room, auto=False):
    s = room.settings
    if auto and s["repeat"] == "one" and room.current and room.available(room.current):
        start_playback(room, 0.0)
        await push_state(room)
        return
    if room.current:
        room.history.append(room.current)
        room.history = room.history[-MAX_HISTORY:]
    room.current = None
    room.skip_votes.clear()

    def pick():
        candidates = [i for i, tid in enumerate(room.queue) if room.available(tid)]
        if not candidates:
            return None
        idx = random.choice(candidates) if s["shuffle"] else candidates[0]
        return room.queue.pop(idx)

    nxt = pick()
    if nxt is None and s["repeat"] == "all" and room.history:
        seen, recycled = set(), []
        for tid in room.history:
            if tid not in seen and room.available(tid):
                seen.add(tid)
                recycled.append(tid)
        room.queue.extend(recycled)
        room.history = []
        nxt = pick()
    room.current = nxt
    start_playback(room, 0.0, playing=nxt is not None)
    await push_state(room)


# ---------------------------------------------------------------- izinler
def can(room: Room, m: Member, action, track=None):
    if room.host_id == m.id:
        return True
    s = room.settings
    if action == "control":
        return s["guestControl"]
    if action == "add":
        return s["guestQueue"]
    if action == "manage":
        return s["guestManage"] or (track is not None and track.get("addedBy") == m.id)
    return False


# ---------------------------------------------------------------- mesajlar
async def handle(room: Room, m: Member, msg: dict):
    t = msg.get("t")

    if t == "signal":
        target = room.members.get(msg.get("to"))
        if target:
            await send(target, {"t": "signal", "from": m.id, "data": msg.get("data")})
        return

    if t == "status":
        m.rtt = msg.get("rtt") if isinstance(msg.get("rtt"), (int, float)) else None
        m.drift = msg.get("drift") if isinstance(msg.get("drift"), (int, float)) else None
        m.sync = clean_text(msg.get("sync"), 16) or "?"
        loading = msg.get("loading")
        m.loading = loading if isinstance(loading, dict) else None
        via = msg.get("via")
        m.via = via if isinstance(via, dict) else {}
        return  # üyeler periyodik olarak toplu yayınlanır

    if t == "addTrack":
        if not can(room, m, "add"):
            return await send(m, {"t": "toast", "msg": "Parça ekleme izni yok"})
        tr = msg.get("track") or {}
        tid = clean_text(tr.get("id"), 40)
        if not tid or tid in room.tracks:
            return
        try:
            duration = float(tr.get("duration") or 0)
            size = int(tr.get("size") or 0)
        except (TypeError, ValueError):
            return
        kind = "spotify" if tr.get("kind") == "spotify" else "file"
        uri = clean_text(tr.get("uri"), 60)
        if kind == "spotify" and not SPOTIFY_URI.fullmatch(uri):
            return
        if not (0 < duration < 6 * 3600):
            return
        room.tracks[tid] = {
            "kind": kind, "uri": uri if kind == "spotify" else "",
            "id": tid,
            "title": clean_text(tr.get("title"), 200) or "Adsız parça",
            "artist": clean_text(tr.get("artist"), 200),
            "album": clean_text(tr.get("album"), 200),
            "duration": duration, "size": size,
            "mime": clean_text(tr.get("mime"), 60),
            "addedBy": m.id, "addedByName": m.name,
            "addedAt": time.time(),
            "holders": {m.id}, "votes": set(),
            "hasCover": False,
        }
        if kind == "file":
            m.ready.add(tid)
        cover = tr.get("cover")
        valid_cover = isinstance(cover, str) and (
            (kind == "file" and cover.startswith("data:image/") and len(cover) < 120_000)
            or (kind == "spotify" and SPOTIFY_COVER.fullmatch(cover)))
        if valid_cover:
            room.covers[tid] = cover
            room.tracks[tid]["hasCover"] = True
            await broadcast(room, {"t": "cover", "id": tid, "data": cover})
        if msg.get("playNext"):
            room.queue.insert(0, tid)
        else:
            room.queue.append(tid)
        room.sort_queue()
        if room.current is None:
            await advance(room)
        else:
            await push_state(room)
        return

    if t == "have":
        tid = msg.get("id")
        if tid in room.tracks:
            was_available = room.available(tid)
            room.tracks[tid]["holders"].add(m.id)
            if not was_available:
                await push_state(room)
            else:
                await broadcast(room, {"t": "holders", "id": tid,
                                       "holders": sorted(room.tracks[tid]["holders"])})
        return

    if t == "ready":
        tid = msg.get("id")
        if tid in room.tracks:
            m.ready.add(tid)
            pb = room.pb
            if pb["buffering"] and pb["trackId"] == tid and all_ready(room, tid):
                start_playback(room, pb["pos"], True, gate=False)
                await push_state(room)
        return

    if t == "chat":
        text = clean_text(msg.get("text"), 500)
        if not text:
            return
        entry = {"id": secrets.token_hex(4), "from": m.id, "name": m.name,
                 "color": m.color, "text": text, "ts": time.time()}
        room.chat.append(entry)
        room.chat = room.chat[-MAX_CHAT:]
        await broadcast(room, {"t": "chat", "msg": entry})
        return

    if t == "react":
        emoji = clean_text(msg.get("emoji"), 8)
        if emoji:
            await broadcast(room, {"t": "react", "from": m.id, "name": m.name, "emoji": emoji})
        return

    if t == "rename":
        name = clean_text(msg.get("name"), 32)
        if name:
            m.name = name
            await push_members(room)
        return

    if t == "vote":
        tid = msg.get("id")
        if tid in room.tracks:
            votes = room.tracks[tid]["votes"]
            votes.symmetric_difference_update({m.id})
            room.sort_queue()
            await push_state(room)
        return

    if t == "skipVote":
        if not room.current:
            return
        room.skip_votes.symmetric_difference_update({m.id})
        room.skip_votes &= {x.id for x in room.connected()}
        if len(room.skip_votes) >= room.skip_needed():
            await broadcast(room, {"t": "toast", "msg": "Oylama ile atlandı ⏭"})
            await advance(room)
        else:
            await push_state(room)
        return

    # ----- çalma kontrolü -----
    if t in ("play", "pause", "seek", "next", "prev", "playTrack"):
        if not can(room, m, "control"):
            return await send(m, {"t": "toast", "msg": "Çalma kontrolü sadece oda sahibinde"})
        if t == "play":
            if room.current is None:
                await advance(room)
                return
            if not room.pb["playing"]:
                start_playback(room, room.position(), True)
        elif t == "pause":
            if room.pb["playing"]:
                start_playback(room, room.position(), False)
        elif t == "seek":
            try:
                pos = float(msg.get("pos"))
            except (TypeError, ValueError):
                return
            tr = room.tracks.get(room.current or "")
            if not tr:
                return
            pos = min(max(0.0, pos), max(0.0, tr["duration"] - 0.25))
            start_playback(room, pos, room.pb["playing"], gate=False)
        elif t == "next":
            await advance(room)
            return
        elif t == "prev":
            if room.position() > 3.0 or not room.history:
                start_playback(room, 0.0, room.pb["playing"] or room.current is not None, gate=False)
            else:
                if room.current:
                    room.queue.insert(0, room.current)
                room.current = room.history.pop()
                room.skip_votes.clear()
                start_playback(room, 0.0, True)
        elif t == "playTrack":
            tid = msg.get("id")
            if tid not in room.tracks or not room.available(tid):
                return
            if tid in room.queue:
                room.queue.remove(tid)
            if room.current:
                room.history.append(room.current)
            room.current = tid
            room.skip_votes.clear()
            start_playback(room, 0.0, True)
        await push_state(room)
        return

    # ----- kuyruk yönetimi -----
    if t == "remove":
        tid = msg.get("id")
        tr = room.tracks.get(tid)
        if not tr or tid not in room.queue:
            return
        if not can(room, m, "manage", tr):
            return await send(m, {"t": "toast", "msg": "Bu parçayı kaldırma iznin yok"})
        room.queue.remove(tid)
        await push_state(room)
        return

    if t == "move":
        tid = msg.get("id")
        tr = room.tracks.get(tid)
        if not tr or tid not in room.queue or room.settings["voteSort"]:
            return
        if not can(room, m, "manage", tr):
            return await send(m, {"t": "toast", "msg": "Sıralama izni yok"})
        try:
            to = int(msg.get("to"))
        except (TypeError, ValueError):
            return
        room.queue.remove(tid)
        room.queue.insert(max(0, min(to, len(room.queue))), tid)
        await push_state(room)
        return

    # ----- sadece oda sahibi -----
    if room.host_id != m.id:
        return await send(m, {"t": "toast", "msg": "Bu işlem için oda sahibi olmalısın"})

    if t == "settings":
        patch = msg.get("settings") or {}
        for key, val in patch.items():
            if key == "repeat" and val in ("off", "all", "one"):
                room.settings[key] = val
            elif key == "spotifyClientId" and isinstance(val, str) \
                    and (val == "" or CLIENT_ID.fullmatch(val.strip())):
                room.settings[key] = val.strip().lower()
            elif key in room.settings and isinstance(val, bool):
                room.settings[key] = val
        room.sort_queue()
        await push_state(room)
    elif t == "makeHost":
        target = room.members.get(msg.get("id"))
        if target and target.connected:
            room.host_id = target.id
            await broadcast(room, {"t": "toast", "msg": f"Yeni oda sahibi: {target.name} 👑"})
            await push_state(room)
    elif t == "kick":
        target = room.members.get(msg.get("id"))
        if target and target.id != m.id:
            room.banned.add(target.id)
            await send(target, {"t": "kicked"})
            await remove_member(room, target)
            if not target.ws.closed:
                await target.ws.close()
    elif t == "clearQueue":
        room.queue = []
        await push_state(room)


async def remove_member(room: Room, member: Member):
    if room.members.get(member.id) is not member:
        return
    del room.members[member.id]
    for tr in room.tracks.values():
        tr["holders"].discard(member.id)
        tr["votes"].discard(member.id)
    room.skip_votes.discard(member.id)
    if room.host_id == member.id:
        remaining = sorted(room.connected(), key=lambda x: x.joined_at)
        room.host_id = remaining[0].id if remaining else None
        if room.host_id:
            await broadcast(room, {"t": "toast", "msg": f"Yeni oda sahibi: {remaining[0].name} 👑"})
    await broadcast(room, {"t": "peerLeft", "id": member.id})
    # Bekleyen başlatma artık bu kişiyi beklemesin
    pb = room.pb
    if pb["buffering"] and pb["trackId"] and room.connected() and all_ready(room, pb["trackId"]):
        start_playback(room, pb["pos"], True, gate=False)
    # Çalan parçanın sahibi kalmadıysa ve kimse indirmediyse atla
    if room.current and not room.available(room.current):
        await advance(room)
    if not room.members:
        if room.end_handle:
            room.end_handle.cancel()
        loop = asyncio.get_running_loop()
        room.empty_handle = loop.call_later(EMPTY_ROOM_TTL, lambda: drop_room(room))
    await push_state(room)


def drop_room(room: Room):
    if not room.members and rooms.get(room.code) is room:
        del rooms[room.code]


async def member_disconnected(room: Room, member: Member):
    if room.members.get(member.id) is not member:
        return
    member.connected = False
    # Eşlerin bu kişiyle P2P bağlantısı kopar; elindeki parçaları şimdilik sunamaz.
    for tr in room.tracks.values():
        tr["holders"].discard(member.id)
    pb = room.pb
    if pb["buffering"] and pb["trackId"] and room.connected() and all_ready(room, pb["trackId"]):
        start_playback(room, pb["pos"], True, gate=False)
    # Oda sahipliği hemen devredilmez: sayfayı yenileyen sahip geri döndüğünde
    # yetkisini korur. Süre dolarsa remove_member devreder.
    await push_state(room)
    loop = asyncio.get_running_loop()
    member.drop_handle = loop.call_later(
        RECONNECT_GRACE, lambda: asyncio.ensure_future(remove_member(room, member)))


# ---------------------------------------------------------------- ws uç noktası
HEADER = struct.Struct(">H")


async def relay_binary(room: Room, m: Member, data: bytes):
    """[u16 başlık uzunluğu][JSON başlık][yük] — başlıktaki 'to' alıcıya iletilir."""
    if len(data) < 2:
        return
    (hlen,) = HEADER.unpack_from(data, 0)
    try:
        header = json.loads(data[2:2 + hlen])
    except ValueError:
        return
    target = room.members.get(header.pop("to", None))
    if not target or not target.connected:
        return
    header["from"] = m.id
    hb = json.dumps(header, separators=(",", ":")).encode()
    await send(target, HEADER.pack(len(hb)) + hb + data[2 + hlen:])


async def ws_handler(request):
    ws = web.WebSocketResponse(heartbeat=15, max_msg_size=8 * 1024 * 1024)
    await ws.prepare(request)
    room = None
    member = None
    try:
        async for raw in ws:
            if raw.type == WSMsgType.BINARY:
                if room and member:
                    await relay_binary(room, member, raw.data)
                continue
            if raw.type != WSMsgType.TEXT:
                continue
            try:
                msg = json.loads(raw.data)
            except ValueError:
                continue
            if not isinstance(msg, dict):
                continue
            t = msg.get("t")

            # Saat senkronu: mümkün olan en kısa yoldan yanıtla
            if t == "ping":
                await ws.send_str(json.dumps({"t": "pong", "c": msg.get("c"), "s": now_ms()}))
                continue

            if t == "join":
                cid = clean_text(msg.get("clientId"), 40)
                name = clean_text(msg.get("name"), 32) or "Misafir"
                code = clean_text(msg.get("room"), 8).upper()
                if not cid:
                    continue
                if not code:
                    code = new_code()
                    rooms[code] = Room(code)
                room = rooms.get(code)
                if room is None:
                    if msg.get("create"):
                        room = rooms[code] = Room(code)
                    else:
                        await ws.send_str(json.dumps({"t": "error", "code": "noroom",
                                                      "msg": f"{code} kodlu oda bulunamadı"}))
                        room = None
                        continue
                if cid in room.banned:
                    await ws.send_str(json.dumps({"t": "error", "code": "banned",
                                                  "msg": "Bu odadan çıkarıldın"}))
                    room = None
                    continue
                if room.empty_handle:
                    room.empty_handle.cancel()
                    room.empty_handle = None
                existing = room.members.get(cid)
                if existing:  # yeniden bağlanma
                    if existing.drop_handle:
                        existing.drop_handle.cancel()
                    if existing.connected and not existing.ws.closed and existing.ws is not ws:
                        await existing.ws.close()
                    existing.ws = ws
                    existing.connected = True
                    existing.ready = set()  # istemci elindekileri yeniden bildirir
                    existing.name = name
                    member = existing
                else:
                    member = Member(cid, name, ws, room.next_color())
                    room.members[cid] = member
                if not room.host_id or room.host_id not in room.members:
                    room.host_id = cid
                await ws.send_str(json.dumps({
                    "t": "welcome", "you": cid, "now": now_ms(),
                    "room": room.snapshot(), "chat": room.chat, "covers": room.covers,
                }))
                await broadcast(room, {"t": "peerJoined", "id": cid, "name": name}, exclude=cid)
                await push_state(room)
                continue

            if room and member:
                await handle(room, member, msg)
    finally:
        if room and member and member.ws is ws:
            await member_disconnected(room, member)
    return ws


async def members_ticker(app):
    """Üye senkron durumlarını saniyede bir toplu yayınla."""
    try:
        while True:
            await asyncio.sleep(1.0)
            for room in list(rooms.values()):
                if room.connected():
                    await push_members(room)
    except asyncio.CancelledError:
        pass


async def on_startup(app):
    app["ticker"] = asyncio.create_task(members_ticker(app))


async def on_cleanup(app):
    app["ticker"].cancel()


async def index(request):
    return web.FileResponse(PUBLIC / "index.html", headers={"Cache-Control": "no-cache"})


async def spotify_callback(request):
    return web.FileResponse(PUBLIC / "spotify-callback.html", headers={"Cache-Control": "no-cache"})


@web.middleware
async def no_cache(request, handler):
    # Spotify "localhost" yönlendirmesini kabul etmiyor; 127.0.0.1'e taşı
    host = request.host or ""
    if host.split(":")[0].lower() == "localhost":
        port = host.split(":")[1] if ":" in host else "80"
        raise web.HTTPFound(f"http://127.0.0.1:{port}{request.path_qs}")
    resp = await handler(request)
    if request.path.endswith((".js", ".css", ".html")):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


def lan_addresses():
    addrs = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addrs.add(info[4][0])
    except OSError:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))  # paket gönderilmez, sadece arayüz seçilir
        addrs.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    return sorted(a for a in addrs if not a.startswith("127."))


def free_port(start):
    """İstenen port doluysa sıradaki boş portu bul."""
    for port in range(start, start + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("0.0.0.0", port))
                return port
            except OSError:
                continue
    return None


def main():
    # Windows konsolu emoji/Türkçe karakterde takılmasın
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
        except (AttributeError, ValueError):
            pass
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    wanted = int(os.environ.get("PORT", args[0] if args else 3000))
    port = free_port(wanted)
    if port is None:
        print(f"  {wanted}-{wanted + 19} arasındaki portların hepsi dolu.")
        return
    open_browser = FROZEN and "--no-browser" not in sys.argv
    app = web.Application(middlewares=[no_cache])
    app.router.add_get("/ws", ws_handler)
    app.router.add_get("/", index)
    app.router.add_get("/r/{code}", index)
    app.router.add_get("/spotify/callback", spotify_callback)
    app.router.add_static("/", PUBLIC, show_index=False)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    if open_browser:
        async def _open(app):
            asyncio.get_running_loop().call_later(
                0.6, lambda: webbrowser.open(f"http://127.0.0.1:{port}"))
        app.on_startup.append(_open)
    print("\n  🎧 Jam çalışıyor")
    print(f"     Bu bilgisayar : http://127.0.0.1:{port}")
    for a in lan_addresses():
        print(f"     Aynı ağdakiler: http://{a}:{port}")
    print("\n     Kapatmak için bu pencereyi kapat.\n")
    web.run_app(app, host="0.0.0.0", port=port, print=None)


if __name__ == "__main__":
    main()
