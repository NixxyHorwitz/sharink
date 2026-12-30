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

function feedback(kind, text) {
  $('sendFeedback').className = 'feedback ' + kind;
  $('sendFeedback').textContent = text;
  clearTimeout(feedback.t);
  if (kind === 'success') feedback.t = setTimeout(() => { $('sendFeedback').textContent = ''; }, 3500);
}

// ---------- This tab ----------
function renderTab() {
  if (!currentTab) return;
  const link = { url: currentTab.url, title: currentTab.title, icon: currentTab.favIconUrl, ...details };
  $('currentTab').replaceChildren(linkCard(link, { meta: '' }));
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
    feedback('success', 'Terkirim ke kesayangan kamu.');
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
  if (url && await send({ url, title: url })) $('manualUrlInput').value = '';
});

// ---------- History ----------
async function loadHistory() {
  const { receivedLinks = [], sentLinks = [] } = await chrome.storage.local.get(['receivedLinks', 'sentLinks']);
  $('receivedCount').textContent = receivedLinks.length;
  $('sentCount').textContent = sentLinks.length;
  const received = activeHistoryTab === 'received';
  const items = received ? receivedLinks : sentLinks;
  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'history-empty';
    p.textContent = received ? 'Belum ada link dari pasanganmu.' : 'Kamu belum mengirim link.';
    $('historyList').replaceChildren(p);
    return;
  }
  $('historyList').replaceChildren(...items.slice(0, 20).map(l =>
    linkCard(l, { href: true, ...(received ? {} : { meta: window.SharinkCard.when(l.timestamp) }) })));
}

function pickHistory(which) {
  activeHistoryTab = which;
  $('tabReceivedBtn').classList.toggle('active', which === 'received');
  $('tabSentBtn').classList.toggle('active', which === 'sent');
  loadHistory();
}
$('tabReceivedBtn').addEventListener('click', () => pickHistory('received'));
$('tabSentBtn').addEventListener('click', () => pickHistory('sent'));
chrome.storage.onChanged.addListener((c) => { if (c.receivedLinks || c.sentLinks) loadHistory(); });

// ---------- Code ----------
function showCode(code) {
  $('inputPairCode').value = code;
  $('codeNow').textContent = code;
}

async function saveCode() {
  const code = $('inputPairCode').value.trim().toUpperCase();
  if (!code) { $('pairStatus').textContent = 'Isi kodenya dulu.'; return; }
  showCode(code);
  await chrome.storage.local.set({ pairCode: code });
  chrome.runtime.sendMessage({ type: 'RECONNECT' });
  $('pairStatus').textContent = 'Tersimpan. Pakai kode ini juga di laptop pasanganmu.';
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
  }
  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (s) => {
    const on = !!(s && (s.wsConnected || s.pollingActive));
    $('connectionStatus').classList.toggle('connected', on);
    $('connectionBadge').textContent = on ? 'Terhubung' : 'Tidak terhubung';
  });
  loadHistory();
})();
const tabReady = initTab();
