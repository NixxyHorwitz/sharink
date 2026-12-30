// extension/popup.js - main view: this tab, history, code. (Nobar is in popup-nobar.js)
const $ = (id) => document.getElementById(id);
const { linkCard } = window.SharinkCard;

let currentTab = null;
let details = {};             // title, icon, image and description of the open page
let activeHistoryTab = 'received';

function heartBurst() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const emojis = ['❤️', '💖', '💕', '🌸', '💘'];
  for (let i = 0; i < 7; i++) {
    const el = document.createElement('span');
    el.className = 'floating-heart';
    el.textContent = emojis[Math.floor(Math.random() * emojis.length)];
    el.style.left = (15 + Math.random() * 65) + '%';
    el.style.top = '190px';
    el.style.animationDelay = (i * 0.08) + 's';
    $('heartsContainer').appendChild(el);
    setTimeout(() => el.remove(), 2000);
  }
}

// Progress and success show on the button itself, so nothing jumps; only errors need a line
function feedback(kind, text) {
  const error = kind === 'error';
  $('btnSendCurrentTab').querySelector('span').textContent = error || !text ? 'Kirim tab ini' : text;
  $('sendFeedback').className = 'feedback error';
  $('sendFeedback').textContent = error ? text : '';
  loadHistory();
  clearTimeout(feedback.t);
  if (kind === 'success') feedback.t = setTimeout(() => feedback('', ''), 2500);
}

// ---------- Photos ----------
document.querySelectorAll('[data-photo]').forEach(b => b.addEventListener('click', () => {
  $('photoView').firstElementChild.src = b.dataset.photo;
  $('photoView').hidden = false;
  $('photoView').focus();
}));
$('photoView').addEventListener('click', () => { $('photoView').hidden = true; });

// ---------- This tab ----------
function renderTab() {
  if (!currentTab) return;
  const link = { url: currentTab.url, title: currentTab.title, icon: currentTab.favIconUrl, ...details };
  $('currentTab').replaceChildren(linkCard(link, { meta: '', big: true }));
}

const sendable = () => /^https?:/i.test((currentTab && currentTab.url) || '');

async function initTab() {
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!currentTab) return;
  renderTab();
  $('btnSendCurrentTab').disabled = !sendable();
  if (!sendable()) { $('btnSendCurrentTab').title = 'Halaman browser ini tidak bisa dikirim'; return; }
  const r = await chrome.runtime.sendMessage({ type: 'TAB_DETAILS', tabId: currentTab.id }).catch(() => null);
  if (r && r.details) { details = r.details; renderTab(); }
}

async function send(message) {
  feedback('', 'Mengirim…');
  const r = await chrome.runtime.sendMessage({ type: 'SEND_ACTIVE_TAB', ...message }).catch(e => ({ error: e.message }));
  if (r && r.success) {
    heartBurst();
    feedback('success', 'Terkirim ♥');
    setTimeout(loadHistory, 200);
    return true;
  }
  feedback('error', 'Gagal terkirim: ' + ((r && r.error) || 'server tidak bisa dihubungi'));
  return false;
}

$('btnSendCurrentTab').addEventListener('click', async () => {
  $('btnSendCurrentTab').disabled = true;
  await send({ url: currentTab.url, title: currentTab.title, details });
  $('btnSendCurrentTab').disabled = false;
});

$('manualForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('manualUrlInput').value.trim();
  if (!url) return;
  if (await send({ url, title: url })) {
    $('manualUrlInput').value = '';
    activeHistoryTab = 'sent';
    document.querySelectorAll('[data-tab]').forEach(o => o.classList.toggle('active', o.dataset.tab === 'sent'));
  } else {
    showView('viewHome'); // the error is shown there
  }
});

// ---------- History ----------
const MAX_POPUP = 600; // browsers cut popups off (or scroll them) beyond this

