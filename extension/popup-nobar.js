// extension/popup-nobar.js - "Nobar Bilibili" card in the popup
(() => {
  const $ = (id) => document.getElementById(id);
  const BUTTONS = ['btnNobarStart', 'btnNobarJoin', 'btnNobarOpen', 'btnNobarStop'];
  let tab = null;
  let settings = {};
  let roomVideo = null;

  const show = (...ids) => {
    BUTTONS.forEach(id => { $(id).hidden = !ids.includes(id); });
    // The name only matters when about to watch
    $('nobarAs').hidden = !ids.some(id => id === 'btnNobarStart' || id === 'btnNobarJoin');
  };
  const onBili = () => /^https:\/\/www\.bilibili\.tv\//.test((tab && tab.url) || '');
  const onVideo = () => /^https:\/\/www\.bilibili\.tv\/(?:[a-z]{2}(?:-[a-z]+)?\/)?(video|play)\/\d+/i.test((tab && tab.url) || '');
  const random = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');

  // Same code as Pair Code. The prefix keeps Bilibili rooms apart from the YouTube rooms on the website.
  const code = () => $('inputPairCode').value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 28);
  const roomFor = (c) => 'BS_' + c;
  const server = () => (settings.serverUrl || 'https://sharink.vercel.app').trim().replace(/^ws/, 'http').replace(/\/+$/, '');

  async function begin(target) {
    const name = $('nobarName').value.trim().slice(0, 24);
    if (!name) { $('nobarInfo').textContent = 'Isi nama kamu dulu ya.'; $('nobarName').focus(); return; }
    if (!code()) { $('nobarInfo').textContent = 'Isi kode pasangan dulu ya.'; $('inputPairCode').focus(); return; }
    await chrome.storage.local.set({ nobarName: name });
    const session = { room: roomFor(code()), code: code(), name, cid: 'x_' + random().slice(0, 16), secret: random(), hostKey: '', server: server() };
    const r = await chrome.runtime.sendMessage({ type: 'NOBAR_START', session, ...target });
    if (r && r.ok) window.close();
    else $('nobarInfo').textContent = 'Gagal memulai nobar. Coba lagi.';
  }

  async function refresh() {
    const c = code();
    const current = tab ? await chrome.runtime.sendMessage({ type: 'NOBAR_GET', tabId: tab.id }).catch(() => null) : null;
    if (current && current.session && onBili()) {
      $('nobarInfo').textContent = 'Tab ini sedang nobar.';
      show('btnNobarStop');
      return;
    }

    roomVideo = null;
    let people = [];
    let title = '';
    let failed = false;
    try {
      const res = await fetch(`${server()}/api/watch?room=${encodeURIComponent(roomFor(c))}`, { cache: 'no-store' });
      const d = await res.json();
      people = d.members || [];
      if (d.state && String(d.state.videoId || '').startsWith('bili:')) {
        roomVideo = d.state.videoId;
        title = d.state.title;
      }
    } catch (e) { failed = true; }
    if (c !== code()) return; // code changed while we were asking

    if (failed) {
      $('nobarInfo').textContent = 'Server tidak bisa dihubungi. Cek koneksi internet.';
      show();
    } else if (people.length) {
      $('nobarInfo').textContent = `${people.map(p => p.name).join(', ')} sedang nobar${title ? ': ' + title : ''}`;
      show('btnNobarJoin');
    } else if (onVideo()) {
      $('nobarInfo').textContent = 'Mulai dari video ini';
      show('btnNobarStart');
    } else {
      $('nobarInfo').textContent = onBili() ? 'Pilih videonya dulu' : 'Pilih video di bilibili.tv dulu';
      if (onBili()) show(); else show('btnNobarOpen');
    }
  }

  $('btnNobarStart').addEventListener('click', () => begin({ tabId: tab.id }));
  $('btnNobarJoin').addEventListener('click', () => {
    const url = roomVideo ? 'https://www.bilibili.tv/id/' + roomVideo.slice(5) : 'https://www.bilibili.tv/id';
    begin(onBili() ? { tabId: tab.id } : { url });
  });
  $('btnNobarOpen').addEventListener('click', () => chrome.tabs.create({ url: 'https://www.bilibili.tv/id' }));
  $('btnNobarStop').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'NOBAR_STOP', tabId: tab.id });
    refresh();
  });

  // Update notice
  const openUpdate = () => chrome.tabs.create({ url: 'update.html' });
  $('btnUpdate').addEventListener('click', openUpdate);
  $('btnCheckUpdate').addEventListener('click', openUpdate);
  $('btnCheckUpdate').textContent = `v${chrome.runtime.getManifest().version} · cek update`;
  chrome.storage.local.get(['updateVersion']).then(({ updateVersion }) => {
    if (!updateVersion || updateVersion === chrome.runtime.getManifest().version) return;
    $('btnUpdate').textContent = `Update ke versi ${updateVersion}`;
    $('btnUpdate').hidden = false;
  });

  let timer = 0;
  const later = () => { clearTimeout(timer); timer = setTimeout(refresh, 400); };
  $('inputPairCode').addEventListener('input', later);
  $('btnRandomCode').addEventListener('click', later);

  (async () => {
    settings = await chrome.storage.local.get(['serverUrl', 'pairCode', 'nobarName']);
    if (!$('inputPairCode').value) $('inputPairCode').value = settings.pairCode || 'FAHRI-JIHAN';
    $('nobarName').value = settings.nobarName || '';
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    refresh();
  })();
})();
