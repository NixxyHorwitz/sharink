// api/_watch.js - Shared "Nonton YouTube Bareng" room logic.
// Used by server.js (Node / Vercel server entry) and api/watch.js (Vercel function).
// Storage: Upstash Redis REST when configured (atomic compare-and-set), otherwise in-memory.

const crypto = require('crypto');

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

const ROOM_TTL_SEC = 24 * 60 * 60;  // room disappears after 24h of inactivity
const MEMBER_ACTIVE_MS = 20000;     // member counts as online if seen in last 20s
const MEMBER_PRUNE_MS = 60000;
const HOST_TIMEOUT_MS = 90000;      // host role can be taken over after 90s of absence
const MAX_CHAT = 60;
const MAX_REACTS = 30;
const TYPING_MS = 4500;              // "sedang mengetik" stays this long after the last keystroke ping
const REACTIONS = ['❤️', '😂', '😮', '😢', '👍', '🔥', '🎉', '😍'];
const SOUNDS = ['clap', 'ooh', 'drumroll', 'whistle', 'kiss', 'crickets', 'rimshot', 'boing', 'sadtrombone', 'airhorn', 'tada', 'heartbeat'];
const SOUND_COOLDOWN_MS = 1200;      // per person, so nobody can machine-gun the room
const MAX_PLAYLIST = 50;
const MAX_POS = 12 * 60 * 60;

if (!global._sharink_watch) global._sharink_watch = new Map();
const mem = global._sharink_watch;

// Atomic save: only write when the stored revision still matches what we read.
const CAS_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
local rev = 0
if cur then
  local ok, d = pcall(cjson.decode, cur)
  if ok and type(d) == 'table' and d.rev then rev = tonumber(d.rev) end
end
if rev ~= tonumber(ARGV[2]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
return 1
`;

function storageMode() {
  return UPSTASH_URL && UPSTASH_TOKEN ? 'upstash' : 'memory';
}

async function upstash(command) {
  const res = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command)
  });
  const j = await res.json();
  if (j && j.error) throw new Error('Upstash: ' + j.error);
  return j ? j.result : null;
}

function roomKey(room) {
  return `sharink:watch:${room}`;
}

function cleanRoom(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  return s || null;
}

function cleanText(raw, max) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function clampPos(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, MAX_POS);
}

// YouTube: the plain 11-character id. Bilibili (bilibili.tv): "bili:video/<id>" or "bili:play/<season>[/<episode>]".
const BILI_ID = /^bili:(video\/\d{4,24}|play\/\d{3,24}(\/\d{3,24})?)$/;

function isBili(id) {
  return BILI_ID.test(String(id || ''));
}

function validVideoId(id) {
  return /^[A-Za-z0-9_-]{11}$/.test(String(id || '')) || isBili(id);
}

function biliIdFromUrl(raw) {
  try {
    const u = new URL(raw);
    if (!/^(www\.|m\.)?bilibili\.tv$/.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?(video\/\d+|play\/\d+(?:\/\d+)?)/i);
    const id = m ? 'bili:' + m[1].toLowerCase() : null;
    return isBili(id) ? id : null;
  } catch (e) { return null; }
}

// Share links from the Bilibili app look like https://bili.im/abc123. Only ever talks to bili.im.
async function resolveBiliShort(link) {
  let url = String(link || '');
  for (let hop = 0; hop < 3; hop++) {
    if (!/^https:\/\/bili\.im\/[A-Za-z0-9]{1,24}\/?$/.test(url)) return null;
    let next;
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
      next = new URL(res.headers.get('location') || '', url).href;
    } catch (e) { return null; }
    const id = biliIdFromUrl(next);
    if (id) return id;
    url = next;
  }
  return null;
}

function cleanThumb(raw) {
  const t = String(raw || '');
  return /^https:\/\/[a-z0-9.-]+\.bstarstatic\.com\/[A-Za-z0-9/_.-]+$/.test(t) && t.length < 300 ? t : '';
}

function decodeEntities(t) {
  const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return t.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== '#') return map[e.toLowerCase()] || m;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
}

async function fetchBiliInfo(videoId) {
  try {
    const res = await fetch('https://www.bilibili.tv/id/' + videoId.slice(5), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Sharink)' },
      signal: AbortSignal.timeout(4000)
    });
    if (res.status === 404) return { error: 'Video Bilibili tidak ditemukan' };
    if (!res.ok) return { title: '' };
    const html = await res.text();
    const og = (prop) => {
      const m = html.match(new RegExp(`<meta[^>]+property="og:${prop}"[^>]+content="([^"]*)"`));
      return m ? decodeEntities(m[1]) : '';
    };
    const title = cleanText(og('title').replace(/\s*[|-]\s*(bilibili|bstation).*$/i, ''), 120);
    const info = { title, thumb: cleanThumb(og('image').split('?')[0]) };
    // A series link without an episode may open a different one for each person: pin the first listed
    if (/^bili:play\/\d+$/.test(videoId)) {
      const ep = html.match(new RegExp(`/${videoId.slice(5)}/(\\d{3,24})`));
      if (ep) info.videoId = `${videoId}/${ep[1]}`;
    }
    return info;
  } catch (e) {
    return { title: '' }; // blocked or slow: still allow the video
  }
}

