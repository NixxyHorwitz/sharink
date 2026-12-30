// extension/nobar.js - watch bilibili.tv together, directly on bilibili.tv.
// Runs on every bilibili.tv tab but stays completely idle until this tab has joined a room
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
  const isBili = (id) => String(id || '').startsWith('bili:');
  const urlFor = (id) => 'https://www.bilibili.tv/id/' + id.slice(5);

  function pageId() {
    const m = location.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?(video\/\d+|play\/\d+(?:\/\d+)?)/i);
    return m ? 'bili:' + m[1].toLowerCase() : null;
  }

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
    try { return await api(action, extra); } catch (e) { ui.toast('⚠️ ' + e.message); return null; }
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
      ui.toast(isHost ? '👑 Kamu sekarang host' : `👑 Host sekarang ${host ? host.name : 'orang lain'}`);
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
    let best = null;
    let area = -1;
    document.querySelectorAll('video').forEach((v) => {
      const r = v.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = v; }
    });
    video = best;
    if (!video || video === boundVideo) return;
    boundVideo = video;
    const v = video;
    ['play', 'pause', 'seeked', 'ended'].forEach(ev => v.addEventListener(ev, () => {
      if (running && v === video) onPlayer(ev);
    }));
  }

  const ready = () => !!(video && Number.isFinite(video.duration) && video.duration > 0);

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
    ui.toast('🎬 Membuka video room…');
    location.href = urlFor(id);
  }

  async function hostPush(playing) {
    if (!isHost || !ready() || adopted !== pageId()) return;
    lastHostPush = Date.now();
    const pos = video.currentTime;
    remote = { ...remote, playing, pos, at: Date.now() + clockOffset };
    await send(playing ? 'play' : 'pause', { pos });
  }

  function onPlayer(ev) {
    if (!remote || isQuiet() || leavingTo) return;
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
    if (next && isBili(next.videoId)) {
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
        d = await send('load', { videoId: id, pos: ready() ? video.currentTime : 0 });
      }
      if (!d) return;
      const got = d.state.videoId;
      if (got !== id && isBili(got)) { goTo(got); return; } // series link pinned to one episode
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
    if (!ready()) return;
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
    if (!isBili(remote.videoId)) return;
    if (pageId() !== remote.videoId) { goTo(remote.videoId); return; }
    if (!ready() || isQuiet() || video.seeking) return;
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

  // ---------- Panel ----------
  function buildUi() {
    const root = document.createElement('div');
    root.id = 'sharink-nobar';
    root.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    const sh = root.attachShadow({ mode: 'open' });
    sh.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: system-ui, "Segoe UI", sans-serif; }
        [hidden] { display: none !important; }
        .panel { width: 300px; background: #fff; color: #1e293b; border-radius: 16px; overflow: hidden;
          box-shadow: 0 12px 36px rgba(0,0,0,.35); display: flex; flex-direction: column; font-size: 13px; }
        .head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; color: #fff;
          background: linear-gradient(135deg,#f43f5e,#db2777); }
        .head b { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        button { font: inherit; border: 0; cursor: pointer; }
        .head button { width: 30px; height: 30px; border-radius: 8px; background: rgba(255,255,255,.2); color: #fff; font-size: 14px; }
        .head button:hover { background: rgba(255,255,255,.35); }
        .info { padding: 8px 12px; background: #fff1f2; font-size: 12px; color: #9f1239; }
        .people { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
        .chip { background: #fff; border: 1px solid #fecdd3; border-radius: 99px; padding: 3px 9px; font-size: 12px; color: #1e293b; }
        button.chip:hover { border-color: #f43f5e; }
        .list { height: 210px; overflow-y: auto; overscroll-behavior: contain; padding: 8px 10px; display: flex; flex-direction: column; gap: 4px; }
        .empty { margin: auto; color: #64748b; text-align: center; }
        .msg { max-width: 85%; align-self: flex-start; background: #f1f5f9; border-radius: 12px 12px 12px 4px; padding: 6px 10px; overflow-wrap: anywhere; line-height: 1.35; }
        .msg.mine { align-self: flex-end; background: #f43f5e; color: #fff; border-radius: 12px 12px 4px 12px; }
        .msg.fail { opacity: .55; }
        .msg small { display: block; font-size: 11px; font-weight: 700; color: #e11d48; }
        .sys { align-self: center; text-align: center; font-size: 11px; color: #64748b; padding: 2px 6px; overflow-wrap: anywhere; }
        .new { animation: in .25s ease both; }
        @keyframes in { from { opacity: 0; transform: translateY(8px); } }
        .typing { height: 18px; padding: 0 12px; font-size: 11px; color: #64748b; }
        .emojis { display: flex; justify-content: space-between; padding: 0 8px; }
        .emojis button { background: none; font-size: 19px; width: 40px; height: 34px; border-radius: 8px; }
        .emojis button:hover { background: #fff1f2; }
        form { display: flex; gap: 6px; padding: 8px 10px 10px; }
        input { flex: 1; min-width: 0; font: inherit; font-size: 13px; color: #1e293b; background: #f8fafc; border: 1px solid #fecdd3; border-radius: 99px; padding: 8px 12px; outline: none; }
        input:focus { border-color: #f43f5e; }
        form button { background: #f43f5e; color: #fff; border-radius: 99px; padding: 0 14px; font-weight: 700; }
        .pill { display: flex; align-items: center; gap: 6px; margin-left: auto; padding: 10px 14px; border-radius: 99px; color: #fff; font-size: 13px; font-weight: 700;
          background: linear-gradient(135deg,#f43f5e,#db2777); box-shadow: 0 6px 20px rgba(0,0,0,.35); }
        .badge { background: #fff; color: #e11d48; border-radius: 99px; padding: 0 7px; font-size: 12px; }
        .tap { width: 100%; padding: 12px; background: #1e293b; color: #fff; font-weight: 700; }
        .toast { position: absolute; right: 0; bottom: calc(100% + 8px); width: max-content; max-width: 300px; background: #1e293b; color: #fff; padding: 9px 13px; border-radius: 10px; font-size: 13px; }
        .float { position: fixed; bottom: 18vh; font-size: 40px; text-align: center; pointer-events: none; animation: up 3s ease-out forwards; }
        .float small { display: block; font-size: 11px; font-weight: 700; color: #fff; background: rgba(0,0,0,.6); border-radius: 99px; padding: 1px 7px; }
        @keyframes up { 10% { opacity: 1; } from { opacity: 0; } to { opacity: 0; transform: translateY(-45vh); } }
      </style>
      <div class="toast" id="toast" role="status" hidden></div>
      <div class="panel" id="panel">
        <div class="head">
          <b id="title"></b>
          <button id="min" title="Kecilkan" aria-label="Kecilkan">—</button>
          <button id="leave" title="Keluar dari nobar" aria-label="Keluar dari nobar">✕</button>
        </div>
        <button class="tap" id="tap" hidden>▶ Klik untuk ikut memutar</button>
        <div class="info"><div id="status">Menghubungkan…</div><div class="people" id="people"></div></div>
        <div class="list" id="list" role="log"><div class="empty" id="empty">💬 Belum ada pesan</div></div>
        <div class="typing" id="typing"></div>
        <div class="emojis" id="emojis"></div>
        <form id="form"><input id="input" maxlength="300" placeholder="Tulis pesan…" autocomplete="off" aria-label="Pesan"><button>Kirim</button></form>
      </div>
      <button class="pill" id="pill" hidden>🎬 Nobar <span class="badge" id="badge" hidden></span></button>`;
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
        el.textContent = '⚠️ Gagal terkirim: ' + text;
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
        self.toast(`👑 Video diatur oleh ${name}`);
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
          chip.className = 'chip';
          chip.textContent = (host && host.cid === m.cid ? '👑 ' : '') + m.name + (m.cid === session.cid ? ' (kamu)' : '');
          if (other) {
            chip.title = `Jadikan ${m.name} host`;
            chip.onclick = () => { if (confirm(`Serahkan host ke ${m.name}?`)) send('transfer', { targetCid: m.cid }); };
          }
          $('people').appendChild(chip);
        });
      },
      status(text) {
        $('title').textContent = '🎬 ' + session.code;
        if (text) { $('status').textContent = text; return; }
        const has = remote && isBili(remote.videoId);
        $('status').textContent = !has
          ? (isHost ? 'Buka video apa saja di Bilibili, nanti otomatis jadi video room.' : 'Menunggu host membuka video…')
          : `${remote.playing ? '▶' : '⏸'} ${fmt(expectedPos(remote))} · ${isHost ? 'kamu yang mengatur video' : 'mengikuti ' + (host ? host.name : 'host')}`;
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
    if (msg.type === 'NOBAR_BEGIN') { start(msg.session); reply({ ok: true }); }
    if (msg.type === 'NOBAR_END') { stop(true); reply({ ok: true }); }
  });

  // Page navigated or refreshed: pick the room up again
  chrome.runtime.sendMessage({ type: 'NOBAR_GET' }).then((r) => { if (r && r.session && !running) start(r.session); }).catch(() => {});
})();
