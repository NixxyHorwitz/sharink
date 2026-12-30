// extension/popup-nobar.js - Nobar: pick an app, see who is playing, join or become host.
// Both sides already share the Pair Code, so there is nothing else to fill in.
(() => {
  const SITES = {
    yt: {
      name: 'YouTube', home: 'https://www.youtube.com/', room: (c) => c, // same room as the website's watch page
      video: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/watch' && /^[\w-]{11}$/.test(u.searchParams.get('v') || ''),
      here: (u) => u.hostname === 'www.youtube.com',
      owns: (id) => /^[\w-]{11}$/.test(id || ''),
      url: (id) => 'https://www.youtube.com/watch?v=' + id,
      thumb: (p) => `https://i.ytimg.com/vi/${p.videoId}/mqdefault.jpg`
    },
    bili: {
      name: 'Bilibili', home: 'https://www.bilibili.tv/id', room: (c) => 'BS_' + c,
      video: (u) => u.hostname === 'www.bilibili.tv' && /^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?(video|play)\/\d+/i.test(u.pathname),
      here: (u) => u.hostname === 'www.bilibili.tv',
      owns: (id) => String(id || '').startsWith('bili:'),
      url: (id) => 'https://www.bilibili.tv/id/' + id.slice(5),
      thumb: (p) => p.thumb || ''
    }
  };

  let me = '';
  let server = 'https://sharink.vercel.app';
  let picked = '';
  let session = null;        // this tab's running nobar, if any
  const rooms = {};          // site -> snapshot, or { failed: true }

  const code = () => $('codeNow').textContent.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 28);
  const random = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  const tabUrl = () => { try { return new URL(currentTab.url); } catch (e) { return new URL('about:blank'); } };

  function state(site) {
    const d = rooms[site];
    const people = (d && d.members) || [];
    const playing = !!(people.length && d.state && SITES[site].owns(d.state.videoId));
    const host = people.length ? ((d.host && people.some(p => p.cid === d.host.cid) && d.host.name) || people[0].name) : '';
    return { d, people, playing, host };
  }

  async function load(site) {
    try {
      const res = await fetch(`${server}/api/watch?room=${encodeURIComponent(SITES[site].room(code()))}&_=${Date.now()}`, { cache: 'no-store' });
      const d = await res.json();
      rooms[site] = d.success ? d : { failed: true };
    } catch (e) { rooms[site] = { failed: true }; }
  }

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  function renderApps() {
    document.querySelectorAll('.app').forEach((b) => {
      const s = state(b.dataset.site);
      b.classList.toggle('picked', b.dataset.site === picked);
      b.setAttribute('aria-pressed', String(b.dataset.site === picked));
      b.classList.toggle('on', s.people.length > 0);
      b.querySelector('small').textContent = !s.d ? '…' : s.d.failed ? 'tidak terhubung'
        : s.playing ? `${s.host} lagi nonton` : s.people.length ? `${s.host} lagi nunggu` : 'belum ada yang main';
    });
    // Shortcut on the main view when the other one is already watching
    const live = ['yt', 'bili'].find(k => state(k).people.some(p => p.name !== me) && !(session && session.site === k));
    $('nobarLive').hidden = !live;
    if (live) {
      const s = state(live);
      const text = el('span', '', `${s.host} lagi nobar ${SITES[live].name}`);
      $('nobarLive').replaceChildren(text, el('b', '', 'Lihat'));
      $('nobarLive').onclick = () => { picked = live; openView(); };
    }
  }

  function nowCard(who, title, thumb, stateText) {
    const box = el('div', 'now');
    if (thumb) {
      const t = el('div', 'now-thumb');
      const img = el('img');
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => t.remove());
      img.src = thumb;
      t.append(img);
      if (stateText) t.append(el('span', 'now-state', stateText));
      box.append(t);
    }
    if (title) box.append(el('div', 'now-title', title));
    box.append(who);
    return box;
  }

  function whoLine(name, rest) {
    const p = el('p', 'now-who');
    if (name) p.append(el('b', '', name), ' ');
    p.append(rest);
    return p;
  }

  function renderRoom() {
    $('room').hidden = !picked;
    if (!picked) return;
    const site = SITES[picked];
    const s = state(picked);
    const go = $('btnGo');
    const hint = $('roomHint');
    $('roomError').textContent = '';
    hint.textContent = '';
    go.hidden = false;
    go.disabled = false;

    if (session && session.site === picked) {
      $('roomBody').replaceChildren(nowCard(whoLine('', 'Tab ini sedang nobar.'), '', ''));
      go.textContent = 'Keluar dari nobar';
      go.onclick = async () => {
        await chrome.runtime.sendMessage({ type: 'NOBAR_STOP', tabId: currentTab.id });
        session = null;
        refresh();
      };
      return;
    }
    if (!s.d || s.d.failed) {
      $('roomBody').replaceChildren(nowCard(whoLine('', s.d ? 'Server tidak bisa dihubungi. Cek internetmu.' : 'Mengecek siapa yang main…'), '', ''));
      go.hidden = !s.d;
      go.textContent = 'Coba lagi';
      go.onclick = () => { delete rooms[picked]; renderRoom(); refresh(); };
      return;
    }

    if (s.people.length) {
      const st = s.d.state;
      const pos = st.pos + (st.playing ? Math.max(0, (s.d.serverTime - st.at) / 1000) : 0);
      const mm = `${Math.floor(pos / 60)}:${String(Math.floor(pos % 60)).padStart(2, '0')}`;
      $('roomBody').replaceChildren(s.playing
        ? nowCard(whoLine(s.host, 'jadi host'), st.title, site.thumb(s.d.playlist[s.d.index] || st), `${st.playing ? 'Diputar' : 'Dijeda'} di ${mm}`)
        : nowCard(whoLine(s.host, 'sudah di sini, belum memilih video.'), '', ''));
      go.textContent = `Gabung sama ${s.host}`;
      hint.textContent = 'Videonya terbuka sendiri di detik yang sama.';
      go.onclick = () => begin(site, s.playing ? site.url(st.videoId) : site.home);
      return;
    }

    if (site.video(tabUrl())) {
      const pic = window.SharinkCard.youtubeId(tabUrl());
      $('roomBody').replaceChildren(nowCard(whoLine('', 'Belum ada yang main. Mulai dari video yang kamu buka ini?'), currentTab.title.replace(/ - (YouTube|Bstation)$/, ''),
        pic ? site.thumb({ videoId: pic }) : details.image));
      go.textContent = 'Jadi host, putar ini';
      go.onclick = () => begin(site, '');
    } else {
      $('roomBody').replaceChildren(nowCard(whoLine('', 'Belum ada yang main. Jadi host, lalu pilih videonya.'), '', ''));
      go.textContent = `Jadi host, buka ${site.name}`;
      go.onclick = () => begin(site, site.here(tabUrl()) ? '' : site.home);
    }
    hint.textContent = 'Pasanganmu akan melihat kamu di sini dan bisa langsung gabung.';
  }

  async function begin(site, url) {
    if (!me) {
      $('roomError').textContent = 'Pilih dulu kamu siapa di bawah.';
      return;
    }
    $('btnGo').disabled = true;
    const c = code();
    const s = { site: picked, room: site.room(c), code: c, name: me, cid: 'x_' + random().slice(0, 16), secret: random(), hostKey: '', server };
    // Reuse this tab when it is already on that site, otherwise open a new one
    const target = !url || site.here(tabUrl()) ? { tabId: currentTab.id } : { url };
    const r = await chrome.runtime.sendMessage({ type: 'NOBAR_START', session: s, ...target }).catch(() => null);
    if (r && r.ok) { window.close(); return; }
    $('btnGo').disabled = false;
    $('roomError').textContent = 'Nobar belum bisa dimulai. Coba lagi.';
  }

  function renderMe() {
    document.querySelectorAll('.me button').forEach((b) => {
      b.classList.toggle('picked', b.dataset.name === me);
      b.setAttribute('aria-pressed', String(b.dataset.name === me));
    });
  }

  async function refresh() {
    await tabReady;
    const r = currentTab ? await chrome.runtime.sendMessage({ type: 'NOBAR_GET', tabId: currentTab.id }).catch(() => null) : null;
    session = r && r.session && SITES[r.session.site] && SITES[r.session.site].here(tabUrl()) ? r.session : null;
    await Promise.all(['yt', 'bili'].map(load));
    renderApps();
    renderRoom();
  }

  function openView() {
    // Start on the most likely app: running here, someone already there, or the open site
    if (!picked) {
      picked = (session && session.site) || ['yt', 'bili'].find(k => state(k).people.length) || ['yt', 'bili'].find(k => SITES[k].here(tabUrl())) || '';
    }
    $('viewHome').hidden = true;
    $('viewNobar').hidden = false;
    renderApps();
    renderRoom();
  }

  $('btnNobar').addEventListener('click', openView);
  $('btnBack').addEventListener('click', () => { $('viewNobar').hidden = true; $('viewHome').hidden = false; });
  document.querySelectorAll('.app').forEach(b => b.addEventListener('click', () => { picked = b.dataset.site; renderApps(); renderRoom(); }));
  document.querySelectorAll('.me button').forEach(b => b.addEventListener('click', () => {
    me = b.dataset.name;
    chrome.storage.local.set({ nobarName: me });
    renderMe();
    renderApps();
    $('roomError').textContent = '';
  }));
  document.addEventListener('sharink-code', refresh);

  (async () => {
    const s = await chrome.storage.local.get(['serverUrl', 'nobarName']);
    server = (s.serverUrl || server).trim().replace(/^ws/, 'http').replace(/\/+$/, '');
    me = ['Fahri', 'Jihan'].find(n => n.toLowerCase() === String(s.nobarName || '').trim().toLowerCase()) || '';
    renderMe();
    await refresh();
    setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  })();
})();
