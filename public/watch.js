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
  let ytPlayer = null;        // YouTube
  let ytReady = false;
  let biliPlayer = null;      // Bilibili; `player` points at whichever one is in use
  let usingBili = false;
  let biliLoadedAt = 0;
  const PS = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 }; // same as YT.PlayerState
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
  let chatPrimed = false;     // first batch (history) renders without animation
  let lastGroup = null;       // last rendered chat row, for grouping consecutive messages
  const pendingMsgs = new Map(); // mid -> row element shown before the server confirmed it
  let lastChatActivity = 0;
  let typingSentAt = 0;
  let unread = 0;
  const baseTitle = document.title;
  let lastReactT = 0;
  let reactsPrimed = false;
  let lastReactSent = 0;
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
      if (host === 'bilibili.tv') {
        const m = u.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?(video\/\d+|play\/\d+(?:\/\d+)?)/i);
        if (m) return 'bili:' + m[1].toLowerCase();
      }
    } catch (e) { /* not a URL */ }
    return null;
  }

  const isBili = (id) => String(id || '').startsWith('bili:');

  // Share links from the Bilibili app (bili.im/abc) are resolved by the server
  function parseBiliShort(raw) {
    const m = String(raw || '').match(/(?:https?:\/\/)?bili\.im\/([A-Za-z0-9]{1,24})/);
    return m ? 'https://bili.im/' + m[1] : null;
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
      res = await fetch(`${API}?room=${encodeURIComponent(room)}&since=${lastChatT}&rsince=${lastReactT}&_=${t0}`, { cache: 'no-store' });
    } else {
      res = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room, cid, secret, name, hostKey, since: lastChatT, rsince: lastReactT, ...payload })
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
      if (data.hostKey !== hostKey) {
        hostKey = data.hostKey;
        store.set(hostKeyStorage(), hostKey);
      }
      if (!isHost) toast('👑 Kamu host room ini. Kamu yang atur play, pause, prev & next.');
      setHost(true);
    }

    // Responses can arrive out of order: never let an older room state win
    if (data.exists && data.epoch === epoch && data.rev < lastRev) return;
    if (data.exists) lastRev = data.epoch === epoch ? Math.max(lastRev, data.rev) : data.rev;

    hostInfo = data.host;
    if (typeof data.isHost === 'boolean') {
      if (data.isHost) setHost(true);
      // Forget the saved key only when the server said that key is no longer valid
      else if (isHost) dropHost(hostInfo ? `👑 Host sekarang ${hostInfo.name}` : 'Kamu bukan host lagi', !!data.keyRejected);
      else if (data.keyRejected) dropHost('', true);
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
    renderTyping(data.typing);
    renderReacts(data.reacts);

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
      playlist: playlist.map(p => ({ videoId: p.videoId, title: p.title, thumb: p.thumb, by: p.by })),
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
    if (ytPlayer) return;
    ytPlayer = new YT.Player('player', {
      width: '100%',
      height: '100%',
      playerVars: { playsinline: 1, rel: 0, modestbranding: 1, origin: location.origin },
      events: {
        onReady: () => {
          ytReady = true;
          applyRemote();
        },
        onStateChange: (e) => { if (!usingBili) onPlayerStateChange(e); },
        onError: (e) => {
          if (usingBili) return;
          const msgs = { 2: 'ID video tidak valid', 5: 'Video tidak bisa diputar di HTML5', 100: 'Video tidak ditemukan / privat', 101: 'Pemilik video melarang diputar di situs lain', 150: 'Pemilik video melarang diputar di situs lain' };
          toast('⚠️ ' + (msgs[e.data] || 'Video gagal diputar'));
          // The host skips a broken video automatically
          if (isHost && currentIndex + 1 < playlist.length) setTimeout(() => send('next', { auto: true }), 1500);
        }
      }
    });
  }

  // ---------- Bilibili player ----------
  function getBiliPlayer() {
    if (biliPlayer || !window.createBiliPlayer) return biliPlayer;
    biliPlayer = window.createBiliPlayer({
      frame: $('biliFrame'),
      getTarget: () => ({ playing: !!(remote && remote.playing), pos: expectedPos(remote) }),
      onStateChange: (e) => { if (usingBili) onPlayerStateChange(e); },
      onControl: () => renderManual(),
      onBlocked: () => { if (usingBili && remote && remote.playing) $('tapOverlay').hidden = false; }
    });
    return biliPlayer;
  }

  // Point `player` at the right one for the current video
  function pickPlayer() {
    if (remote && remote.videoId) {
      const want = isBili(remote.videoId);
      if (want !== usingBili) {
        suppress(1500);
        clearTimeout(autoplayTimer);
        $('tapOverlay').hidden = true;
        try { if (usingBili) biliPlayer.stopVideo(); else if (ytReady) ytPlayer.stopVideo(); } catch (e) { /* ignore */ }
        usingBili = want;
        loadedItemId = null;
        lastTick = null;
      }
    }
    player = usingBili ? getBiliPlayer() : ytPlayer;
    playerReady = usingBili ? !!player : ytReady;
    const showBili = usingBili && !!(remote && remote.videoId);
    $('biliFrame').hidden = !showBili;
    const yt = $('player');
    if (yt) yt.hidden = showBili;
  }

  // Without the extension we can't touch Bilibili's player: show where the room is instead
  function renderManual() {
    const show = !!(usingBili && remote && remote.videoId && biliPlayer && !biliPlayer.controlled &&
      loadedItemId === remote.itemId && nowMs() - biliLoadedAt > 7000);
    $('manualSync').hidden = !show;
    document.querySelector('.player-frame').classList.toggle('bili-manual', show);
    if (!show) return;
    const href = 'https://www.bilibili.tv/id/' + remote.videoId.slice(5);
    if ($('manualOpen').href !== href) $('manualOpen').href = href;
    $('manualTime').textContent = `${remote.playing ? '▶' : '⏸'} ${fmtTime(expectedPos(remote))}`;
    $('manualForm').hidden = !isHost;
  }

  function applyRemote() {
    pickPlayer();
    renderManual();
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
      if (usingBili) biliLoadedAt = nowMs();
      if (s.playing) {
        player.loadVideoById({ videoId: s.videoId, startSeconds: exp });
        scheduleAutoplayCheck();
      } else {
        player.cueVideoById({ videoId: s.videoId, startSeconds: exp });
      }
      lastTick = null;
      return;
    }

    // Bilibili still loading, or no extension: nothing to steer yet
    if (usingBili && player.getPlayerState() === -1) return;

    // A host seek that happened since the last tick wins over the room state
    if (detectLocalSeek()) return;

    const S = PS;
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
    if (usingBili) return; // the extension tells us when playback was blocked
    autoplayTimer = setTimeout(() => {
      if (!remote || !remote.playing || !player) return;
      const st = player.getPlayerState();
      if (st !== PS.PLAYING && st !== PS.BUFFERING) {
        $('tapOverlay').hidden = false; // browser blocked autoplay
      }
    }, 2500);
  }

  function onPlayerStateChange(e) {
    const S = PS;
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
    const S = PS;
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

  // ---------- Chat ----------
  const GROUP_MS = 2 * 60 * 1000;
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function colorFor(str) {
    let h = 0;
    for (const ch of String(str)) h = (h * 31 + ch.codePointAt(0)) % 360;
    return `hsl(${h}, 70%, 52%)`;
  }

  function initialOf(str) {
    const first = Array.from(String(str).trim())[0] || '?';
    return first.toUpperCase();
  }

  function clock(t) {
    const d = new Date(t);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function isEmojiOnly(text) {
    const compact = text.replace(/\s/g, '');
    return compact.length > 0 &&
      Array.from(compact).length <= 8 &&
      /^[\p{Extended_Pictographic}‍️\u{1F3FB}-\u{1F3FF}]+$/u.test(compact);
  }

  // Text with clickable links, built from text nodes only (no HTML injection possible)
  function appendRichText(el, text) {
    const parts = text.split(/(https?:\/\/[^\s<>"']+)/g);
    parts.forEach((part, i) => {
      if (!part) return;
      if (i % 2 === 1) {
        const a = document.createElement('a');
        a.href = part;
        a.textContent = part;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        el.appendChild(a);
      } else {
        el.appendChild(document.createTextNode(part));
      }
    });
  }

  function chatNearBottom() {
    const list = $('chatList');
    return list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  }

  function scrollChatToBottom(smooth) {
    const list = $('chatList');
    list.scrollTo({ top: list.scrollHeight, behavior: smooth && !reduceMotion ? 'smooth' : 'auto' });
    $('newMsgPill').hidden = true;
  }

  function clearChatEmpty() {
    const empty = $('chatList').querySelector('.chat-empty');
    if (empty) empty.remove();
  }

  function setMsgState(el, state) {
    el.classList.remove('pending', 'failed');
    if (state !== 'sent') el.classList.add(state);
    const st = el.querySelector('.chat-status');
    if (st) st.textContent = state === 'pending' ? '🕓' : state === 'failed' ? '⚠️ Gagal · ketuk untuk kirim ulang' : '✓';
  }

  function buildMessage(c, { mine, animate }) {
    const grouped = !!(lastGroup && lastGroup.cid === c.cid && !lastGroup.sys && c.t - lastGroup.t < GROUP_MS);
    const row = document.createElement('div');
    row.className = 'chat-row' + (mine ? ' mine' : '') + (grouped ? ' grouped' : '') + (animate ? ' enter' : '');

    if (!mine) {
      const av = document.createElement('span');
      av.className = 'chat-avatar';
      av.textContent = initialOf(c.name);
      av.style.background = colorFor(c.name);
      av.setAttribute('aria-hidden', 'true');
      row.appendChild(av);
    }

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble' + (isEmojiOnly(c.text) ? ' emoji-only' : '');
    if (!mine && !grouped) {
      const n = document.createElement('span');
      n.className = 'chat-name';
      n.textContent = c.name;
      n.style.color = colorFor(c.name);
      bubble.appendChild(n);
    }
    const text = document.createElement('span');
    text.className = 'chat-text';
    appendRichText(text, c.text);
    bubble.appendChild(text);

    const meta = document.createElement('span');
    meta.className = 'chat-meta';
    const time = document.createElement('time');
    time.textContent = clock(c.t);
    meta.appendChild(time);
    if (mine) {
      const st = document.createElement('span');
      st.className = 'chat-status';
      st.textContent = '✓';
      meta.appendChild(st);
    }
    bubble.appendChild(meta);
    row.appendChild(bubble);

    lastGroup = { cid: c.cid, t: c.t, sys: false };
    return row;
  }

  function buildSystem(c, animate) {
    const el = document.createElement('div');
    el.className = 'chat-sys' + (animate ? ' enter' : '');
    el.textContent = c.text;
    lastGroup = { cid: '', t: c.t, sys: true };
    return el;
  }

  function renderChat(items) {
    const list = $('chatList');
    const animate = chatPrimed;
    const stick = chatNearBottom();
    let added = 0;
    let addedMine = false;
    let incoming = 0;

    (items || []).forEach((c) => {
      if (c.t <= lastChatT) return;
      lastChatT = c.t;

      // Our own message coming back from the server: just mark it delivered
      if (!c.sys && c.mid && pendingMsgs.has(c.mid)) {
        const el = pendingMsgs.get(c.mid);
        pendingMsgs.delete(c.mid);
        setMsgState(el, 'sent');
        return;
      }

      clearChatEmpty();
      const mine = !c.sys && c.cid === cid;
      list.appendChild(c.sys ? buildSystem(c, animate) : buildMessage(c, { mine, animate }));
      added++;
      if (mine) addedMine = true;
      else if (!c.sys) incoming++;
    });

    if (added) {
      lastChatActivity = Date.now();
      if (!animate || stick || addedMine) scrollChatToBottom(animate);
      else $('newMsgPill').hidden = false;
      if (incoming && animate && document.visibilityState !== 'visible') {
        unread += incoming;
        document.title = `(${unread}) ${baseTitle}`;
      }
    }
    chatPrimed = true;
  }

  async function sendChatMessage(text, existing) {
    const mid = existing ? existing.dataset.mid : 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    let row = existing;
    if (!row) {
      clearChatEmpty();
      row = buildMessage({ cid, name, text, t: Date.now() }, { mine: true, animate: true });
      row.dataset.mid = mid;
      row.dataset.text = text;
      $('chatList').appendChild(row);
      scrollChatToBottom(true);
    }
    setMsgState(row, 'pending');
    pendingMsgs.set(mid, row);
    lastChatActivity = Date.now();
    typingSentAt = 0;
    try {
      handleSnapshot(await api('POST', { action: 'chat', text, mid }));
      if (pendingMsgs.get(mid) === row) { pendingMsgs.delete(mid); setMsgState(row, 'sent'); }
    } catch (e) {
      pendingMsgs.delete(mid);
      setMsgState(row, 'failed');
    }
  }

  function renderTyping(list) {
    const others = (list || []).filter(t => t.cid !== cid);
    const box = $('typingIndicator');
    if (!others.length) {
      box.classList.remove('show');
      return;
    }
    lastChatActivity = Date.now();
    const names = others.map(t => t.name);
    $('typingText').textContent = names.length === 1
      ? `${names[0]} sedang mengetik`
      : names.length === 2 ? `${names[0]} & ${names[1]} sedang mengetik` : 'Beberapa orang sedang mengetik';
    box.classList.add('show');
  }

  function notifyTyping() {
    if (!room || !$('chatInput').value.trim()) return;
    if (Date.now() - typingSentAt < 2500) return;
    typingSentAt = Date.now();
    api('POST', { action: 'typing' }).then(handleSnapshot).catch(() => { /* not important */ });
  }

  // ---------- Floating reactions ----------
  function spawnReaction(emoji, who) {
    const layer = $('reactionLayer');
    if (!layer || layer.childElementCount > 24) return;
    const el = document.createElement('span');
    el.className = 'float-emoji';
    el.style.left = (8 + Math.random() * 84) + '%';
    el.style.setProperty('--drift', Math.round(Math.random() * 80 - 40) + 'px');
    el.style.setProperty('--dur', (2.4 + Math.random() * 0.9).toFixed(2) + 's');
    el.style.setProperty('--size', Math.round(28 + Math.random() * 14) + 'px');
    const e = document.createElement('span');
    e.className = 'float-emoji-icon';
    e.textContent = emoji;
    el.appendChild(e);
    if (who) {
      const n = document.createElement('span');
      n.className = 'float-emoji-name';
      n.textContent = who;
      el.appendChild(n);
    }
    el.addEventListener('animationend', () => el.remove());
    layer.appendChild(el);
    setTimeout(() => el.remove(), 4000); // safety net if animations are off
  }

  function renderReacts(list) {
    if (!reactsPrimed) {
      // Don't replay old reactions when joining
      (list || []).forEach(r => { lastReactT = Math.max(lastReactT, r.t); });
      reactsPrimed = true;
      return;
    }
    (list || []).forEach((r) => {
      if (r.t <= lastReactT) return;
      lastReactT = r.t;
      if (r.cid === cid) return; // ours already played/showed locally
      if (r.sound) playRoomSound(r.sound, r.name);
      else spawnReaction(r.emoji, r.name);
    });
  }

  // ---------- Soundboard ----------
  const SB = window.SharinkSound;
  const SOUND_COOLDOWN_MS = 1200;
  let soundCooldownUntil = 0;
  let duckCount = 0;
  let duckRestore = null;
  let warnedSoundLocked = false;

  // Lower the video a little while a sound plays so it can be heard
  function duckVideo(seconds) {
    if (!playerReady || !player || !seconds) return;
    try {
      if (duckCount === 0) {
        duckRestore = player.getVolume();
        if (!player.isMuted() && duckRestore > 10) player.setVolume(Math.round(duckRestore * 0.35));
      }
      duckCount++;
      setTimeout(() => {
        duckCount = Math.max(0, duckCount - 1);
        if (duckCount === 0 && duckRestore !== null) {
          player.setVolume(duckRestore);
          duckRestore = null;
        }
      }, seconds * 1000 + 150);
    } catch (e) { /* player not ready */ }
  }

  async function playRoomSound(id, who) {
    const s = SB && SB.byId[id];
    if (!s) return;
    spawnReaction(s.emoji, who ? `${who} · ${s.label}` : s.label);
    if (SB.muted) return;
    if (SB.isLocked() && !warnedSoundLocked) {
      warnedSoundLocked = true;
      toast('🔇 Ketuk layar sekali supaya soundboard bisa terdengar');
    }
    const dur = await SB.play(id);
    duckVideo(Math.min(dur, 4));
  }

  function setSoundCooldown() {
    soundCooldownUntil = Date.now() + SOUND_COOLDOWN_MS;
    const grid = $('sbGrid');
    grid.classList.remove('cooling');
    void grid.offsetWidth; // restart the sweep animation
    grid.classList.add('cooling');
    setTimeout(() => grid.classList.remove('cooling'), SOUND_COOLDOWN_MS);
  }

  function sendSound(id, btn) {
    if (!room || Date.now() < soundCooldownUntil) return;
    SB.unlock();
    setSoundCooldown();
    if (btn) {
      btn.classList.remove('pop');
      void btn.offsetWidth;
      btn.classList.add('pop');
    }
    playRoomSound(id, '');
    api('POST', { action: 'sound', sound: id }).then(handleSnapshot).catch((e) => toast('⚠️ ' + e.message));
  }

  function renderVolumeUi() {
    $('sbVolume').value = Math.round(SB.volume * 100);
    $('sbMute').textContent = SB.muted ? '🔇' : SB.volume < 0.4 ? '🔉' : '🔊';
    $('sbMute').title = SB.muted ? 'Nyalakan soundboard' : 'Bisukan soundboard';
    $('sbVolume').disabled = SB.muted;
  }

  function initSoundboard() {
    if (!SB) { $('sbToggle').hidden = true; return; }
    const grid = $('sbGrid');
    SB.SOUNDS.forEach((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sb-btn';
      b.dataset.sound = s.id;
      b.title = s.label;
      const e = document.createElement('span');
      e.className = 'sb-emoji';
      e.textContent = s.emoji;
      const l = document.createElement('span');
      l.className = 'sb-label';
      l.textContent = s.label;
      b.append(e, l);
      grid.appendChild(b);
    });
    grid.addEventListener('click', (e) => {
      const b = e.target.closest('.sb-btn');
      if (b) sendSound(b.dataset.sound, b);
    });

    const credits = $('sbCredits');
    SB.SOUNDS.filter(s => s.credit).forEach((s) => {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = s.credit.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = s.credit.title;
      li.append(`${s.emoji} `, a, ` — ${s.credit.author} (${s.credit.license}, Wikimedia Commons)`);
      credits.appendChild(li);
    });
    const li = document.createElement('li');
    li.textContent = 'Suara lain dibuat langsung di browser (Web Audio).';
    credits.appendChild(li);

    $('sbToggle').addEventListener('click', () => {
      const panel = $('soundboard');
      const open = panel.hidden;
      panel.hidden = !open;
      $('sbToggle').setAttribute('aria-expanded', String(open));
      $('sbToggle').classList.toggle('active', open);
      SB.unlock();
      if (open) SB.preload();
    });
    $('sbVolume').addEventListener('input', () => {
      SB.setVolume($('sbVolume').value / 100);
      renderVolumeUi();
    });
    $('sbMute').addEventListener('click', () => {
      SB.unlock();
      SB.setMuted(!SB.muted);
      renderVolumeUi();
    });
    renderVolumeUi();

    // Browsers only allow audio after a tap: unlock on the first interaction anywhere
    const unlockOnce = () => { SB.unlock(); };
    ['pointerdown', 'keydown', 'touchstart'].forEach(ev => document.addEventListener(ev, unlockOnce, { passive: true }));
  }

  function sendReaction(emoji, btn) {
    const now = Date.now();
    if (now - lastReactSent < 180) return;
    lastReactSent = now;
    spawnReaction(emoji, '');
    if (btn) {
      btn.classList.remove('pop');
      void btn.offsetWidth; // restart the animation
      btn.classList.add('pop');
    }
    api('POST', { action: 'react', emoji }).then(handleSnapshot).catch(() => toast('⚠️ Reaksi gagal terkirim'));
  }

  function renderControls() {
    const has = !!(remote && remote.videoId);
    $('nowTitle').textContent = has ? (remote.title || (isBili(remote.videoId) ? 'Video Bilibili' : 'Video YouTube')) : 'Belum ada video';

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
      li.textContent = 'Antrean kosong. Tempel link YouTube / Bilibili lalu klik + Antrean.';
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
      if (isBili(p.videoId)) {
        img.referrerPolicy = 'no-referrer';
        if (p.thumb) img.src = p.thumb;
      } else {
        img.src = `https://i.ytimg.com/vi/${p.videoId}/mqdefault.jpg`;
      }
      const meta = document.createElement('div');
      meta.className = 'queue-meta';
      const title = document.createElement('div');
      title.className = 'queue-title';
      title.textContent = (i === currentIndex ? '▶ ' : `${i + 1}. `) + (p.title || (isBili(p.videoId) ? 'Video Bilibili' : p.videoId));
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
    if (SB) {
      SB.unlock();
      setTimeout(() => SB.preload(), 3000); // so the first sound from others plays without delay
    }
    maybeRestore(first);

    // Poll faster while people are chatting, normal speed otherwise
    const pollLoop = async () => {
      await poll();
      setTimeout(pollLoop, Date.now() - lastChatActivity < 15000 ? 600 : POLL_MS);
    };
    pollLoop();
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
    initSoundboard();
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
      const link = id ? null : parseBiliShort(raw);
      if (!id && !link) {
        toast(/bilibili\.com/i.test(raw) ? '⚠️ Pakai link dari bilibili.tv, bukan bilibili.com' : '⚠️ Link YouTube / Bilibili tidak dikenali');
        return;
      }
      const btns = [$('btnPlayNow'), $('btnQueue')];
      btns.forEach(b => { b.disabled = true; });
      const ok = await send(action, { ...(id ? { videoId: id } : { link }), pos: id && !isBili(id) ? parseStartTime(raw) : 0 });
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
    // Host without the extension: tell the room where the video is
    $('manualForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const parts = $('manualInput').value.trim().split(/[:.]/).map(Number);
      if (!parts.length || parts.length > 3 || parts.some(n => !Number.isInteger(n) || n < 0)) {
        toast('⚠️ Tulis waktunya seperti 12:34');
        return;
      }
      const pos = parts.reduce((sum, n) => sum * 60 + n, 0);
      $('manualInput').value = '';
      if (isHost && remote && remote.videoId) send('seek', { pos });
    });
    setInterval(renderManual, 1000);
    $('btnPrev').addEventListener('click', () => { if (isHost) send('prev'); });
    $('btnNext').addEventListener('click', () => { if (isHost) send('next'); });

    const chatInput = $('chatInput');
    $('chatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = chatInput.value.trim();
      if (!text || !room) return;
      chatInput.value = '';
      $('chatSend').disabled = true;
      chatInput.focus();
      sendChatMessage(text);
    });
    chatInput.addEventListener('input', () => {
      $('chatSend').disabled = !chatInput.value.trim();
      notifyTyping();
    });

    // Tap a failed message to send it again (same id, so the server never doubles it)
    $('chatList').addEventListener('click', (e) => {
      const row = e.target.closest('.chat-row.failed');
      if (row && row.dataset.mid) sendChatMessage(row.dataset.text, row);
    });
    $('chatList').addEventListener('scroll', () => {
      if (chatNearBottom()) $('newMsgPill').hidden = true;
    }, { passive: true });
    $('newMsgPill').addEventListener('click', () => scrollChatToBottom(true));

    $('reactBar').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-emoji]');
      if (btn && room) sendReaction(btn.dataset.emoji, btn);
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
      if (document.visibilityState === 'visible') {
        unread = 0;
        document.title = baseTitle;
        poll();
      } else {
        saveLocal();
      }
    });

    // Coming back via a room link with a known name (e.g. a refresh): rejoin straight away
    if (roomFromUrl && savedName) join();
  }

  init();
})();
