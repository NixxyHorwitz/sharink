// extension/nobar.js - watch together directly on youtube.com and bilibili.tv.
// Runs on every tab of those sites but stays completely idle until this tab has joined a room
// from the Sharink popup. The host's own player is the source of truth; members follow it.
(() => {
  if (window.top !== window) return;

  const POLL_MS = 1000;
  const FAST_POLL_MS = 600;
  const HELLO_MS = 8000;
  const HOST_REPORT_MS = 4000;
  const DRIFT_SEC = 1.2;
  const EMOJIS = ['❤️', '😂', '😮', '😢', '👍', '🔥'];

  let session = null;       // { room, code, name, cid, secret, hostKey, server }
  let running = false;
  let timers = [];
  let isHost = false;
  let host = null;
  let remote = null;
  let playlist = [];
  let index = -1;
  let epoch = null;
  let lastRev = -1;
  let clockOffset = 0;
  let bestRtt = Infinity;
  let lastChatT = 0;
  let lastReactT = 0;
  let primed = false;
  let lastActivity = 0;
  let video = null;
  let boundVideo = null;
  let quietUntil = 0;       // player events until then were caused by us
  let adopted = null;       // host: page id whose starting position is settled
  let pushing = false;
  let lastHostPush = 0;
  let leavingTo = '';
  let seenId = null;        // host: the page's current video, and since when
  let seenSince = 0;
  let ui = null;

  // ---------- Helpers ----------
  const quiet = (ms) => { quietUntil = Math.max(quietUntil, performance.now() + ms); };
  const isQuiet = () => performance.now() < quietUntil;

  // What differs between the two sites
  const biggestVideo = () => {
    let best = null;
    let area = -1;
    document.querySelectorAll('video').forEach((v) => {
      const r = v.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = v; }
    });
    return best;
  };
  const SITES = {
    bili: {
      name: 'Bilibili',
      owns: (id) => String(id || '').startsWith('bili:'),
      url: (id) => 'https://www.bilibili.tv/id/' + id.slice(5),
      pageId: () => {
        const m = location.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?(video\/\d+|play\/\d+(?:\/\d+)?)/i);
        return m ? 'bili:' + m[1].toLowerCase() : null;
      },
      video: biggestVideo,
      ad: () => false,
      loaded: () => true
    },
    yt: {
      name: 'YouTube',
      owns: (id) => /^[\w-]{11}$/.test(id || ''),
      url: (id) => 'https://www.youtube.com/watch?v=' + id,
      pageId: () => {
        const v = location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : '';
        return /^[\w-]{11}$/.test(v || '') ? v : null;
      },
      video: () => document.querySelector('#movie_player video'),
      // Ads play in the same <video>: its time then has nothing to do with the film
      ad: () => !!document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting'),
      loaded: (id) => {
        const w = document.querySelector('ytd-watch-flexy[video-id]');
        return !w || w.getAttribute('video-id') === id;
      }
    }
  };
  const siteKey = location.hostname === 'www.youtube.com' ? 'yt' : 'bili';
  const SITE = SITES[siteKey];
  const pageId = SITE.pageId;

  function expectedPos(s) {
    if (!s) return 0;
    return s.pos + (s.playing ? Math.max(0, (Date.now() + clockOffset - s.at) / 1000) : 0);
  }

  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  // After the extension is reloaded or removed this old copy must go quiet
  const alive = () => { try { return !!chrome.runtime.id; } catch (e) { return false; } };
  const tellBackground = (msg) => { if (alive()) chrome.runtime.sendMessage(msg).catch(() => {}); };

  // ---------- Network ----------
  async function api(action, extra = {}) {
    const t0 = Date.now();
    const base = session.server + '/api/watch';
    const res = action
      ? await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: action === 'pause' || action === 'leave',
        body: JSON.stringify({ room: session.room, cid: session.cid, secret: session.secret, name: session.name, hostKey: session.hostKey, since: lastChatT, rsince: lastReactT, action, ...extra })
      })
      : await fetch(`${base}?room=${encodeURIComponent(session.room)}&since=${lastChatT}&rsince=${lastReactT}&_=${t0}`, { cache: 'no-store' });
    const t1 = Date.now();
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Gagal terhubung');
    bestRtt *= 1.02;
    if (t1 - t0 <= bestRtt) {
      bestRtt = t1 - t0;
      clockOffset = data.serverTime - (t0 + t1) / 2;
    }
    if (running) absorb(data);
    return data;
  }

  async function send(action, extra) {
    try { return await api(action, extra); } catch (e) { ui.toast('' + e.message); return null; }
  }

  function absorb(d) {
    if (d.hostKey && d.hostKey !== session.hostKey) {
      session.hostKey = d.hostKey;
      tellBackground({ type: 'NOBAR_KEY', hostKey: d.hostKey });
    }
    if (!d.exists) return;
    if (d.epoch === epoch && d.rev < lastRev) return; // older reply arriving late
    lastRev = d.rev;
    epoch = d.epoch;

    host = d.host;
    const wasHost = isHost;
    isHost = typeof d.isHost === 'boolean' ? d.isHost : !!(host && host.cid === session.cid);
    if (primed && isHost !== wasHost) {
      adopted = null;
      ui.toast(isHost ? 'Kamu sekarang host' : `Host sekarang ${host ? host.name : 'orang lain'}`);
    }
    remote = d.state;
    playlist = d.playlist || [];
    index = d.index;

    (d.chat || []).forEach((c) => {
      if (c.t <= lastChatT) return;
      lastChatT = c.t;
      if (primed) lastActivity = Date.now();
      ui.addChat(c, primed);
    });
    (d.reacts || []).forEach((r) => {
      if (r.t <= lastReactT) return;
      lastReactT = r.t;
      if (primed && r.emoji && r.cid !== session.cid) ui.float(r.emoji, r.name);
    });
    ui.typing((d.typing || []).filter(t => t.cid !== session.cid).map(t => t.name));
    ui.members(d.members);
    primed = true;
    sync();
  }

  // ---------- Player ----------
  function findVideo() {
    video = SITE.video();
    if (!video || video === boundVideo) return;
    boundVideo = video;
    const v = video;
    ['play', 'pause', 'seeking', 'seeked', 'ended'].forEach(ev => v.addEventListener(ev, () => {
      if (running && v === video) onPlayer(ev);
    }));
  }

  const ready = () => !!(video && Number.isFinite(video.duration) && video.duration > 0 && !SITE.ad() && SITE.loaded(pageId()));

  async function play() {
    quiet(1200);
    try { await video.play(); ui.needTap(false); return true; } catch (e) {
      if (e && e.name === 'NotAllowedError') ui.needTap(true);
      return false;
    }
  }

  function seek(sec) {
    quiet(1200);
    video.currentTime = Math.min(Math.max(0, sec), Math.max(0, video.duration - 0.2));
  }

  function goTo(id) {
    if (leavingTo === id) return;
    leavingTo = id;
    // If Bilibili keeps redirecting us elsewhere, give up instead of reloading forever
    let tries = [];
    try { tries = JSON.parse(sessionStorage.getItem('sharink_nobar_nav') || '[]').filter(x => x.id === id && Date.now() - x.t < 60000); } catch (e) { /* ignore */ }
    if (tries.length >= 4) { ui.status('Video room tidak bisa dibuka di sini. Coba cari videonya sendiri.'); return; }
    try { sessionStorage.setItem('sharink_nobar_nav', JSON.stringify([...tries, { id, t: Date.now() }])); } catch (e) { /* ignore */ }
    ui.toast('Membuka video room…');
    location.href = SITE.url(id);
  }

  async function hostPush(playing) {
    if (!isHost || !ready() || adopted !== pageId()) return;
    lastHostPush = Date.now();
    const pos = video.currentTime;
    remote = { ...remote, playing, pos, at: Date.now() + clockOffset };
    await send(playing ? 'play' : 'pause', { pos });
  }

  function onPlayer(ev) {
    if (!remote || isQuiet() || leavingTo || !ready()) return;
    if (!isHost) {
      if ((ev === 'pause' && remote.playing && !video.ended) || (ev === 'play' && !remote.playing) ||
          (ev === 'seeked' && Math.abs(video.currentTime - expectedPos(remote)) > DRIFT_SEC)) {
        ui.nag(host ? host.name : 'host');
      }
      sync();
      return;
    }
    if (ev === 'ended') { hostEnded(); return; }
    // A drag on the seek bar fires pause+seeked+play in a row: report where it ends up
    clearTimeout(onPlayer._t);
    onPlayer._t = setTimeout(() => { if (running && !video.ended) hostPush(!video.paused); }, 150);
  }

  async function hostEnded() {
    const next = playlist[index + 1];
    if (next && SITE.owns(next.videoId)) {
      const d = await send('next', { auto: true, pos: video.duration });
      if (d && d.state.videoId === next.videoId) goTo(next.videoId);
    } else {
      hostPush(false); // Bilibili may start its next episode by itself; that becomes a new video below
    }
  }

  // Host opened a video: make it the room's video
  async function hostLoad(id) {
    pushing = true;
    try {
      const at = playlist.findIndex(p => p.videoId === id);
      let d;
      if (at >= 0) {
        d = await send('jump', { index: at });
      } else {
        if (playlist.length >= 50 && playlist[0]) await send('remove', { itemId: playlist[0].id });
        d = await send('load', { videoId: id, pos: ready() ? video.currentTime : 0, direct: true, title: document.title.replace(/^\(\d+\) /, '').replace(/ - YouTube$/, '') });
      }
      if (!d) return;
      const got = d.state.videoId;
      if (got !== id && SITE.owns(got)) { goTo(got); return; } // series link pinned to one episode
      adopted = id;
      if (ready()) await hostPush(!video.paused);
    } finally { pushing = false; }
  }

  function syncHost() {
    const id = pageId();
    if (pushing) return;
    if (!id) {
      // Browsing for something else: don't let the room run on without us
      if (remote.videoId && remote.playing) {
        const pos = expectedPos(remote);
        remote = { ...remote, playing: false, pos };
        send('pause', { pos });
      }
      return;
    }
    if (id !== seenId) { seenId = id; seenSince = Date.now(); }
    if (!ready()) {
      // An ad on the host's side: hold the film for everyone until it is over
      if (SITE.ad() && adopted === id && remote.playing) {
        const pos = expectedPos(remote);
        remote = { ...remote, playing: false, pos };
        send('pause', { pos });
      }
      return;
    }
    if (remote.videoId !== id) {
      adopted = null;
      // Bilibili swaps the player a moment after the address: don't read the old video's time
      if (Date.now() - seenSince > 1500) hostLoad(id);
      return;
    }
    if (adopted !== id) {
      // Back on the room's video (refresh, or role just handed over): continue where it was
      adopted = id;
      const { playing } = remote;
      if (Math.abs(video.currentTime - expectedPos(remote)) > DRIFT_SEC) seek(expectedPos(remote));
      if (playing && video.paused) {
        play().then((ok) => { if (!ok) hostPush(false); });
      } else if (!playing && !video.paused) {
        quiet(1000);
        video.pause();
      }
      return;
    }
    if (isQuiet() || video.seeking || video.ended) return;
    // Buffering or an ad made us fall behind the room clock: correct the room, not the host
    const drift = Math.abs(video.currentTime - expectedPos(remote));
    if ((drift > DRIFT_SEC || video.paused === remote.playing) && Date.now() - lastHostPush > HOST_REPORT_MS / 2) {
      hostPush(!video.paused);
    }
  }

  function syncMember() {
    if (!remote.videoId) return;
    if (!SITE.owns(remote.videoId)) return;
    if (pageId() !== remote.videoId) { goTo(remote.videoId); return; }
    if (!ready() || isQuiet()) return;
    if (video.seeking) { // still loading: stop at least, line up later
      if (!remote.playing && !video.paused) { quiet(600); video.pause(); }
      return;
    }
    const exp = Math.min(expectedPos(remote), video.duration - 0.2);
    const off = Math.abs(video.currentTime - exp);
    if (remote.playing) {
      if (off > DRIFT_SEC) seek(exp);
      if (video.paused && exp < video.duration - 0.5) play();
    } else {
      if (!video.paused) { quiet(1000); video.pause(); }
      if (off > 0.5) seek(exp);
    }
  }

  function sync() {
    if (!running || !remote || leavingTo) return;
    findVideo();
    if (isHost) syncHost(); else syncMember();
    ui.status();
  }

  // Same typeface as the rest of Sharink (falls back to the system font)
  let fontReady = false;
  async function loadFont() {
    if (fontReady) return;
    fontReady = true;
    try {
      const data = await (await fetch(chrome.runtime.getURL('ui/jakarta.woff2'))).arrayBuffer();
      document.fonts.add(await new FontFace('Sharink Jakarta', data, { weight: '200 800' }).load());
    } catch (e) { /* system font is fine */ }
  }

  // ---------- Panel ----------
  function buildUi() {
    const root = document.createElement('div');
    root.id = 'sharink-nobar';
    root.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    const sh = root.attachShadow({ mode: 'open' });
    sh.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: "Sharink Jakarta", system-ui, "Segoe UI", sans-serif; }
        [hidden] { display: none !important; }
        :focus-visible { outline: 3px solid rgba(214,51,108,.5); outline-offset: 2px; }
        svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
        button { font: inherit; border: 0; cursor: pointer; color: inherit; }
        .panel { width: 290px; background: #fffbfc; color: #4d1a32; border-radius: 20px; overflow: hidden;
          box-shadow: 0 18px 50px -12px rgba(120,30,70,.55), 0 0 0 1px #f8c8d6; display: flex; flex-direction: column; font-size: 13px; font-weight: 500; line-height: 1.4; }
        .head { display: flex; align-items: center; gap: 4px; padding: 7px 6px 0 12px; }
        .head b { flex: 1; min-width: 0; font-size: 14px; font-weight: 800; letter-spacing: -.02em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .head button { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; border-radius: 10px; background: none; color: #85495f; }
        .head button:hover { background: #ffe0e9; color: #4d1a32; }
        .info { padding: 0 12px 8px; font-size: 12px; color: #85495f; border-bottom: 1px solid #f8c8d6; }
        .people { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
        .chip { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 0 11px; border-radius: 99px; background: #ffe0e9; color: #4d1a32; font-size: 13px; font-weight: 700; }
        .chip.host::after { content: "host"; background: #ffc7d7; color: #4d1a32; border-radius: 99px; padding: 0 7px; font-size: 11px; }
        button.chip:hover { background: #ffc7d7; }
        .list { height: min(168px, 26vh); overflow-y: auto; overscroll-behavior: contain; padding: 8px 10px 4px; display: flex; flex-direction: column; gap: 4px; scrollbar-width: thin; scrollbar-color: #f8c8d6 transparent; }
        .empty { margin: auto; color: #85495f; text-align: center; }
        .msg { max-width: 86%; align-self: flex-start; background: #ffe0e9; border-radius: 15px 15px 15px 5px; padding: 5px 10px; overflow-wrap: anywhere; }
        .msg.mine { align-self: flex-end; background: #d6336c; color: #fff; border-radius: 15px 15px 5px 15px; }
        .msg.fail { background: none; color: #d6336c; box-shadow: inset 0 0 0 1.5px #d6336c; }
        .msg small { display: block; font-size: 12px; font-weight: 700; color: #d6336c; }
        .sys { align-self: center; text-align: center; font-size: 12px; color: #85495f; padding: 6px 4px; overflow-wrap: anywhere; }
        .new { animation: in .25s cubic-bezier(.2,.9,.3,1.2) both; }
        @keyframes in { from { opacity: 0; transform: translateY(8px) scale(.96); } }
        .typing { height: 16px; padding: 0 12px; font-size: 11px; color: #85495f; }
        .emojis { display: flex; justify-content: space-between; padding: 0 8px; }
        .emojis button { background: none; font-size: 19px; width: 42px; height: 36px; padding: 0; border-radius: 10px; }
        .emojis button:hover { background: #ffe0e9; }
        form { display: flex; gap: 8px; padding: 4px 8px 8px; margin: 0; }
        input { flex: 1; min-width: 0; height: 40px; font: inherit; color: #4d1a32; background: #fff; border: 1.5px solid #f8c8d6; border-radius: 12px; padding: 0 13px; outline: none; }
        input::placeholder { color: #85495f; opacity: .85; }
        input:focus, input:focus-visible { outline: none; border-color: #d6336c; }
        form button { display: grid; place-items: center; width: 40px; height: 40px; padding: 0; flex-shrink: 0; background: #d6336c; color: #fff; border-radius: 12px; }
        form button:hover { background: #b32157; }
        .pill { font-family: "Sharink Jakarta", system-ui, "Segoe UI", sans-serif; display: flex; align-items: center; gap: 8px; margin-left: auto; height: 36px; padding: 0 14px; border-radius: 99px; color: #4d1a32; font-size: 14px; font-weight: 700;
          background: #fffbfc; box-shadow: 0 10px 30px -8px rgba(120,30,70,.55), 0 0 0 1px #f8c8d6; }
        .pill:hover { background: #ffe0e9; }
        .badge { background: #d6336c; color: #fff; border-radius: 99px; padding: 0 8px; font-size: 12px; line-height: 20px; }
        .tap { display: flex; align-items: center; justify-content: center; gap: 8px; margin: 4px 8px 8px; min-height: 36px; border-radius: 12px; background: #ffc7d7; color: #4d1a32; font-weight: 700; }
        .toast { position: absolute; right: 0; bottom: calc(100% + 10px); width: max-content; max-width: 300px; background: #4d1a32; color: #fff; padding: 10px 15px; border-radius: 12px; font-size: 13px; font-weight: 700; box-shadow: 0 10px 30px -8px rgba(120,30,70,.55); }
        .float { position: fixed; bottom: 18vh; font-size: 42px; text-align: center; pointer-events: none; animation: up 3s ease-out forwards; }
        .float small { display: block; font-size: 12px; font-weight: 700; color: #fff; background: rgba(60,18,38,.75); border-radius: 99px; padding: 1px 8px; }
        @keyframes up { 10% { opacity: 1; } from { opacity: 0; } to { opacity: 0; transform: translateY(-45vh); } }
        @media (prefers-reduced-motion: reduce) { .new { animation: none; } }
      </style>
      <div class="toast" id="toast" role="status" hidden></div>
      <div class="panel" id="panel">
        <div class="head">
          <b id="title"></b>
          <button id="min" title="Kecilkan" aria-label="Kecilkan"><svg viewBox="0 0 24 24"><path d="M6 12h12"/></svg></button>
          <button id="leave" title="Keluar dari nobar" aria-label="Keluar dari nobar"><svg viewBox="0 0 24 24"><path d="m6.5 6.5 11 11M17.500 6.500l-11 11"/></svg></button>
        </div>
        <button class="tap" id="tap" hidden><svg viewBox="0 0 24 24"><path d="M8 5.500v13l10.500-6.500z" fill="currentColor"/></svg>Klik untuk ikut memutar</button>
        <div class="info"><div id="status">Menghubungkan…</div><div class="people" id="people"></div></div>
        <div class="list" id="list" role="log"><div class="empty" id="empty">Belum ada pesan. Sapa dulu yuk!</div></div>
        <div class="typing" id="typing"></div>
        <div class="emojis" id="emojis"></div>
        <form id="form"><input id="input" maxlength="300" placeholder="Tulis pesan" autocomplete="off" aria-label="Pesan"><button aria-label="Kirim pesan"><svg viewBox="0 0 24 24"><path d="M20.500 3.500 10 14M20.500 3.500 14 20.500l-4-6.500-6.500-4z"/></svg></button></form>
      </div>
      <button class="pill" id="pill" hidden>Nobar <span class="badge" id="badge" hidden></span></button>`;
    const $ = (id) => sh.getElementById(id);
    let unread = 0;
    let typingAt = 0;
    let toastTimer = 0;
    let nagAt = 0;
    let peopleSig = '';

    // Typing here must not trigger Bilibili's shortcuts (space, arrows, F…)
    ['keydown', 'keyup', 'keypress'].forEach(ev => root.addEventListener(ev, e => e.stopPropagation()));

    const mount = () => {
      const fs = document.fullscreenElement;
      (fs && fs.tagName !== 'VIDEO' ? fs : document.documentElement).appendChild(root);
    };
    mount();
    document.addEventListener('fullscreenchange', mount);

    const minimise = (on) => {
      $('panel').hidden = on;
      $('pill').hidden = !on;
      if (!on) { unread = 0; $('badge').hidden = true; $('list').scrollTop = $('list').scrollHeight; }
      tellBackground({ type: 'NOBAR_MIN', min: on });
    };
    $('min').onclick = () => minimise(true);
    $('pill').onclick = () => minimise(false);
    if (session.min) minimise(true);
    $('leave').onclick = () => { stop(true); tellBackground({ type: 'NOBAR_STOP' }); };
    $('tap').onclick = async () => { if (video && await play()) { if (isHost) hostPush(true); else sync(); } };

    EMOJIS.forEach((em) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = em;
      b.title = 'Reaksi ' + em;
      b.onclick = () => { self.float(em, ''); send('react', { emoji: em }); };
      $('emojis').appendChild(b);
    });

    const append = (el, stick) => {
      const list = $('list');
      const near = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
      $('empty').hidden = true;
      list.appendChild(el);
      if (near || stick) list.scrollTop = list.scrollHeight;
    };
    const bubble = (c, fresh) => {
      const el = document.createElement('div');
      const mine = c.cid === session.cid;
      el.className = (c.sys ? 'sys' : 'msg' + (mine ? ' mine' : '')) + (fresh ? ' new' : '');
      if (!c.sys && !mine) {
        const n = document.createElement('small');
        n.textContent = c.name;
        el.appendChild(n);
      }
      el.appendChild(document.createTextNode(c.text));
      return el;
    };
    const sent = new Map(); // mid -> bubble shown before the server confirmed it

    $('form').onsubmit = async (e) => {
      e.preventDefault();
      const text = $('input').value.trim();
      if (!text) return;
      $('input').value = '';
      typingAt = 0;
      lastActivity = Date.now();
      const mid = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const el = bubble({ cid: session.cid, text }, true);
      sent.set(mid, el);
      append(el, true);
      if (!await send('chat', { text, mid })) {
        el.classList.add('fail');
        el.textContent = 'Gagal terkirim: ' + text;
      }
    };
    $('input').oninput = () => {
      if (!$('input').value.trim() || Date.now() - typingAt < 2500) return;
      typingAt = Date.now();
      api('typing').catch(() => {});
    };

    const self = {
      toast(text) {
        $('toast').textContent = text;
        $('toast').hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3000);
      },
      nag(name) {
        if (Date.now() - nagAt < 4000) return;
        nagAt = Date.now();
        self.toast(`Video diatur oleh ${name}`);
      },
      needTap(on) { $('tap').hidden = !on; if (on && $('panel').hidden) minimise(false); },
      typing(names) { $('typing').textContent = names.length ? `${names.join(' & ')} sedang mengetik…` : ''; },
      addChat(c, fresh) {
        if (c.mid && sent.has(c.mid)) { sent.delete(c.mid); return; }
        append(bubble(c, fresh), false);
        if (fresh && !c.sys && c.cid !== session.cid && $('panel').hidden) {
          $('badge').textContent = String(++unread);
          $('badge').hidden = false;
        }
      },
      float(em, who) {
        const el = document.createElement('div');
        el.className = 'float';
        el.style.left = (15 + Math.random() * 60) + 'vw';
        el.textContent = em;
        if (who) { const n = document.createElement('small'); n.textContent = who; el.appendChild(n); }
        sh.appendChild(el);
        setTimeout(() => el.remove(), 3000);
      },
      members(list) {
        const sig = JSON.stringify([list, host && host.cid, isHost]);
        if (sig === peopleSig) return; // unchanged: don't rebuild under someone's click
        peopleSig = sig;
        $('people').textContent = '';
        list.forEach((m) => {
          const other = isHost && m.cid !== session.cid;
          const chip = document.createElement(other ? 'button' : 'span');
          chip.className = 'chip' + (host && host.cid === m.cid ? ' host' : '');
          chip.textContent = m.name + (m.cid === session.cid ? ' (kamu)' : '');
          if (other) {
            chip.title = `Jadikan ${m.name} host`;
            chip.onclick = () => { if (confirm(`Serahkan host ke ${m.name}?`)) send('transfer', { targetCid: m.cid }); };
          }
          $('people').appendChild(chip);
        });
      },
      status(text) {
        $('title').textContent = 'Nobar ' + SITE.name;
        if (text) { $('status').textContent = text; return; }
        const has = remote && SITE.owns(remote.videoId);
        if (SITE.ad()) { $('status').textContent = isHost ? 'Iklan dulu, videonya menunggu' : 'Iklan dulu, nanti menyusul'; return; }
        $('status').textContent = !has
          ? (isHost ? `Pilih video apa saja di ${SITE.name}, pasanganmu otomatis ikut.` : 'Menunggu host membuka video…')
          : `${remote.playing ? 'Diputar' : 'Dijeda'} di ${fmt(expectedPos(remote))}, ${isHost ? 'kamu yang mengatur' : 'mengikuti ' + (host ? host.name : 'host')}`;
      },
      destroy() { document.removeEventListener('fullscreenchange', mount); root.remove(); }
    };
    return self;
  }

  // ---------- Start / stop ----------
  function start(s) {
    if (running) stop(false);
    session = s;
    running = true;
    isHost = false; host = null; remote = null; playlist = []; index = -1; epoch = null; lastRev = -1;
    lastChatT = 0; lastReactT = 0; primed = false; adopted = null; leavingTo = ''; bestRtt = Infinity; pushing = false;
    loadFont();
    ui = buildUi();
    ui.status('Menghubungkan…');
    const me = session;
    const on = () => running && session === me;

    const hello = () => api('hello').catch(() => { if (on()) ui.status('Koneksi terputus, mencoba lagi…'); });
    const loop = async () => {
      if (!on()) return;
      if (!alive()) { stop(false); return; }
      try { await api(); } catch (e) { if (on()) ui.status('Koneksi terputus, mencoba lagi…'); }
      if (on()) timers.push(setTimeout(loop, Date.now() - lastActivity < 15000 ? FAST_POLL_MS : POLL_MS));
    };
    hello().then(() => { if (on()) loop(); });
    timers.push(setInterval(hello, HELLO_MS));
    timers.push(setInterval(() => { if (on()) sync(); }, 500));
  }

  function stop(leave) {
    if (!running) return;
    if (leave) api('leave').catch(() => {});
    running = false;
    timers.forEach(clearTimeout);
    timers = [];
    ui.destroy();
  }

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg.type === 'NOBAR_BEGIN') { if ((msg.session.site || 'bili') === siteKey) start(msg.session); reply({ ok: true }); }
    if (msg.type === 'NOBAR_END') { stop(true); reply({ ok: true }); }
  });

  // Page navigated or refreshed: pick the room up again
  chrome.runtime.sendMessage({ type: 'NOBAR_GET' }).then((r) => { if (r && r.session && (r.session.site || 'bili') === siteKey && !running) start(r.session); }).catch(() => {});
})();
