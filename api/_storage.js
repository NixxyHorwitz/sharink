// api/_storage.js - where sent links are kept (used by server.js and api/send.js, api/poll.js)
// Upstash Redis REST when configured, so every server instance sees the same links;
// otherwise in memory (fine for one local server).

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const shared = !!(UPSTASH_URL && UPSTASH_TOKEN);

const MAX_LINKS = 30;
const KEEP_SEC = 3 * 24 * 60 * 60;

// Every open extension polls every 3 seconds. Asking Redis each time would burn through the
// free quota within days, so each instance reuses its last read for a moment. A link sent
// through this instance shows up at once; through another one, after at most this long.
const CACHE_MS = 15000;

// Pollers ask for "newer than <lastTimestamp>". That has to reach back further than the cache,
// or a link saved while we were answering from it would be skipped for good. Receivers
// recognise links they already have by id.
const OVERLAP_MS = 2 * CACHE_MS;

if (!global._sharink_store) global._sharink_store = new Map();
const mem = global._sharink_store;   // code -> links (no Redis)
const cache = new Map();             // code -> { links, at } (with Redis)

const cleanCode = (code) => String(code || '').trim().toUpperCase().slice(0, 64);

async function redis(commands) {
  const res = await fetch(`${UPSTASH_URL}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(5000)
  });
  const out = await res.json();
  const bad = Array.isArray(out) ? out.find(r => r.error) : out;
  if (!res.ok || bad) throw new Error('Penyimpanan link gagal: ' + ((bad && bad.error) || res.status));
  return out.map(r => r.result);
}

// Throws when the link could not be stored, so the sender never sees a false "sent"
async function saveLink(pairCode, link) {
  const code = cleanCode(pairCode);
  if (shared) {
    const key = `sharink:${code}`;
    await redis([
      ['LPUSH', key, JSON.stringify(link)],
      ['LTRIM', key, 0, MAX_LINKS - 1],
      ['EXPIRE', key, KEEP_SEC]
    ]);
    cache.delete(code);
    return;
  }
  mem.set(code, [link, ...(mem.get(code) || [])].slice(0, MAX_LINKS));
}

async function getLinks(pairCode, since = 0) {
  const code = cleanCode(pairCode);
  let links;
  if (shared) {
    const hit = cache.get(code);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      links = hit.links;
    } else {
      const [rows] = await redis([['LRANGE', `sharink:${code}`, 0, MAX_LINKS - 1]]);
      links = (rows || []).map(r => (typeof r === 'string' ? JSON.parse(r) : r));
      cache.set(code, { links, at: Date.now() });
      if (cache.size > 500) cache.delete(cache.keys().next().value);
    }
  } else {
    links = mem.get(code) || [];
  }
  return since > 0 ? links.filter(l => l.timestamp > since) : links;
}

const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

// Pictures are optional extras: anything that is not a normal https address is dropped
const picture = (v) => {
  const u = String(v == null ? '' : v).trim();
  return u.length <= 1000 && /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : undefined;
};

function makeLink({ id, url, title, sender, senderId, icon, image, desc }, fallbackSender) {
  const u = text(url, 4000);
  return {
    id: text(id, 80) || `link_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    url: u,
    title: text(title, 500) || u,
    desc: text(desc, 200) || undefined,
    icon: picture(icon),
    image: picture(image),
    sender: text(sender, 60) || fallbackSender,
    senderId: text(senderId, 80),
    timestamp: Date.now()
  };
}

async function pollLinks(pairCode, since, excludeSender) {
  const asked = Date.now();
  const links = (await getLinks(pairCode, Number(since) || 0))
    .filter(l => !excludeSender || !l.senderId || l.senderId !== excludeSender);
  return { success: true, links, lastTimestamp: asked - OVERLAP_MS };
}

module.exports = { saveLink, getLinks, makeLink, pollLinks };
