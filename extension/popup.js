// extension/popup.js
let currentTab = null;
let activeHistoryTab = 'received';

const connectionStatus = document.getElementById('connectionStatus');
const connectionBadge = document.getElementById('connectionBadge');
const btnOpenOptions = document.getElementById('btnOpenOptions');
const currentTabTitle = document.getElementById('currentTabTitle');
const currentTabUrl = document.getElementById('currentTabUrl');
const btnSendCurrentTab = document.getElementById('btnSendCurrentTab');
const sendFeedback = document.getElementById('sendFeedback');
const inputPairCode = document.getElementById('inputPairCode');
const btnSavePairCode = document.getElementById('btnSavePairCode');
const btnRandomCode = document.getElementById('btnRandomCode');
const pairStatus = document.getElementById('pairStatus');
const manualUrlInput = document.getElementById('manualUrlInput');
const manualForm = document.getElementById('manualForm');
const tabReceivedBtn = document.getElementById('tabReceivedBtn');
const tabSentBtn = document.getElementById('tabSentBtn');
const historyList = document.getElementById('historyList');
const receivedCount = document.getElementById('receivedCount');
const sentCount = document.getElementById('sentCount');
const heartsContainer = document.getElementById('heartsContainer');
const bannerImg = document.getElementById('bannerImg');

// Banner image toggle / interactive switch
if (bannerImg) {
  const bannerImages = ['couple.jpg', 'jihan.jpg', 'fahri.jpg'];
  let bannerIdx = 0;

  bannerImg.style.cursor = 'pointer';
  bannerImg.title = 'Klik untuk ganti foto';

  bannerImg.addEventListener('click', () => {
    bannerIdx = (bannerIdx + 1) % bannerImages.length;
    bannerImg.style.opacity = '0.5';
    setTimeout(() => {
      bannerImg.src = bannerImages[bannerIdx];
      bannerImg.style.opacity = '1';
    }, 120);
  });
}

// Heart burst animation
function triggerHeartBurst() {
  const emojis = ['❤️', '💖', '💕', '✨', '🌸', '💘'];
  for (let i = 0; i < 7; i++) {
    const el = document.createElement('span');
    el.className = 'floating-heart';
    el.textContent = emojis[Math.floor(Math.random() * emojis.length)];
    el.style.left = (35 + Math.random() * 35) + '%';
    el.style.top = '120px';
    el.style.animationDelay = (i * 0.08) + 's';
    heartsContainer.appendChild(el);

    setTimeout(() => {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 1500);
  }
}

// Initialize popup
async function init() {
  // 1. Get current active tab
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      currentTab = tab;
      currentTabTitle.textContent = tab.title || 'Tab Tanpa Judul';
      currentTabUrl.textContent = tab.url || '';
    }
  } catch (e) {
    currentTabTitle.textContent = 'Siap mengirim link';
  }

  // 2. Load stored settings & history
  chrome.storage.local.get(['pairCode', 'serverUrl', 'receivedLinks', 'sentLinks'], (res) => {
    // If no pair code set yet, default to sweet couple code FAHRI-JIHAN
    const initialCode = res.pairCode || 'FAHRI-JIHAN';
    inputPairCode.value = initialCode;

    if (!res.pairCode) {
      // Auto-save default code so user doesn't even need to type!
      chrome.storage.local.set({ pairCode: initialCode }, () => {
        chrome.runtime.sendMessage({ type: 'RECONNECT' });
      });
    }

    updateHistory(res.receivedLinks || [], res.sentLinks || []);
  });

  // 3. Check connection status with background worker
  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, showConnection);
}

function showConnection(status) {
  const on = !!(status && (status.wsConnected || status.pollingActive));
  connectionStatus.classList.toggle('connected', on);
  connectionBadge.textContent = on ? 'Terhubung' : 'Tidak terhubung';
}

// Open Options Page
btnOpenOptions.addEventListener('click', () => {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    window.open(chrome.runtime.getURL('options.html'));
  }
});

// Save Pair Code
btnSavePairCode.addEventListener('click', () => {
  const code = inputPairCode.value.trim().toUpperCase();
  if (!code) {
    pairStatus.textContent = 'Isi kodenya dulu.';
    return;
  }

  chrome.storage.local.set({ pairCode: code }, () => {
    pairStatus.textContent = 'Tersimpan. Pakai kode ini juga di laptop pasanganmu.';
    chrome.runtime.sendMessage({ type: 'RECONNECT' });
    setTimeout(() => {
      chrome.runtime.sendMessage({ type: 'GET_STATUS' }, showConnection);
    }, 1000);
  });
});

