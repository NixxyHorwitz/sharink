// watch.js - Nonton YouTube Bareng (sync via HTTP polling to /api/watch)
// The host (room creator) controls play / pause / seek / prev / next; members follow.
(() => {
  const API = '/api/watch';
  const POLL_MS = 1000;
  const HELLO_MS = 8000;
  const TICK_MS = 500;
  const SAVE_MS = 2000;

  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };

  // ---------- Identity (per tab, so two tabs count as two viewers) ----------
  let cid = '';
  try { cid = sessionStorage.getItem('sharink_watch_cid') || ''; } catch (e) { /* ignore */ }
  if (!cid) {
    cid = 'w_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try { sessionStorage.setItem('sharink_watch_cid', cid); } catch (e) { /* ignore */ }
  }
  // Private per-tab secret (never shown to others) that backs up our cid
  let secret = '';
  try { secret = sessionStorage.getItem('sharink_watch_secret') || ''; } catch (e) { /* ignore */ }
  if (!secret) {
    const buf = new Uint8Array(16);
    (window.crypto || {}).getRandomValues ? crypto.getRandomValues(buf) : buf.forEach((_, i) => { buf[i] = Math.random() * 256; });
    secret = [...buf].map(b => b.toString(16).padStart(2, '0')).join('');
    try { sessionStorage.setItem('sharink_watch_secret', secret); } catch (e) { /* ignore */ }
  }

  // ---------- State ----------
  let name = '';
  let room = null;
  let hostKey = '';
  let isHost = false;
  let hostInfo = null;

  let player = null;
  let playerReady = false;
  let ytApiLoading = false;
  let loadedItemId = null;    // which queue item the player currently holds (tracked by us)

  let remote = null;          // { itemId, videoId, title, playing, pos, at, by }
  let playlist = [];
  let currentIndex = -1;
  let epoch = null;
  let version = -1;
  let clockOffset = 0;
  let bestRtt = Infinity;
  let suppressUntil = 0;      // ignore player events we caused ourselves
  let localIntentUntil = 0;   // host: don't apply room state while a local action settles
  let lastTick = null;
  let lastChatT = 0;
  let chatHasItems = false;
  let pollBusy = false;
  let autoplayTimer = null;
  let syncTimer = null;
  let warnedStorage = false;
  let lastMemberNag = 0;
  let restoreTried = false;
  let restorePending = false;
  let lastRev = -1;
  let claimingHost = false;
  let lastMembers = [];

  // ---------- Helpers ----------
  const serverNow = () => Date.now() + clockOffset;
  const nowMs = () => performance.now();
  const suppress = (ms) => { suppressUntil = Math.max(suppressUntil, nowMs() + ms); };
  const isSuppressed = () => nowMs() < suppressUntil;
  const hostKeyStorage = () => `sharink_watch_hostkey_${room}`;
  const lastStorage = () => `sharink_watch_last_${room}`;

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
    toast._t = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function setStatus(online, text) {
    $('statusPill').classList.toggle('connected', online);
    $('statusText').textContent = text;
  }

  function flashSync() {
    const el = $('syncIndicator');
    el.classList.add('show');
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => el.classList.remove('show'), 1200);
  }

  function parseVideoId(raw) {
    const s = String(raw || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    const valid = (id) => (/^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null);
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

  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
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
        body: JSON.stringify({ room, cid, secret, name, hostKey, since: lastChatT, ...payload })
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

  function setHost(flag) {
    if (flag === isHost) return;
    isHost = flag;
    document.body.classList.toggle('is-member', !isHost);
    renderControls();
    renderQueue();
    renderMembers();
  }

  // forgetKey: the server confirmed our key is no longer valid, so remove the saved copy too.
  // (Without it, e.g. another tab of ours took over, the saved key stays for the next refresh.)
  function dropHost(message, forgetKey) {
    if (forgetKey && hostKey && store.get(hostKeyStorage(), '') === hostKey) store.del(hostKeyStorage());
    hostKey = '';
    if (isHost && message) toast(message);
    setHost(false);
  }

  function handleSnapshot(data) {
    if (!data || data.room !== room) return;

    // A host key must never be lost, even if this response turns out to be stale
    if (data.hostKey) {
      hostKey = data.hostKey;
      store.set(hostKeyStorage(), hostKey);
      setHost(true);
      toast('👑 Kamu host room ini. Kamu yang atur play, pause, prev & next.');
    }

    // Responses can arrive out of order: never let an older room state win
    if (data.exists && data.epoch === epoch && data.rev < lastRev) return;
    if (data.exists) lastRev = data.epoch === epoch ? Math.max(lastRev, data.rev) : data.rev;

    hostInfo = data.host;
    if (typeof data.isHost === 'boolean') {
      if (data.isHost) setHost(true);
      else if (isHost) dropHost(hostInfo ? `👑 Host sekarang ${hostInfo.name}` : 'Kamu bukan host lagi', true);
    } else if (data.exists && hostInfo) {
      // Polls don't say who we are, but they do say who the host is
      if (isHost && hostInfo.cid !== cid) dropHost(`👑 Host sekarang ${hostInfo.name}`, false);
      else if (!isHost && hostInfo.cid === cid && !claimingHost) {
        // The host handed the room to us: pick up the key right away
        claimingHost = true;
        send('hello').finally(() => { claimingHost = false; });
      }
    }

    setStatus(true, data.members.length > 1 ? `${data.members.length} orang nonton` : 'Terhubung');
    renderMembers(data.members);
    renderChat(data.chat);

    if (data.storage === 'memory' && !warnedStorage && location.hostname.endsWith('vercel.app')) {
      warnedStorage = true;
      $('storageWarning').hidden = false;
    }

    // A room the server doesn't know (yet) must never wipe what is on screen
    if (!data.exists) {
      if (!remote) { $('placeholder').hidden = false; renderControls(); }
      return;
    }

    // The room was re-created empty (server lost it) while we are host: bring back our saved copy
    if (epoch && data.epoch !== epoch && isHost && !(data.playlist || []).length) {
      restoreTried = false;
      maybeRestore(data);
    }

    const isNewer = data.epoch !== epoch || data.v > version;
    if (isNewer) {
      epoch = data.epoch;
      version = data.v;
      const prevItem = remote && remote.itemId;
      remote = data.state;
      playlist = data.playlist || [];
      currentIndex = data.index;
      if (remote.itemId && prevItem && remote.itemId !== prevItem && remote.by && remote.by !== name) {
        toast(`🎬 ${remote.title || 'Video baru'}`);
      }
      renderQueue();
    }
    renderControls();
    applyRemote();
  }

  async function poll() {
    if (!room || pollBusy) return;
    pollBusy = true;
    try {
      handleSnapshot(await api('GET'));
    } catch (e) {
      setStatus(false, 'Koneksi terputus…'); // keep the player as it is
    } finally {
      pollBusy = false;
    }
  }

  async function send(action, extra = {}) {
    try {
      handleSnapshot(await api('POST', { action, ...extra }));
      return true;
    } catch (e) {
      toast('⚠️ ' + e.message);
      return false;
    }
  }

  // Host player action -> optimistic update + tell the room
  function pushLocal(playing, pos) {
    if (!isHost || !remote || !remote.videoId) return;
    remote = { ...remote, playing, pos, at: serverNow(), by: name };
    renderControls();
    saveLocal();
    send(playing ? 'play' : 'pause', { pos });
  }

  function nagMember() {
    if (Date.now() - lastMemberNag < 4000) return;
    lastMemberNag = Date.now();
    toast(`👑 Video diatur oleh host${hostInfo ? ' (' + hostInfo.name + ')' : ''}`);
  }

  // ---------- Host: remember the last position in this browser ----------
  function localPosition() {
    if (!remote || !remote.videoId) return 0;
    try {
      if (playerReady && loadedItemId === remote.itemId) {
        const t = player.getCurrentTime();
        if (Number.isFinite(t) && t > 0) return t;
      }
    } catch (e) { /* ignore */ }
    return expectedPos(remote);
  }

  function saveLocal() {
    if (!isHost || !room || !remote || !remote.videoId) return;
    store.set(lastStorage(), JSON.stringify({
      playlist: playlist.map(p => ({ videoId: p.videoId, title: p.title, by: p.by })),
      index: currentIndex,
      itemId: remote.itemId,
      videoId: remote.videoId,
      pos: localPosition(),
      playing: !!remote.playing,
      savedAt: Date.now()
    }));
  }

  function readSaved() {
    try { return JSON.parse(store.get(lastStorage(), 'null')); } catch (e) { return null; }
  }

  // Host came back to a room that lost its state (expired / server reset): restore it
  async function maybeRestore(snap) {
    if (restoreTried || !isHost) return;
    restoreTried = true;
    const saved = readSaved();
    if (!saved || !Array.isArray(saved.playlist) || !saved.playlist.length) return;
    if (snap.exists && snap.playlist && snap.playlist.length) return; // room still has its state
    restorePending = true;
    const ok = await send('restore', {
      playlist: saved.playlist,
      index: saved.index,
      pos: saved.pos,
      playing: saved.playing
    });
    restorePending = false;
    if (ok) toast(`⏯ Lanjut dari ${fmtTime(saved.pos)}`);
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
          // The host skips a broken video automatically
          if (isHost && currentIndex + 1 < playlist.length) setTimeout(() => send('next', { auto: true }), 1500);
        }
      }
    });
  }

  function applyRemote() {
    if (!playerReady || !player) return;
    const s = remote;
    const hasVideo = !!(s && s.videoId);
    if (!hasVideo) {
      // Only show the empty screen when the room really has nothing queued
      if (!loadedItemId) $('placeholder').hidden = false;
      if (loadedItemId && s && !s.itemId && !restorePending) {
        loadedItemId = null;
        suppress(800);
        try { player.stopVideo(); } catch (e) { /* ignore */ }
        $('placeholder').hidden = false;
      }
      return;
    }
    $('placeholder').hidden = true;
    if (isHost && nowMs() < localIntentUntil) return;

    const exp = expectedPos(s);
    if (loadedItemId !== s.itemId) {
      loadedItemId = s.itemId;
      suppress(3000);
      flashSync();
      if (s.playing) {
        player.loadVideoById({ videoId: s.videoId, startSeconds: exp });
        scheduleAutoplayCheck();
      } else {
        player.cueVideoById({ videoId: s.videoId, startSeconds: exp });
      }
      lastTick = null;
      return;
    }

    // A host seek that happened since the last tick wins over the room state
    if (detectLocalSeek()) return;

    const S = YT.PlayerState;
    const st = player.getPlayerState();
    const cur = player.getCurrentTime() || 0;
    const localPlaying = st === S.PLAYING || st === S.BUFFERING;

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
    } else if (s.playing && st === S.PLAYING && Math.abs(cur - exp) > 1.5) {
      suppress(1500);
      flashSync();
      player.seekTo(exp, true);
      lastTick = null;
    } else if (!s.playing && st === S.PAUSED && Math.abs(cur - exp) > 0.6) {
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
    renderControls();
    if (isSuppressed() || !remote || !remote.videoId || loadedItemId !== remote.itemId) return;

    if (!isHost) {
      // Members can't drive playback: tell them, the next poll snaps them back
      if ((e.data === S.PAUSED && remote.playing) || (e.data === S.PLAYING && !remote.playing)) nagMember();
      return;
    }

    const cur = player.getCurrentTime() || 0;
    if (e.data === S.BUFFERING && !remote.playing) {
      localIntentUntil = nowMs() + 1500; // host pressed play (or seeked) on a paused room
    } else if (e.data === S.PLAYING && !remote.playing) {
      localIntentUntil = 0;
      pushLocal(true, cur);
    } else if (e.data === S.PAUSED && remote.playing) {
      // Pause events also fire mid-seek; wait a moment to see if playback resumes
      localIntentUntil = nowMs() + 700;
      setTimeout(() => {
        if (!isSuppressed() && player.getPlayerState() === S.PAUSED && remote.playing) {
          pushLocal(false, player.getCurrentTime() || 0);
        }
      }, 350);
    } else if (e.data === S.ENDED && remote.playing) {
      send('next', { auto: true, pos: cur });
    }
  }

  // Detect seeking (time jumps our own clock cannot explain). Host: push it. Member: tell them.
  function detectLocalSeek() {
    if (!playerReady || !player || !remote || !remote.videoId || loadedItemId !== remote.itemId) { lastTick = null; return false; }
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
      const tolerance = st === S.BUFFERING || lastTick.st === S.BUFFERING ? 2 : 1.2;
      if (Math.abs(cur - expected) > tolerance) {
        if (isHost) {
          const playing = st === S.BUFFERING ? remote.playing : st === S.PLAYING;
          localIntentUntil = Math.max(localIntentUntil, nowMs() + 800);
          pushLocal(playing, cur);
          pushed = true;
        } else {
          nagMember();
        }
      }
    }
    lastTick = { st, cur, t };
    return pushed;
  }

  // ---------- Rendering ----------
  function renderMembers(members) {
    if (members) lastMembers = members;
    const hostCid = hostInfo && hostInfo.cid;
    // Only rebuild when something visible changed, so taps on a chip are never lost mid-render
    const signature = JSON.stringify([lastMembers.map(m => m.cid + ':' + m.name), hostCid, isHost]);
    if (signature === renderMembers._sig) return;
    renderMembers._sig = signature;
    const box = $('membersList');
    box.textContent = '';
    lastMembers
      .slice()
      .sort((a, b) => (a.cid === hostCid ? -1 : b.cid === hostCid ? 1 : a.cid === cid ? -1 : b.cid === cid ? 1 : a.name.localeCompare(b.name)))
      .forEach((m) => {
        const label = (m.cid === hostCid ? '👑 ' : '') + m.name + (m.cid === cid ? ' (kamu)' : '');
        const canTransfer = isHost && m.cid !== cid && m.cid !== hostCid;
        const chip = document.createElement(canTransfer ? 'button' : 'span');
        chip.className = 'member-chip' + (m.cid === cid ? ' me' : '') + (canTransfer ? ' transferable' : '');
        chip.textContent = label;
        if (canTransfer) {
          chip.type = 'button';
          chip.title = `Jadikan ${m.name} host`;
          const hint = document.createElement('span');
          hint.className = 'chip-action';
          hint.textContent = '👑 Jadikan host';
          chip.appendChild(hint);
          chip.addEventListener('click', () => transferHost(m));
        }
        box.appendChild(chip);
      });
    $('membersHint').hidden = !(isHost && lastMembers.some(m => m.cid !== cid));
  }

  async function transferHost(member) {
    if (!isHost) return;
    if (!confirm(`Serahkan host ke ${member.name}?\n\nKamu tidak bisa mengatur video lagi kecuali ${member.name} menyerahkannya kembali.`)) return;
    const ok = await send('transfer', { targetCid: member.cid });
    if (ok) dropHost(`👑 Host diserahkan ke ${member.name}`, true);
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

  function renderControls() {
    const has = !!(remote && remote.videoId);
    $('nowTitle').textContent = has ? (remote.title || 'Video YouTube') : 'Belum ada video';

    let line = '';
    if (has) {
      const who = remote.by ? (remote.by === name ? 'kamu' : remote.by) : '';
      line = (remote.playing ? '▶ Diputar' : '⏸ Dijeda') + (who ? ` oleh ${who}` : '');
      if (playlist.length > 1) line += ` · ${currentIndex + 1}/${playlist.length}`;
    }
    $('nowPlaying').textContent = line;

    $('btnToggle').textContent = has && remote.playing ? '⏸' : '▶';
    $('btnPrev').disabled = !isHost || currentIndex <= 0;
    $('btnNext').disabled = !isHost || currentIndex < 0 || currentIndex >= playlist.length - 1;
    $('btnToggle').disabled = !isHost || !has;

    $('controlNote').textContent = isHost
      ? ''
      : `👑 Play, pause, prev & next diatur oleh host${hostInfo ? ': ' + hostInfo.name + (hostInfo.online ? '' : ' (sedang offline)') : ''}. Kamu tetap bisa menambah antrean & chat.`;
  }

  function renderQueue() {
    const list = $('queueList');
    list.textContent = '';
    $('queueCount').textContent = playlist.length ? `${playlist.length} video` : '';
    if (!playlist.length) {
      const li = document.createElement('li');
      li.className = 'queue-empty';
      li.textContent = 'Antrean kosong. Tempel link YouTube lalu klik + Antrean.';
      list.appendChild(li);
      return;
    }
    playlist.forEach((p, i) => {
      const li = document.createElement('li');
      li.className = 'queue-item' + (i === currentIndex ? ' current' : '') + (isHost && i !== currentIndex ? ' clickable' : '');
      const img = document.createElement('img');
      img.className = 'queue-thumb';
      img.loading = 'lazy';
      img.alt = '';
      img.src = `https://i.ytimg.com/vi/${p.videoId}/mqdefault.jpg`;
      const meta = document.createElement('div');
      meta.className = 'queue-meta';
      const title = document.createElement('div');
      title.className = 'queue-title';
      title.textContent = (i === currentIndex ? '▶ ' : `${i + 1}. `) + (p.title || p.videoId);
      const by = document.createElement('div');
      by.className = 'queue-by';
      by.textContent = `oleh ${p.by}`;
      meta.append(title, by);
      li.append(img, meta);
      if (isHost) {
        if (i !== currentIndex) {
          li.title = 'Putar video ini';
          li.addEventListener('click', () => send('jump', { index: i }));
        }
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'queue-remove';
        rm.title = 'Hapus dari antrean';
        rm.textContent = '✕';
        rm.addEventListener('click', (ev) => { ev.stopPropagation(); send('remove', { itemId: p.id }); });
        li.appendChild(rm);
      }
      list.appendChild(li);
    });
    const cur = list.querySelector('.current');
    if (cur) cur.scrollIntoView({ block: 'nearest' });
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
    hostKey = store.get(hostKeyStorage(), '');
    store.set('sharink_watch_name', name);
    store.set('sharink_watch_room', room);
    document.body.classList.add('is-member');

    const url = new URL(location.href);
    url.searchParams.set('room', room);
    history.replaceState(null, '', url);

    $('btnJoin').disabled = true;
    setStatus(false, 'Menghubungkan…');
    let first;
    try {
      first = await api('POST', { action: 'hello' });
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
    handleSnapshot(first);
    loadYouTubeApi();
    maybeRestore(first);

    setInterval(poll, POLL_MS);
    setInterval(() => send('hello'), HELLO_MS);
    setInterval(detectLocalSeek, TICK_MS);
    setInterval(saveLocal, SAVE_MS);
  }

  function sendLeaveBeacon() {
    if (!room) return;
    saveLocal();
    const body = JSON.stringify({ room, cid, secret, name, action: 'leave' });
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
    const savedName = store.get('sharink_watch_name', '');
    $('nameInput').value = savedName;
    $('roomInput').value = roomFromUrl || store.get('sharink_watch_room', '') || store.get('sharink_pair_code', 'FAHRI-JIHAN');
    (savedName ? $('btnJoin') : $('nameInput')).focus();

    $('btnRandomRoom').addEventListener('click', () => { $('roomInput').value = randomRoom(); });
    $('btnJoin').addEventListener('click', join);
    [$('nameInput'), $('roomInput')].forEach((el) => el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') join();
    }));

    async function submitVideo(action) {
      const raw = $('videoInput').value;
      const id = parseVideoId(raw);
      if (!id) { toast('⚠️ Link YouTube tidak dikenali'); return; }
      const btns = [$('btnPlayNow'), $('btnQueue')];
      btns.forEach(b => { b.disabled = true; });
      const ok = await send(action, { videoId: id, pos: parseStartTime(raw) });
      btns.forEach(b => { b.disabled = false; });
      if (ok) {
        $('videoInput').value = '';
        if (action === 'add') toast('➕ Ditambahkan ke antrean');
      }
    }

    $('loadForm').addEventListener('submit', (e) => {
      e.preventDefault();
      submitVideo(isHost ? 'load' : 'add');
    });
    $('btnQueue').addEventListener('click', () => submitVideo('add'));

    $('btnToggle').addEventListener('click', () => {
      if (!isHost || !remote || !remote.videoId) return;
      const pos = localPosition();
      const playing = !remote.playing;
      localIntentUntil = nowMs() + 600;
      suppress(1200);
      if (playing) player.playVideo(); else player.pauseVideo();
      pushLocal(playing, pos);
    });
    $('btnPrev').addEventListener('click', () => { if (isHost) send('prev'); });
    $('btnNext').addEventListener('click', () => { if (isHost) send('next'); });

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
      else saveLocal();
    });

    // Coming back via a room link with a known name (e.g. a refresh): rejoin straight away
    if (roomFromUrl && savedName) join();
  }

  init();
})();