async function loadHistory() {
  const { receivedLinks = [], sentLinks = [] } = await chrome.storage.local.get(['receivedLinks', 'sentLinks']);
  document.querySelectorAll('.receivedCount').forEach(e => { e.textContent = receivedLinks.length; });
  document.querySelectorAll('.sentCount').forEach(e => { e.textContent = sentLinks.length; });
  const received = activeHistoryTab === 'received';
  const items = received ? receivedLinks : sentLinks;
  const rows = (n) => {
    if (items.length) {
      return items.slice(0, n).map(l => linkCard(l, { href: true, ...(received ? {} : { meta: window.SharinkCard.when(l.timestamp) }) }));
    }
    const p = document.createElement('p');
    p.className = 'history-empty';
    p.textContent = received ? 'Belum ada link dari pasanganmu.' : 'Kamu belum mengirim link.';
    return [p];
  };
  $('allList').replaceChildren(...rows(50));
  $('historyList').replaceChildren(...rows(3));
  fitHistory();
}

// Show as many whole rows as fit; the rest is one click away, never half a row
function fitHistory() {
  const list = $('historyList');
  const tooTall = () => $('viewHome').offsetHeight > MAX_POPUP;
  const top = document.querySelector('.top');
  top.classList.remove('short');
  // Links go first ("Lihat semua" still has them), your photos only as a last resort
  while (list.children.length && tooTall()) list.lastElementChild.remove();
  top.classList.toggle('short', tooTall());
  $('btnAll').hidden = false;
}

document.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => {
  activeHistoryTab = b.dataset.tab;
  document.querySelectorAll('[data-tab]').forEach(o => o.classList.toggle('active', o.dataset.tab === activeHistoryTab));
  loadHistory();
}));
chrome.storage.onChanged.addListener((c) => { if (c.receivedLinks || c.sentLinks) loadHistory(); });

function showView(id) {
  ['viewHome', 'viewAll', 'viewNobar'].forEach(v => { $(v).hidden = v !== id; });
  if (id === 'viewHome') loadHistory();
}
$('btnAll').addEventListener('click', () => showView('viewAll'));
document.querySelectorAll('.back').forEach(b => b.addEventListener('click', () => showView('viewHome')));

// ---------- Code ----------
function showCode(code) {
  $('inputPairCode').value = code;
}

async function saveCode() {
  const code = $('inputPairCode').value.trim().toUpperCase();
  if (!code) { $('pairStatus').textContent = 'Isi kodenya dulu.'; return; }
  showCode(code);
  await chrome.storage.local.set({ pairCode: code });
  chrome.runtime.sendMessage({ type: 'RECONNECT' });
  $('pairStatus').textContent = 'Tersimpan. Samakan di laptop pasangan.';
  clearTimeout(saveCode.t);
  saveCode.t = setTimeout(() => { $('pairStatus').textContent = ''; }, 4000);
  document.dispatchEvent(new Event('sharink-code'));
}
$('btnSavePairCode').addEventListener('click', saveCode);
$('btnRandomCode').addEventListener('click', () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  $('inputPairCode').value = 'LOVE-' + [...crypto.getRandomValues(new Uint8Array(4))].map(n => chars[n % chars.length]).join('');
  saveCode();
});

// ---------- Footer ----------
$('btnOpenOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
const openUpdate = () => chrome.tabs.create({ url: 'update.html' });
$('btnUpdate').addEventListener('click', openUpdate);
$('btnCheckUpdate').addEventListener('click', openUpdate);
$('btnCheckUpdate').textContent = `v${chrome.runtime.getManifest().version} · cek update`;

(async () => {
  const { pairCode, updateVersion } = await chrome.storage.local.get(['pairCode', 'updateVersion']);
  showCode(pairCode || 'FAHRI-JIHAN');
  if (!pairCode) {
    await chrome.storage.local.set({ pairCode: 'FAHRI-JIHAN' });
    chrome.runtime.sendMessage({ type: 'RECONNECT' });
  }
  if (updateVersion && updateVersion !== chrome.runtime.getManifest().version) {
    $('btnUpdate').textContent = `Update ke versi ${updateVersion}`;
    $('btnUpdate').hidden = false;
    $('btnCheckUpdate').hidden = true;
  }
  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (s) => {
    const on = !!(s && (s.wsConnected || s.pollingActive));
    $('connectionStatus').classList.toggle('connected', on);
    $('connectionBadge').textContent = on ? 'Terhubung' : 'Tidak terhubung';
  });
  loadHistory();
})();
const tabReady = initTab();