// Random Code Generator
btnRandomCode.addEventListener('click', () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'LOVE-';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  inputPairCode.value = code;
  btnSavePairCode.click();
});

// Send Current Active Tab
btnSendCurrentTab.addEventListener('click', async () => {
  if (!currentTab || !currentTab.url) return;

  triggerHeartBurst();
  btnSendCurrentTab.disabled = true;
  sendFeedback.className = 'feedback';
  sendFeedback.textContent = 'Mengirim…';

  chrome.runtime.sendMessage({
    type: 'SEND_ACTIVE_TAB',
    url: currentTab.url,
    title: currentTab.title
  }, (response) => {
    btnSendCurrentTab.disabled = false;
    if (response?.success) {
      sendFeedback.className = 'feedback success';
      sendFeedback.textContent = 'Terkirim ke kesayangan kamu.';
      // Refresh sent list
      chrome.storage.local.get(['receivedLinks', 'sentLinks'], (res) => {
        updateHistory(res.receivedLinks || [], res.sentLinks || []);
      });
      setTimeout(() => { sendFeedback.textContent = ''; }, 3500);
    } else {
      sendFeedback.className = 'feedback error';
      sendFeedback.textContent = 'Gagal terkirim: ' + (response?.error || 'server tidak bisa dihubungi');
    }
  });
});

// Send Manual URL
manualForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const url = manualUrlInput.value.trim();
  if (!url) return;

  triggerHeartBurst();
  chrome.runtime.sendMessage({
    type: 'SEND_ACTIVE_TAB',
    url,
    title: url
  }, (response) => {
    if (response?.success) {
      manualUrlInput.value = '';
      sendFeedback.className = 'feedback success';
      sendFeedback.textContent = 'Terkirim ke kesayangan kamu.';
      setTimeout(() => { sendFeedback.textContent = ''; }, 3000);
    } else {
      sendFeedback.className = 'feedback error';
      sendFeedback.textContent = 'Gagal terkirim: ' + (response?.error || 'server tidak bisa dihubungi');
    }
  });
});

// Tab Switcher
tabReceivedBtn.addEventListener('click', () => {
  activeHistoryTab = 'received';
  tabReceivedBtn.classList.add('active');
  tabSentBtn.classList.remove('active');
  loadHistoryView();
});

tabSentBtn.addEventListener('click', () => {
  activeHistoryTab = 'sent';
  tabSentBtn.classList.add('active');
  tabReceivedBtn.classList.remove('active');
  loadHistoryView();
});

function updateHistory(received, sent) {
  receivedCount.textContent = received.length;
  sentCount.textContent = sent.length;
  loadHistoryView();
}

function loadHistoryView() {
  chrome.storage.local.get(['receivedLinks', 'sentLinks'], (res) => {
    const list = activeHistoryTab === 'received' ? (res.receivedLinks || []) : (res.sentLinks || []);
    renderHistoryItems(list);
  });
}

// Built from DOM nodes only: titles and names come from other people
function renderHistoryItems(items) {
  historyList.textContent = '';
  if (!items || items.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'history-empty';
    empty.textContent = activeHistoryTab === 'received' ? 'Belum ada link dari pasanganmu.' : 'Kamu belum mengirim link.';
    historyList.appendChild(empty);
    return;
  }

  items.slice(0, 15).forEach((item) => {
    const raw = String(item.url || '').trim();
    const url = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
    const time = new Date(item.timestamp || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'history-item';
    row.title = url;
    const text = document.createElement('span');
    const title = document.createElement('b');
    title.textContent = item.title || url;
    const meta = document.createElement('small');
    meta.textContent = `${item.sender || 'Pasangan'}, ${time}`;
    text.append(title, meta);
    row.appendChild(text);
    row.insertAdjacentHTML('beforeend', '<svg class="i"><use href="ui/icons.svg#right"/></svg>');
    row.addEventListener('click', () => chrome.tabs.create({ url }));
    historyList.appendChild(row);
  });
}

init();