function newId(len = 8) {
  return crypto.randomBytes(len).toString('hex');
}

// Each browser tab sends a private secret; we only keep its hash. It proves "this is the
// same tab as before", so nobody can claim a host hand-over by copying a member's public cid.
function hashSecret(secret) {
  const s = String(secret || '');
  return s ? crypto.createHash('sha256').update(s).digest('hex').slice(0, 32) : '';
}

function emptyRoom() {
  const now = Date.now();
  return {
    rev: 0,
    epoch: now,
    v: 0,
    host: null,
    playlist: [],
    index: -1,
    state: { playing: false, pos: 0, at: now, by: '' },
    members: {},
    chat: [],
    updated: now
  };
}

async function loadRoom(room) {
  if (storageMode() === 'upstash') {
    const raw = await upstash(['GET', roomKey(room)]);
    return typeof raw === 'string' ? JSON.parse(raw) : null;
  }
  const r = mem.get(room);
  if (r && Date.now() - r.updated > ROOM_TTL_SEC * 1000) {
    mem.delete(room);
    return null;
  }
  return r ? JSON.parse(JSON.stringify(r)) : null;
}

async function casSave(room, data, expectedRev) {
  if (storageMode() === 'upstash') {
    const ok = await upstash(['EVAL', CAS_SCRIPT, '1', roomKey(room), JSON.stringify(data), String(expectedRev), String(ROOM_TTL_SEC)]);
    return ok === 1;
  }
  const cur = mem.get(room);
  if ((cur ? cur.rev || 0 : 0) !== expectedRev) return false;
  mem.set(room, data);
  if (mem.size > 300) {
    const sorted = [...mem.entries()].sort((a, b) => a[1].updated - b[1].updated);
    for (let i = 0; i < sorted.length - 300; i++) mem.delete(sorted[i][0]);
  }
  return true;
}

// Read-modify-write with retries. fn(data) mutates data and may return { error, status, extra }.
async function mutate(room, fn) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const cur = await loadRoom(room);
    const data = cur || emptyRoom();
    const prevRev = cur ? cur.rev || 0 : 0;
    data.members = data.members || {};
    data.chat = data.chat || [];
    data.playlist = data.playlist || [];
    if (typeof data.index !== 'number') data.index = -1;

    const result = fn(data) || {};
    if (result.error) return { data: cur, result };

    data.rev = prevRev + 1;
    data.updated = Date.now();
    if (await casSave(room, data, prevRev)) return { data, result };
    await new Promise(r => setTimeout(r, 30 + Math.random() * 70));
  }
  throw new Error('Room sedang sibuk, coba lagi');
}

function currentItem(data) {
  return data.index >= 0 && data.index < data.playlist.length ? data.playlist[data.index] : null;
}

function snapshot(room, data, since, extra = {}, rsince = 0) {
  const now = Date.now();
  const exists = !!data;
  data = data || emptyRoom();
  const item = currentItem(data);
  const members = Object.entries(data.members || {})
    .filter(([, m]) => now - m.seen < MEMBER_ACTIVE_MS)
    .map(([cid, m]) => ({ cid, name: m.name }));
  const typing = Object.entries(data.members || {})
    .filter(([, m]) => m.typing && now - m.typing < TYPING_MS)
    .map(([cid, m]) => ({ cid, name: m.name }));
  const chat = (data.chat || []).filter(c => c.t > since);
  const reacts = (data.reacts || []).filter(r => r.t > rsince);
  const host = data.host
    ? { cid: data.host.cid, name: data.host.name, online: now - data.host.seen < MEMBER_ACTIVE_MS }
    : null;
  return {
    success: true,
    room,
    exists,
    epoch: exists ? data.epoch : null,
    rev: exists ? data.rev || 0 : 0,
    v: data.v,
    state: {
      itemId: item ? item.id : null,
      videoId: item ? item.videoId : null,
      title: item ? item.title : '',
      playing: !!(item && data.state.playing),
      pos: data.state.pos,
      at: data.state.at,
      by: data.state.by
    },
    playlist: data.playlist.map(p => ({ id: p.id, videoId: p.videoId, title: p.title, by: p.by, thumb: p.thumb || '' })),
    index: data.index,
    host,
    members,
    typing,
    chat,
    reacts,
    serverTime: now,
    storage: storageMode(),
    ...extra
  };
}

