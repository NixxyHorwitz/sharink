// api/_watch.js - Shared "Watch YouTube Together" room logic.
// Used by server.js (Node / Vercel server entry) and api/watch.js (Vercel function).
// Storage: Upstash Redis REST when configured, otherwise in-memory (per instance).

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

const ROOM_TTL_SEC = 6 * 60 * 60;   // room disappears after 6h of inactivity
const MEMBER_ACTIVE_MS = 20000;     // member counts as online if seen in last 20s
const MEMBER_PRUNE_MS = 60000;
const MAX_CHAT = 60;
const MAX_POS = 12 * 60 * 60;

if (!global._sharink_watch) global._sharink_watch = new Map();
const mem = global._sharink_watch;

function storageMode() {
  return UPSTASH_URL && UPSTASH_TOKEN ? 'upstash' : 'memory';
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

function emptyRoom() {
  const now = Date.now();
  return {
    epoch: now,
    v: 0,
    state: { videoId: null, playing: false, pos: 0, at: now, by: '' },
    members: {},
    chat: [],
    updated: now
  };
}

async function loadRoom(room) {
  const key = `sharink:watch:${room}`;
  if (storageMode() === 'upstash') {
    try {
      const res = await fetch(`${UPSTASH_URL}/get/${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
      });
      const j = await res.json();
      if (j && typeof j.result === 'string') return JSON.parse(j.result);
      return null;
    } catch (e) {
      console.error('watch: upstash load error', e);
    }
  }
  const r = mem.get(room);
  if (r && Date.now() - r.updated > ROOM_TTL_SEC * 1000) {
    mem.delete(room);
    return null;
  }
  return r || null;
}

async function saveRoom(room, data) {
  const key = `sharink:watch:${room}`;
  if (storageMode() === 'upstash') {
    try {
      await fetch(UPSTASH_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(['SET', key, JSON.stringify(data), 'EX', ROOM_TTL_SEC])
      });
      return;
    } catch (e) {
      console.error('watch: upstash save error', e);
    }
  }
  mem.set(room, data);
  if (mem.size > 300) {
    // drop the least recently updated rooms
    const sorted = [...mem.entries()].sort((a, b) => a[1].updated - b[1].updated);
    for (let i = 0; i < sorted.length - 300; i++) mem.delete(sorted[i][0]);
  }
}

function snapshot(room, data, since) {
  const now = Date.now();
  const members = Object.entries(data.members || {})
    .filter(([, m]) => now - m.seen < MEMBER_ACTIVE_MS)
    .map(([cid, m]) => ({ cid, name: m.name }));
  const chat = (data.chat || []).filter(c => c.t > since);
  return {
    success: true,
    room,
    epoch: data.epoch,
    v: data.v,
    state: data.state,
    members,
    chat,
    serverTime: now,
    storage: storageMode()
  };
}

function pushChat(data, item) {
  const last = data.chat.length ? data.chat[data.chat.length - 1].t : 0;
  const t = Math.max(Date.now(), last + 1);
  data.chat.push({ id: t.toString(36) + Math.random().toString(36).slice(2, 6), t, ...item });
  if (data.chat.length > MAX_CHAT) data.chat.splice(0, data.chat.length - MAX_CHAT);
}

function fail(status, error) {
  return { status, body: { success: false, error } };
}

// handleWatch({ method, query, body }) -> { status, body }
async function handleWatch({ method, query = {}, body = {} }) {
  if (method === 'GET') {
    const room = cleanRoom(query.room);
    if (!room) return fail(400, 'room wajib diisi');
    const data = (await loadRoom(room)) || emptyRoom();
    return { status: 200, body: snapshot(room, data, Number(query.since) || 0) };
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

  const data = (await loadRoom(room)) || emptyRoom();
  const now = Date.now();
  data.members = data.members || {};
  data.chat = data.chat || [];

  switch (action) {
    case 'hello':
      break;

    case 'leave':
      if (cid) delete data.members[cid];
      break;

    case 'load': {
      const videoId = String(body.videoId || '');
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return fail(400, 'ID video YouTube tidak valid');
      data.state = { videoId, playing: true, pos: clampPos(body.pos), at: now, by: name };
      data.v++;
      pushChat(data, { cid: '', name, text: `${name} memutar video baru 🎬`, sys: true });
      break;
    }

    case 'play':
    case 'pause':
    case 'seek': {
      if (!data.state || !data.state.videoId) return fail(400, 'Belum ada video yang diputar');
      data.state.pos = clampPos(body.pos);
      data.state.at = now;
      if (action === 'play') data.state.playing = true;
      if (action === 'pause') data.state.playing = false;
      data.state.by = name;
      data.v++;
      break;
    }

    case 'chat': {
      const text = cleanText(body.text, 300);
      if (!text) return fail(400, 'Pesan kosong');
      pushChat(data, { cid, name, text });
      break;
    }

    default:
      return fail(400, 'action tidak dikenal');
  }

  if (cid && action !== 'leave') data.members[cid] = { name, seen: now };
  for (const [id, m] of Object.entries(data.members)) {
    if (now - m.seen > MEMBER_PRUNE_MS) delete data.members[id];
  }
  data.updated = now;
  await saveRoom(room, data);

  return { status: 200, body: snapshot(room, data, Number(body.since) || 0) };
}

module.exports = { handleWatch, storageMode };
