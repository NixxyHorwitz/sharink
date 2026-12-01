// watch.js - Nonton YouTube Bareng (sync via HTTP polling to /api/watch)
(() => {
  const API = '/api/watch';
  const POLL_MS = 1000;
  const HELLO_MS = 8000;
  const TICK_MS = 500;

  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  };

  // ---------- Identity (per tab, so two tabs count as two viewers) ----------
  let cid = '';
  try { cid = sessionStorage.getItem('sharink_watch_cid') || ''; } catch (e) { /* ignore */ }
  if (!cid) {
    cid = 'w_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try { sessionStorage.setItem('sharink_watch_cid', cid); } catch (e) { /* ignore */ }
  }

  // ---------- State ----------
  let name = '';
  let room = null;
  let player = null;
  let playerReady = false;
  let ytApiLoading = false;

  let remote = null;          // { videoId, playing, pos, at, by }
  let epoch = null;
  let version = -1;
  let clockOffset = 0;        // serverTime - Date.now()
  let bestRtt = Infinity;
  let suppressUntil = 0;      // ignore player events we caused ourselves
  let localIntentUntil = 0;   // don't apply remote state while a local action settles
  let lastTick = null;
  let lastChatT = 0;
  let chatHasItems = false;
  let pollBusy = false;
  let pollTimer = null;
  let helloTimer = null;
  let tickTimer = null;
  let autoplayTimer = null;
  let warnedStorage = false;

  // ---------- Helpers ----------
  const serverNow = () => Date.now() + clockOffset;
  const nowMs = () => performance.now();
  const suppress = (ms) => { suppressUntil = Math.max(suppressUntil, nowMs() + ms); };
  const isSuppressed = () => nowMs() < suppressUntil;

  function expectedPos(s) {
    if (!s || !s.videoId) return 0;
    const elapsed = s.playing ? Math.max(0, (serverNow() - s.at) / 1000) : 0;
    return s.pos + elapsed;
  }

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function setStatus(online, text) {
    $('statusPill').classList.toggle('connected', online);
    $('statusText').textContent = text;
  }

  function parseVideoId(raw) {
    const s = String(raw || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    try {
      const u = new URL(s.includes('://') ? s : 'https://' + s);
      const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
      if (host === 'youtu.be') return valid(u.pathname.split('/')[1]);
      if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        if (u.searchParams.get('v')) return valid(u.searchParams.get('v'));
        const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
        if (m) return m[1];
      }
    } catch (e) { /* not a URL */ }
    return null;
    function valid(id) { return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null; }
  }

  function parseStartTime(raw) {
    try {
      const u = new URL(String(raw).includes('://') ? raw : 'https://' + raw);
      const t = u.searchParams.get('t') || u.searchParams.get('start');
      if (!t) return 0;
      if (/^\d+$/.test(t)) return Number(t);
      const m = t.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/);
      return m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
    } catch (e) { return 0; }
  }

  function randomRoom() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 4; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return 'NONTON-' + s;
  }

  function cleanRoomCode(raw) {
    return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  }

  // ---------- Network ----------
  async function api(method, payload) {
    const t0 = Date.now();
    let res;
    if (method === 'GET') {
      res = await fetch(`${API}?room=${encodeURIComponent(room)}&since=${lastChatT}&_=${t0}`, { cache: 'no-store' });
    } else {
      res = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room, cid, name, since: lastChatT, ...payload })
      });
    }
    const t1 = Date.now();
    let data;
    try { data = await res.json(); } catch (e) { throw new Error('Server tidak merespons dengan benar'); }
    if (!res.ok || !data.success) throw new Error(data.error || 'Gagal terhubung');

    // Clock sync: keep the sample with the lowest round-trip time (slowly forgetting old ones)
    const rtt = t1 - t0;
    bestRtt *= 1.02;
    if (data.serverTime && rtt <= bestRtt) {
      bestRtt = rtt;
      clockOffset = data.serverTime - (t0 + t1) / 2;
    }
    return data;
  }

  function handleSnapshot(data) {
    if (!data || data.room !== room) return;
    setStatus(true, data.members.length > 1 ? `${data.members.length} orang nonton` : 'Terhubung');
    renderMembers(data.members);
    renderChat(data.chat);

    if (data.storage === 'memory' && !warnedStorage && location.hostname.endsWith('vercel.app')) {
      warnedStorage = true;
      $('storageWarning').hidden = false;
    }

    const isNewer = data.epoch !== epoch || data.v > version;
    if (isNewer) {
      epoch = data.epoch;
      version = data.v;
      const prevId = remote && remote.videoId;
      remote = data.state;
      if (remote && remote.videoId && remote.videoId !== prevId && remote.by && remote.by !== name) {
        toast(`${remote.by} memutar video baru 🎬`);
      }
      renderNowPlaying();
      applyRemote();
    } else {
      applyRemote(); // drift check only
    }
  }

  async function poll() {
    if (!room || pollBusy) return;
    pollBusy = true;
    try {
      handleSnapshot(await api('GET'));
    } catch (e) {
      setStatus(false, 'Koneksi terputus…');
    } finally {
      pollBusy = false;
    }
  }

  async function send(action, extra = {}) {
    try {
      handleSnapshot(await api('POST', { action, ...extra }));
      return true;
    } catch (e) {
      toast('❌ ' + e.message);
      return false;
    }
  }

  // Local player action -> optimistic update + tell the room
  function pushLocal(playing, pos) {
    if (!remote || !remote.videoId) return;
    remote = { ...remote, playing, pos, at: serverNow(), by: name };
    renderNowPlaying();
    send(playing ? 'play' : 'pause', { pos });
  }

  // ---------- YouTube player ----------
  function loadYouTubeApi() {
    if (window.YT && window.YT.Player) { createPlayer(); return; }
    if (ytApiLoading) return;
    ytApiLoading = true;
    window.onYouTubeIframeAPIReady = createPlayer;
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => toast('❌ Gagal memuat pemutar YouTube');
    document.head.appendChild(s);
  }

  function createPlayer() {
    if (player) return;
    player = new YT.Player('player', {
      width: '100%',
      height: '100%',
      playerVars: { playsinline: 1, rel: 0, modestbranding: 1, origin: location.origin },
      events: {
        onReady: () => {
          playerReady = true;
          applyRemote();
        },
        onStateChange: onPlayerStateChange,
        onError: (e) => {
          const msgs = { 2: 'ID video tidak valid', 5: 'Video tidak bisa diputar di HTML5', 100: 'Video tidak ditemukan / privat', 101: 'Pemilik video melarang diputar di situs lain', 150: 'Pemilik video melarang diputar di situs lain' };
          toast('⚠️ ' + (msgs[e.data] || 'Video gagal diputar'));
        }
      }
    });
  }

  function currentVideoId() {
    try {
      const d = player.getVideoData();
      return d && d.video_id ? d.video_id : null;
    } catch (e) { return null; }
  }

  function applyRemote() {
    if (!playerReady || !player) return;
    if (nowMs() < localIntentUntil) return;
    const s = remote;
    const hasVideo = !!(s && s.videoId);
    $('placeholder').hidden = hasVideo;
    if (!hasVideo) return;

    const exp = expectedPos(s);
    if (currentVideoId() !== s.videoId) {
      suppress(3000);
      if (s.playing) {
        player.loadVideoById({ videoId: s.videoId, startSeconds: exp });
        scheduleAutoplayCheck();
      } else {
        player.cueVideoById({ videoId: s.videoId, startSeconds: exp });
      }
      lastTick = null;
      return;
    }

    // A user seek that happened since the last tick wins over the room state
    if (detectLocalSeek()) return;

    const st = player.getPlayerState();
    const cur = player.getCurrentTime() || 0;
    const localPlaying = st === YT.PlayerState.PLAYING || st === YT.PlayerState.BUFFERING;

    if (s.playing && !localPlaying) {
      if (isSuppressed()) return;
      suppress(1500);
      if (Math.abs(cur - exp) > 0.5) player.seekTo(exp, true);
      player.playVideo();
      scheduleAutoplayCheck();
      lastTick = null;
    } else if (!s.playing && localPlaying) {
      if (isSuppressed()) return;
      suppress(900);
      player.pauseVideo();
      player.seekTo(exp, true);
      lastTick = null;
    } else if (s.playing && st === YT.PlayerState.PLAYING && Math.abs(cur - exp) > 1.5) {
      suppress(1500);
      player.seekTo(exp, true);
      lastTick = null;
    } else if (!s.playing && st === YT.PlayerState.PAUSED && Math.abs(cur - exp) > 0.6) {
      suppress(700);
      player.seekTo(exp, true); // stays paused because player is paused
      lastTick = null;
    }
  }

  function scheduleAutoplayCheck() {
    clearTimeout(autoplayTimer);
    autoplayTimer = setTimeout(() => {
      if (!remote || !remote.playing || !player) return;
      const st = player.getPlayerState();
      if (st !== YT.PlayerState.PLAYING && st !== YT.PlayerState.BUFFERING) {
        $('tapOverlay').hidden = false; // browser blocked autoplay
      }
    }, 2500);
  }

  function onPlayerStateChange(e) {
    const S = YT.PlayerState;
    if (e.data === S.PLAYING) $('tapOverlay').hidden = true;
    if (isSuppressed() || !remote || !remote.videoId) return;
    if (currentVideoId() !== remote.videoId) return;

    const cur = player.getCurrentTime() || 0;
    if (e.data === S.BUFFERING && !remote.playing) {
      // User pressed play (or seeked) on a paused room: wait for PLAYING/PAUSED
      localIntentUntil = nowMs() + 1500;
    } else if (e.data === S.PLAYING && !remote.playing) {
      localIntentUntil = 0;
      pushLocal(true, cur);
    } else if (e.data === S.PAUSED && remote.playing) {
      // Pause events also fire mid-seek; wait a moment to see if playback resumes.
      // Meanwhile stop polls from "un-pausing" what the user just did.
      localIntentUntil = nowMs() + 700;
      setTimeout(() => {
        if (!isSuppressed() && player.getPlayerState() === S.PAUSED && remote.playing) {
          pushLocal(false, player.getCurrentTime() || 0);
        }
      }, 350);
    } else if (e.data === S.ENDED && remote.playing) {
      pushLocal(false, cur);
    }
  }

  // Detect user seeking (time jumps that our own clock cannot explain).
  // Returns true when a local seek was found and pushed to the room.
  function detectLocalSeek() {
    if (!playerReady || !player || !remote || !remote.videoId) { lastTick = null; return false; }
    if (currentVideoId() !== remote.videoId) { lastTick = null; return false; }
    const S = YT.PlayerState;
    const st = player.getPlayerState();
    const cur = player.getCurrentTime() || 0;
    const t = nowMs();
    const active = (x) => x === S.PLAYING || x === S.PAUSED || x === S.BUFFERING;
    let pushed = false;

    if (lastTick && !isSuppressed() && active(st) && active(lastTick.st)) {
      const rate = player.getPlaybackRate ? player.getPlaybackRate() : 1;
      const advancing = lastTick.st === S.PLAYING;
      const expected = lastTick.cur + (advancing ? ((t - lastTick.t) / 1000) * rate : 0);
      // While buffering the clock may stall, so only a forward/backward jump counts there
      const tolerance = st === S.BUFFERING || lastTick.st === S.BUFFERING ? 2 : 1.2;
      if (Math.abs(cur - expected) > tolerance) {
        const playing = st === S.BUFFERING ? remote.playing : st === S.PLAYING;
        localIntentUntil = Math.max(localIntentUntil, nowMs() + 800);
        pushLocal(playing, cur);
        pushed = true;
      }
    }
    lastTick = { st, cur, t };
    return pushed;
  }

  function tick() {
    detectLocalSeek();
  }

  // ---------- Rendering ----------
  function renderMembers(members) {
    const box = $('membersList');
    box.textContent = '';
    members
      .slice()
      .sort((a, b) => (a.cid === cid ? -1 : b.cid === cid ? 1 : a.name.localeCompare(b.name)))
      .forEach((m) => {
        const chip = document.createElement('span');
        chip.className = 'member-chip' + (m.cid === cid ? ' me' : '');
        chip.textContent = m.cid === cid ? `${m.name} (kamu)` : m.name;
        box.appendChild(chip);
      });
  }

  function renderChat(items) {
    if (!items || !items.length) return;
    const list = $('chatList');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    if (!chatHasItems) { list.textContent = ''; chatHasItems = true; }

    items.forEach((c) => {
      if (c.t <= lastChatT) return;
      lastChatT = c.t;
      const el = document.createElement('div');
      if (c.sys) {
        el.className = 'chat-sys';
        el.textContent = c.text;
      } else {
        const mine = c.cid === cid;
        el.className = 'chat-msg' + (mine ? ' mine' : '');
        if (!mine) {
          const n = document.createElement('span');
          n.className = 'chat-name';
          n.textContent = c.name;
          el.appendChild(n);
        }
        el.appendChild(document.createTextNode(c.text));
      }
      list.appendChild(el);
    });

    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function renderNowPlaying() {
    const el = $('nowPlaying');
    if (!remote || !remote.videoId) { el.textContent = ''; return; }
    const who = remote.by ? (remote.by === name ? 'kamu' : remote.by) : '';
    const verb = remote.playing ? '▶ Diputar' : '⏸ Dijeda';
    el.textContent = who ? `${verb} oleh ${who}` : verb;
  }

  // ---------- Join / leave ----------
  async function join() {
    const n = $('nameInput').value.trim().slice(0, 24);
    const r = cleanRoomCode($('roomInput').value);
    $('joinError').textContent = '';
    if (!n) { $('joinError').textContent = 'Isi nama kamu dulu ya.'; $('nameInput').focus(); return; }
    if (!r) { $('joinError').textContent = 'Kode room belum diisi.'; $('roomInput').focus(); return; }

    name = n;
    room = r;
    store.set('sharink_watch_name', name);
    store.set('sharink_watch_room', room);

    const url = new URL(location.href);
    url.searchParams.set('room', room);
    history.replaceState(null, '', url);

    $('btnJoin').disabled = true;
    setStatus(false, 'Menghubungkan…');
    try {
      handleSnapshot(await api('POST', { action: 'hello' }));
    } catch (e) {
      $('btnJoin').disabled = false;
      $('joinError').textContent = '❌ ' + e.message;
      setStatus(false, 'Gagal terhubung');
      room = null;
      return;
    }

    $('joinScreen').hidden = true;
    $('watchScreen').hidden = false;
    $('roomCode').textContent = room;
    $('btnJoin').disabled = false;
    loadYouTubeApi();

    pollTimer = setInterval(poll, POLL_MS);
    helloTimer = setInterval(() => send('hello'), HELLO_MS);
    tickTimer = setInterval(tick, TICK_MS);
  }

  function sendLeaveBeacon() {
    if (!room) return;
    const body = JSON.stringify({ room, cid, name, action: 'leave' });
    try {
      navigator.sendBeacon(API, new Blob([body], { type: 'application/json' }));
    } catch (e) { /* ignore */ }
  }

  function leave() {
    sendLeaveBeacon();
    location.href = location.pathname; // back to join screen without ?room
  }

  // ---------- UI wiring ----------
  function init() {
    const params = new URLSearchParams(location.search);
    const roomFromUrl = cleanRoomCode(params.get('room'));
    $('nameInput').value = store.get('sharink_watch_name', '');
    $('roomInput').value = roomFromUrl || store.get('sharink_watch_room', '') || store.get('sharink_pair_code', 'FAHRI-JIHAN');
    ($('nameInput').value ? $('btnJoin') : $('nameInput')).focus();

    $('btnRandomRoom').addEventListener('click', () => { $('roomInput').value = randomRoom(); });
    $('btnJoin').addEventListener('click', join);
    [$('nameInput'), $('roomInput')].forEach((el) => el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') join();
    }));

    $('loadForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = $('videoInput').value;
      const id = parseVideoId(raw);
      if (!id) { toast('⚠️ Link YouTube tidak dikenali'); return; }
      const ok = await send('load', { videoId: id, pos: parseStartTime(raw) });
      if (ok) {
        $('videoInput').value = '';
        $('tapOverlay').hidden = true;
      }
    });

    $('chatForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = $('chatInput').value.trim();
      if (!text) return;
      $('chatInput').value = '';
      const ok = await send('chat', { text });
      if (!ok) $('chatInput').value = text;
    });

    $('tapOverlay').addEventListener('click', () => {
      $('tapOverlay').hidden = true;
      if (!player || !remote) return;
      suppress(1500);
      player.seekTo(expectedPos(remote), true);
      player.playVideo();
    });

    $('btnInvite').addEventListener('click', async () => {
      const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(room)}`;
      if (navigator.share && /Android|iPhone|iPad/i.test(navigator.userAgent)) {
        try { await navigator.share({ title: 'Nonton bareng yuk!', text: `Gabung room ${room} 🍿`, url: link }); return; } catch (e) { /* fall through to copy */ }
      }
      try {
        await navigator.clipboard.writeText(link);
        toast('🔗 Link undangan disalin!');
      } catch (e) {
        prompt('Salin link undangan ini:', link);
      }
    });

    $('btnLeave').addEventListener('click', leave);
    window.addEventListener('pagehide', sendLeaveBeacon);

    // Catch up immediately when coming back to the tab
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') poll();
    });
  }

  init();
})();