function pushChat(data, item) {
  const last = data.chat.length ? data.chat[data.chat.length - 1].t : 0;
  const t = Math.max(Date.now(), last + 1);
  data.chat.push({ id: t.toString(36) + Math.random().toString(36).slice(2, 6), t, ...item });
  if (data.chat.length > MAX_CHAT) data.chat.splice(0, data.chat.length - MAX_CHAT);
}

function setCurrent(data, index, playing, pos, by) {
  data.index = index;
  data.state = { playing, pos: clampPos(pos), at: Date.now(), by };
  data.v++;
}

// Looks up the title; also rejects videos whose owner disabled embedding.
async function fetchVideoInfo(videoId) {
  if (isBili(videoId)) return fetchBiliInfo(videoId);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}`;
    const res = await fetch(url, { signal: ctrl.signal });
    if (res.status === 401 || res.status === 403) return { error: 'Pemilik video melarang diputar di situs lain' };
    if (res.status === 404 || res.status === 400) return { error: 'Video tidak ditemukan / privat' };
    if (!res.ok) return { title: '' };
    const j = await res.json();
    return { title: cleanText(j.title, 120) };
  } catch (e) {
    return { title: '' }; // network hiccup: allow it anyway
  } finally {
    clearTimeout(timer);
  }
}

function fail(status, error) {
  return { status, body: { success: false, error } };
}

const HOST_ONLY = new Set(['load', 'play', 'pause', 'seek', 'next', 'prev', 'jump', 'remove', 'restore', 'transfer']);

// handleWatch({ method, query, body }) -> { status, body }
async function handleWatch({ method, query = {}, body = {} }) {
  if (method === 'GET') {
    const room = cleanRoom(query.room);
    if (!room) return fail(400, 'room wajib diisi');
    const data = await loadRoom(room);
    return { status: 200, body: snapshot(room, data, Number(query.since) || 0, {}, Number(query.rsince) || 0) };
  }

  if (method !== 'POST') return fail(405, 'Method not allowed');

  if (typeof body === 'string') {
    try { body = JSON.parse(body || '{}'); } catch (e) { return fail(400, 'JSON tidak valid'); }
  }
  body = body || {};

  const room = cleanRoom(body.room);
  if (!room) return fail(400, 'room wajib diisi');
  const cid = cleanText(body.cid, 40);
  const name = cleanText(body.name, 24) || 'Tamu';
  const action = String(body.action || '');
  const hostKey = cleanText(body.hostKey, 64);
  const secHash = hashSecret(cleanText(body.secret, 80));
  const since = Number(body.since) || 0;
  const rsince = Number(body.rsince) || 0;

  // Network work happens before the atomic section
  let info = null;
  if (action === 'load' || action === 'add') {
    if (!body.videoId && body.link) {
      body.videoId = await resolveBiliShort(body.link);
      if (!body.videoId) return fail(400, 'Link bili.im itu bukan link video');
    }
    if (!validVideoId(body.videoId)) return fail(400, 'Link video tidak valid');
    info = await fetchVideoInfo(body.videoId);
    // The extension plays on youtube.com itself, so videos that refuse embedding are fine there
    if (info.error && body.direct && !isBili(body.videoId)) info = { title: '' };
    if (info.error) return fail(400, info.error);
    if (!info.title) info.title = cleanText(body.title, 120);
    if (info.videoId) body.videoId = info.videoId;
  }

  let grantedKey = null;

  const { data, result } = await mutate(room, (d) => {
    const now = Date.now();
    grantedKey = null;

    // A tab may only speak for its cid if it holds the same secret as before
    const known = cid ? d.members[cid] : null;
    if (known && known.sec && secHash && known.sec !== secHash) {
      return { error: 'Sesi bentrok dengan tab lain, muat ulang halaman', status: 403 };
    }

    const keyMatches = !!(d.host && hostKey && hostKey === d.host.key);
    // The host is recognised by its tab (cid + private secret) as well as by the key, so a
    // lost key (or a hand-over whose reply went missing) never locks the host out.
    const hostSec = d.host ? d.host.sec || (d.members[d.host.cid] && d.members[d.host.cid].sec) || '' : '';
    const sameTab = !!(d.host && cid && d.host.cid === cid && secHash && hostSec && hostSec === secHash);
    let isHost = keyMatches || sameTab;
    const keyRejected = !!(hostKey && !keyMatches);
    delete d.pendingHost; // legacy one-shot hand-over, no longer needed

    if (HOST_ONLY.has(action) && !isHost) {
      return { error: d.host ? `Hanya host (${d.host.name}) yang bisa mengatur video` : 'Hanya host yang bisa mengatur video', status: 403 };
    }

    if (isHost) {
      d.host.seen = now;
      d.host.cid = cid;
      d.host.name = name;
      if (secHash) d.host.sec = secHash;
      grantedKey = d.host.key; // always hand the current key back to the host
    } else if (action === 'hello' && (!d.host || now - d.host.seen > HOST_TIMEOUT_MS)) {
      // First person in the room (or replacement for an absent host) becomes host
      const previous = d.host ? d.host.name : null;
      grantedKey = newId(16);
      d.host = { key: grantedKey, cid, name, seen: now, sec: secHash };
      isHost = true;
      if (previous) pushChat(d, { cid: '', name, text: `${name} sekarang jadi host (host sebelumnya tidak aktif)`, sys: true });
    }

    const item = currentItem(d);

    switch (action) {
      case 'hello':
        break;

      case 'leave':
        if (cid) delete d.members[cid];
        break;

      case 'chat': {
        const text = cleanText(body.text, 300);
        if (!text) return { error: 'Pesan kosong' };
        const mid = cleanText(body.mid, 24);
        // A retried send must not post the same message twice
        if (mid && d.chat.some(c => c.mid === mid && c.cid === cid)) break;
        pushChat(d, { cid, name, text, mid });
        if (d.members[cid]) d.members[cid].typing = 0;
        break;
      }

      case 'typing':
        break; // handled below with the member record

      case 'react':
      case 'sound': {
        const item = { cid, name };
        if (action === 'react') {
          const emoji = String(body.emoji || '');
          if (!REACTIONS.includes(emoji)) return { error: 'Reaksi tidak dikenal' };
          item.emoji = emoji;
        } else {
          const sound = String(body.sound || '');
          if (!SOUNDS.includes(sound)) return { error: 'Suara tidak dikenal' };
          if (known && known.lastSound && now - known.lastSound < SOUND_COOLDOWN_MS) {
            return { error: 'Sabar, tunggu sebentar sebelum memutar suara lagi', status: 429 };
          }
          item.sound = sound;
        }
        d.reacts = d.reacts || [];
        const last = d.reacts.length ? d.reacts[d.reacts.length - 1].t : 0;
        d.reacts.push({ t: Math.max(now, last + 1), ...item });
        if (d.reacts.length > MAX_REACTS) d.reacts.splice(0, d.reacts.length - MAX_REACTS);
        break;
      }

      case 'add': {
        if (d.playlist.length >= MAX_PLAYLIST) return { error: 'Antrean penuh (maks 50 video)' };
        d.playlist.push({ id: newId(6), videoId: body.videoId, title: info.title, thumb: info.thumb || '', by: name });
        pushChat(d, { cid: '', name, text: `${name} menambahkan ke antrean: ${info.title || (isBili(body.videoId) ? 'Video Bilibili' : body.videoId)}`, sys: true });
        if (!item) setCurrent(d, d.playlist.length - 1, isHost, 0, name);
        else d.v++; // queue changed: clients must refresh their list
        break;
      }

      case 'load': {
        if (d.playlist.length >= MAX_PLAYLIST) return { error: 'Antrean penuh (maks 50 video)' };
        const at = item ? d.index + 1 : d.playlist.length;
        d.playlist.splice(at, 0, { id: newId(6), videoId: body.videoId, title: info.title, thumb: info.thumb || '', by: name });
        setCurrent(d, at, true, body.pos, name);
        pushChat(d, { cid: '', name, text: `${name} memutar: ${info.title || (isBili(body.videoId) ? 'Video Bilibili' : body.videoId)}`, sys: true });
        break;
      }

      case 'play':
      case 'pause':
      case 'seek': {
        if (!item) return { error: 'Belum ada video yang diputar' };
        d.state.pos = clampPos(body.pos);
        d.state.at = now;
        if (action === 'play') d.state.playing = true;
        if (action === 'pause') d.state.playing = false;
        d.state.by = name;
        d.v++;
        break;
      }

      case 'next':
      case 'prev': {
        const target = d.index + (action === 'next' ? 1 : -1);
        if (target < 0) return { error: 'Ini video pertama' };
        if (target >= d.playlist.length) {
          if (body.auto && item) {
            // Playlist finished: stop at the end of the last video
            d.state = { playing: false, pos: clampPos(body.pos), at: now, by: name };
            d.v++;
            break;
          }
          return { error: 'Ini video terakhir di antrean' };
        }
        setCurrent(d, target, true, 0, name);
        break;
      }

      case 'jump': {
        const target = Number(body.index);
        if (!Number.isInteger(target) || target < 0 || target >= d.playlist.length) return { error: 'Video tidak ada di antrean' };
        setCurrent(d, target, true, 0, name);
        break;
      }

      case 'remove': {
        const i = d.playlist.findIndex(p => p.id === body.itemId);
        if (i === -1) return { error: 'Video tidak ada di antrean' };
        d.playlist.splice(i, 1);
        if (i < d.index) {
          d.index--;
        } else if (i === d.index) {
          const next = Math.min(i, d.playlist.length - 1);
          setCurrent(d, next, next >= 0 && d.state.playing, 0, name);
        }
        d.v++;
        break;
      }

      case 'transfer': {
        const target = cleanText(body.targetCid, 40);
        const tm = target ? d.members[target] : null;
        if (!tm || target === cid) return { error: 'Pilih member lain yang sedang online' };
        if (now - tm.seen > MEMBER_ACTIVE_MS) return { error: `${tm.name} sedang offline` };
        // The new host's tab is recognised by its own secret right away; it gets the key on its next request
        d.host = { key: newId(16), cid: target, name: tm.name, seen: now, sec: tm.sec || '' };
        grantedKey = null; // the old host must not receive the new key
        d.v++;
        pushChat(d, { cid: '', name, text: `${name} menyerahkan host ke ${tm.name}`, sys: true });
        if (cid) d.members[cid] = { name, seen: now, sec: secHash || (known && known.sec) || '' };
        return { isHost: false, keyRejected: true };
      }

      case 'restore': {
        // Host comes back to an empty/expired room: rebuild from their browser's saved copy
        if (d.playlist.length) return { error: 'Room masih punya antrean' };
        const list = Array.isArray(body.playlist) ? body.playlist : [];
        d.playlist = list
          .filter(p => p && validVideoId(p.videoId))
          .slice(0, MAX_PLAYLIST)
          .map(p => ({ id: newId(6), videoId: p.videoId, title: cleanText(p.title, 120), thumb: cleanThumb(p.thumb), by: cleanText(p.by, 24) || name }));
        if (!d.playlist.length) return { error: 'Tidak ada yang bisa dipulihkan' };
        const idx = Math.max(0, Math.min(Number(body.index) || 0, d.playlist.length - 1));
        setCurrent(d, idx, !!body.playing, body.pos, name);
        pushChat(d, { cid: '', name, text: `${name} melanjutkan tontonan terakhir`, sys: true });
        break;
      }

      default:
        return { error: 'action tidak dikenal' };
    }

    if (cid && action !== 'leave') {
      const prevTyping = known && action !== 'chat' ? known.typing || 0 : 0;
      d.members[cid] = {
        name,
        seen: now,
        sec: secHash || (known && known.sec) || '',
        typing: action === 'typing' ? now : prevTyping,
        lastSound: action === 'sound' ? now : (known && known.lastSound) || 0
      };
    }
    for (const [id, m] of Object.entries(d.members)) {
      if (now - m.seen > MEMBER_PRUNE_MS) delete d.members[id];
    }
    return { isHost, keyRejected: !isHost && keyRejected };
  });

  if (result.error) return fail(result.status || 400, result.error);

  const extra = { isHost: result.isHost, keyRejected: !!result.keyRejected };
  if (grantedKey && result.isHost) extra.hostKey = grantedKey;
  return { status: 200, body: snapshot(room, data, since, extra, rsince) };
}

module.exports = { handleWatch, storageMode };
