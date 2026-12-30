// extension/background.js - Sharink Background Service Worker
let socket = null;
let reconnectTimer = null;
let pollInterval = null;
let lastPollTimestamp = 0;
let polledRoom = '';             // server + code that lastPollTimestamp belongs to
let incoming = Promise.resolve(); // links are filed one by one, see handleIncomingLink
let myDeviceId = null;
const notificationMap = new Map(); // id -> url
const mySentLinkIds = new Set();

// Default configuration
const DEFAULT_CONFIG = {
  serverUrl: 'https://sharink.vercel.app',
  pairCode: 'FAHRI-JIHAN',
  deviceName: 'Browser PC',
  autoOpen: false,
  soundAlert: true
};

async function getDeviceId() {
  if (myDeviceId) return myDeviceId;
  return new Promise((resolve) => {
    chrome.storage.local.get(['deviceId'], (res) => {
      if (res.deviceId) {
        myDeviceId = res.deviceId;
        resolve(res.deviceId);
      } else {
        const generated = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 8);
        myDeviceId = generated;
        chrome.storage.local.set({ deviceId: generated }, () => resolve(generated));
      }
    });
  });
}

// Initialize configuration
chrome.runtime.onInstalled.addListener(async () => {
  await getDeviceId();
  chrome.storage.local.get(Object.keys(DEFAULT_CONFIG), (res) => {
    const toSet = {};
    for (const key in DEFAULT_CONFIG) {
      if (res[key] === undefined) {
        toSet[key] = DEFAULT_CONFIG[key];
      }
    }
    // Auto upgrade legacy localhost url to official Vercel server
    if (!res.serverUrl || res.serverUrl === 'ws://localhost:3000') {
      toSet.serverUrl = 'https://sharink.vercel.app';
    }
    if (!res.pairCode) {
      toSet.pairCode = 'FAHRI-JIHAN';
    }
    chrome.storage.local.set(toSet, () => {
      setupConnection();
    });
  });

  // Setup Context Menus
  chrome.contextMenus.create({
    id: 'sharink-send-page',
    title: '🔗 Kirim Halaman Ini via Sharink',
    contexts: ['page']
  });

  chrome.contextMenus.create({
    id: 'sharink-send-link',
    title: '🔗 Kirim Link Ini via Sharink',
    contexts: ['link']
  });

  // Setup periodic keepalive alarm (every 1 minute)
  chrome.alarms.create('sharink_keepalive', { periodInMinutes: 1 });
});

// Setup Connection based on stored settings
async function setupConnection() {
  const deviceId = await getDeviceId();
  chrome.storage.local.get(['serverUrl', 'pairCode', 'deviceName'], (config) => {
    const serverUrl = (config.serverUrl || DEFAULT_CONFIG.serverUrl).trim();
    const pairCode = (config.pairCode || '').trim().toUpperCase();
    const deviceName = (config.deviceName || DEFAULT_CONFIG.deviceName).trim();

    if (!pairCode) {
      chrome.action.setBadgeText({ text: 'PAIR' });
      chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      return;
    }

    if (serverUrl.startsWith('ws://') || serverUrl.startsWith('wss://')) {
      connectWebSocket(serverUrl, pairCode, deviceName, deviceId);
    } else if (serverUrl.startsWith('http://') || serverUrl.startsWith('https://')) {
      startHttpPolling(serverUrl, pairCode, deviceId);
    }
  });
}

// ----------------- WebSocket Mode -----------------
function connectWebSocket(serverUrl, pairCode, deviceName, deviceId) {
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }

  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    try { socket.close(); } catch (e) {}
  }

  try {
    socket = new WebSocket(serverUrl);

    socket.onopen = () => {
      chrome.action.setBadgeText({ text: 'ON' });
      chrome.action.setBadgeBackgroundColor({ color: '#10b981' });

      socket.send(JSON.stringify({
        type: 'JOIN_ROOM',
        pairCode,
        deviceName,
        deviceId
      }));
    };

    socket.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'RECEIVE_LINK') {
          handleIncomingLink(data);
        }
      } catch (err) {
        console.error('WS parse error:', err);
      }
    };

    socket.onclose = () => {
      chrome.action.setBadgeText({ text: 'OFF' });
      chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });

      // Exponential backoff or reconnect
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(setupConnection, 5000);
    };

    socket.onerror = (err) => {
      console.warn('WS error:', err);
    };
  } catch (err) {
    console.error('WS init error:', err);
  }
}

// ----------------- HTTP Polling Mode (for Vercel Serverless) -----------------
function startHttpPolling(serverUrl, pairCode, deviceId) {
  if (polledRoom !== serverUrl + ' ' + pairCode) {
    polledRoom = serverUrl + ' ' + pairCode;
    lastPollTimestamp = 0;
  }
  if (socket) {
    try { socket.close(); } catch (e) {}
    socket = null;
  }

  chrome.action.setBadgeText({ text: 'LIVE' });
  chrome.action.setBadgeBackgroundColor({ color: '#10b981' });

  const poll = async () => {
    try {
      const cleanUrl = serverUrl.replace(/\/+$/, '');
      const excludeParam = deviceId ? `&excludeSender=${encodeURIComponent(deviceId)}` : '';
      const res = await fetch(`${cleanUrl}/api/poll?pairCode=${encodeURIComponent(pairCode)}&since=${lastPollTimestamp}${excludeParam}`);
      if (res.ok) {
        const data = await res.json();
        if (data.links && Array.isArray(data.links)) {
          // First contact with this code: what is already there is history, not news
          const { knownCode, receivedLinks } = await chrome.storage.local.get(['knownCode', 'receivedLinks']);
          const known = knownCode ? knownCode === pairCode : !!(receivedLinks && receivedLinks.length);
          data.links.slice().reverse().forEach(l => handleIncomingLink(l, !known));
          if (knownCode !== pairCode) await chrome.storage.local.set({ knownCode: pairCode });
        }
        if (polledRoom === serverUrl + ' ' + pairCode) lastPollTimestamp = data.lastTimestamp || Date.now();
      }
    } catch (e) {
      console.warn('HTTP Poll error:', e);
    }
  };

  if (pollInterval) clearInterval(pollInterval);
  poll();
  pollInterval = setInterval(poll, 3000);
}

// ----------------- Handle Incoming Link -----------------
// Two links arriving together used to read the same history and overwrite each other
function handleIncomingLink(linkData, quiet) {
  incoming = incoming.then(() => fileLink(linkData, quiet)).catch(e => console.error('Link error:', e));
  return incoming;
}

async function fileLink(linkData, quiet) {
  if (!linkData || !linkData.url) return;
  const { id, url, title, sender, senderId } = linkData;

  // 1. FILTER: Ignore links sent by this exact device
  if (senderId && myDeviceId && senderId === myDeviceId) {
    return;
  }
  // 2. FILTER: Ignore links whose ID was sent by this device
  if (id && mySentLinkIds.has(id)) {
    return;
  }
  const res = await chrome.storage.local.get(['receivedLinks', 'autoOpen', 'notifUrls']);
  const list = res.receivedLinks || [];
  if (list.some(l => l.id === id)) return;
  list.unshift(linkData);
  await chrome.storage.local.set({ receivedLinks: list.slice(0, 50) });
  if (quiet) return;

  if (res.autoOpen) chrome.tabs.create({ url: sanitizeOpenUrl(url), active: true });

  // Remember the URL in storage too: the service worker may sleep before the click
  const notifId = 'sharink_' + (id || Date.now());
  notificationMap.set(notifId, url);
  const map = { ...(res.notifUrls || {}), [notifId]: url };
  Object.keys(map).slice(0, -30).forEach(k => delete map[k]);
  await chrome.storage.local.set({ notifUrls: map });

  chrome.notifications.create(notifId, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: `Link Masuk dari ${sender || 'Pasangan'}!`,
    message: title && title !== url ? `${title}\n${url.replace(/^https?:\/\/(www\.)?/, '')}` : url,
    contextMessage: 'Klik notifikasi untuk membuka tab',
    buttons: [
      { title: '🚀 Buka Tab Sekarang' },
      { title: '📋 Salin Link' }
    ],
    priority: 2,
    requireInteraction: true
  });
}

// Helper to sanitize URL format
function sanitizeOpenUrl(raw) {
  if (!raw) return null;
  let str = String(raw).trim();
  if (!str.startsWith('http://') && !str.startsWith('https://')) {
    str = 'https://' + str;
  }
  return str;
}

// Resilient resolver for notification URLs across service worker restarts
async function getUrlForNotification(notificationId) {
  if (notificationMap.has(notificationId)) {
    return notificationMap.get(notificationId);
  }

  const res = await chrome.storage.local.get(['notifUrls', 'receivedLinks']);
  if (res.notifUrls && res.notifUrls[notificationId]) {
    return res.notifUrls[notificationId];
  }

  if (res.receivedLinks && res.receivedLinks.length > 0) {
    const cleanId = String(notificationId || '').replace(/^sharink_/, '');
    const matched = res.receivedLinks.find(l => l.id === cleanId);
    if (matched && matched.url) return matched.url;
    return res.receivedLinks[0].url;
  }

  return null;
}

// ----------------- Notification Click Handlers -----------------
chrome.notifications.onClicked.addListener(async (notificationId) => {
  if (notificationId === 'sharink_update') {
    chrome.tabs.create({ url: 'update.html' });
    chrome.notifications.clear(notificationId);
    return;
  }
  const rawUrl = await getUrlForNotification(notificationId);
  const url = sanitizeOpenUrl(rawUrl);
  if (url) {
    chrome.tabs.create({ url });
  }
  chrome.notifications.clear(notificationId);
  notificationMap.delete(notificationId);
});

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  const rawUrl = await getUrlForNotification(notificationId);
  const url = sanitizeOpenUrl(rawUrl);

  if (buttonIndex === 0) {
    // Tombol 0: Buka Tab Sekarang
    if (url) {
      chrome.tabs.create({ url });
    }
  } else if (buttonIndex === 1) {
    // Tombol 1: Salin / Info
    if (url) {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: 'Link Terpilih',
        message: url,
        priority: 1
      });
    }
  }
  chrome.notifications.clear(notificationId);
  notificationMap.delete(notificationId);
});

// ----------------- Send Link Function -----------------
// What the page says about itself, so the other side sees more than an address
async function tabDetails(tab) {
  const out = {};
  if (/^https:/i.test(tab.favIconUrl || '')) out.icon = tab.favIconUrl;
  if (!/^https?:/i.test(tab.url || '')) return out;
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const meta = (...names) => {
          for (const n of names) {
            const m = document.querySelector(`meta[property="${n}"], meta[name="${n}"]`);
            if (m && m.content.trim()) return m.content.trim();
          }
          return '';
        };
        // Apps that change page without reloading often keep the previous page's tags
        const own = meta('og:url') || (document.querySelector('link[rel="canonical"]') || {}).href || '';
        if (own) {
          try {
            const a = new URL(own, location.href);
            if (a.hostname.replace(/^www\./, '') === location.hostname.replace(/^www\./, '') &&
                a.pathname.replace(/\/$/, '') !== location.pathname.replace(/\/$/, '')) return {};
          } catch (e) { /* ignore */ }
        }
        const abs = (u) => { try { return u ? new URL(u, location.href).href : ''; } catch (e) { return ''; } };
        return { image: abs(meta('og:image:secure_url', 'og:image', 'twitter:image')), desc: meta('og:description', 'description', 'twitter:description') };
      }
    });
    const d = (r && r.result) || {};
    if (/^https:/i.test(d.image || '')) out.image = d.image.slice(0, 1000);
    if (d.desc) out.desc = d.desc.replace(/\s+/g, ' ').slice(0, 200);
  } catch (e) { /* pages the browser protects: title and icon are enough */ }
  return out;
}

async function sendLink(url, title, details = {}) {
  return new Promise(async (resolve) => {
    const deviceId = await getDeviceId();
    const linkId = 'link_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    
    // Immediately record locally as sent by us so we NEVER receive it back
    mySentLinkIds.add(linkId);

    chrome.storage.local.get(['serverUrl', 'pairCode', 'deviceName', 'nobarName'], async (config) => {
      const serverUrl = (config.serverUrl || DEFAULT_CONFIG.serverUrl).trim();
      const pairCode = (config.pairCode || '').trim().toUpperCase();
      // "Browser PC" says nothing: prefer the name picked in Nobar unless a laptop name was set
      const named = (config.deviceName || '').trim();
      const sender = (named && named !== DEFAULT_CONFIG.deviceName ? named : config.nobarName) || DEFAULT_CONFIG.deviceName;

      if (!pairCode) {
        resolve({ success: false, error: 'Pair Code belum diisi!' });
        return;
      }

      const payload = {
        id: linkId,
        pairCode,
        url,
        title: title || url,
        sender,
        senderId: deviceId,
        icon: details.icon,
        image: details.image,
        desc: details.desc
      };

      // Try WebSocket first if open
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'SEND_LINK',
          ...payload
        }));
        recordSentLink({ id: linkId, url, title, sender, timestamp: Date.now(), ...details });
        resolve({ success: true, via: 'websocket' });
        return;
      }

      // Fallback or Direct HTTP API (Vercel or standard HTTP)
      try {
        let httpEndpoint = serverUrl;
        if (httpEndpoint.startsWith('ws://')) httpEndpoint = httpEndpoint.replace('ws://', 'http://');
        if (httpEndpoint.startsWith('wss://')) httpEndpoint = httpEndpoint.replace('wss://', 'https://');
        httpEndpoint = httpEndpoint.replace(/\/+$/, '') + '/api/send';

        const res = await fetch(httpEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
          recordSentLink({ id: linkId, url, title, sender, timestamp: Date.now(), ...details });
          resolve({ success: true, via: 'http' });
        } else {
          resolve({ success: false, error: data.error || 'Gagal mengirim link' });
        }
      } catch (err) {
        resolve({ success: false, error: err.message });
      }
    });
  });
}

function recordSentLink(item) {
  chrome.storage.local.get(['sentLinks'], (res) => {
    const list = res.sentLinks || [];
    list.unshift(item);
    if (list.length > 50) list.pop();
    chrome.storage.local.set({ sentLinks: list });
  });
}

// ----------------- Context Menu Listener -----------------
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'sharink-send-page') {
    const url = tab?.url || info.pageUrl;
    const title = tab?.title || url;
    if (url) {
      tabDetails(tab || {}).then(d => sendLink(url, title, d)).then(res => {
        showSendFeedback(res.success, title);
      });
    }
  } else if (info.menuItemId === 'sharink-send-link') {
    const url = info.linkUrl;
    if (url) {
      sendLink(url, url).then(res => {
        showSendFeedback(res.success, url);
      });
    }
  }
});

// ----------------- Keyboard Shortcut Listener -----------------
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'send-current-tab') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url) {
      const res = await sendLink(tab.url, tab.title, await tabDetails(tab));
      showSendFeedback(res.success, tab.title);
    }
  }
});

function showSendFeedback(success, label) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon48.png',
    title: success ? '✅ Berhasil Terkirim!' : '❌ Gagal Mengirim Link',
    message: success ? `Link "${label || 'Tab'}" telah dikirim ke perangkat pasangan.` : 'Pastikan server aktif dan Pair Code sesuai.',
    priority: 1
  });
}

// ----------------- Update check (see update.js) -----------------
async function checkUpdate() {
  try {
    const { updateCheckedAt = 0, updateNotified } = await chrome.storage.local.get(['updateCheckedAt', 'updateNotified']);
    if (Date.now() - updateCheckedAt < 6 * 60 * 60 * 1000) return;
    const { version } = await (await fetch('https://sharink.vercel.app/extension.json', { cache: 'no-store' })).json();
    const newer = version.localeCompare(chrome.runtime.getManifest().version, undefined, { numeric: true }) > 0;
    await chrome.storage.local.set({ updateCheckedAt: Date.now(), updateVersion: newer ? version : '' });
    if (newer && updateNotified !== version) {
      await chrome.storage.local.set({ updateNotified: version });
      chrome.notifications.create('sharink_update', {
        type: 'basic', iconUrl: 'icons/icon128.png', title: `Sharink ${version} tersedia`, message: 'Klik di sini untuk update.'
      });
    }
  } catch (e) { /* offline: try again later */ }
}

// ----------------- Nobar on YouTube and Bilibili (see nobar.js) -----------------
// Which tab is in which room. Kept in session storage: gone when the browser closes.
const nobarKey = (tabId) => `nobar_${tabId}`;

async function nobarGet(tabId) {
  const key = nobarKey(tabId);
  return (await chrome.storage.session.get(key))[key] || null;
}

async function nobarPatch(tabId, patch) {
  const session = await nobarGet(tabId);
  if (session) await chrome.storage.session.set({ [nobarKey(tabId)]: { ...session, ...patch } });
}

// Start in a given tab, or open the room's video (url) in a new one
async function nobarStart({ tabId, url, session }) {
  if (url) {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    await chrome.storage.session.set({ [nobarKey(tab.id)]: session });
    await chrome.tabs.update(tab.id, { url });
    return { ok: true };
  }
  await chrome.storage.session.set({ [nobarKey(tabId)]: session });
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'NOBAR_BEGIN', session });
  } catch (e) {
    await chrome.tabs.reload(tabId); // tab was opened before the extension was installed
  }
  return { ok: true };
}

chrome.tabs.onRemoved.addListener((tabId) => { chrome.storage.session.remove(nobarKey(tabId)); });

function handleNobar(msg, sender, sendResponse) {
  const tabId = msg.tabId || (sender.tab && sender.tab.id); // the popup names the tab, a page is the tab
  const jobs = {
    NOBAR_START: () => nobarStart(msg),
    NOBAR_GET: async () => ({ session: await nobarGet(tabId) }),
    NOBAR_KEY: () => nobarPatch(tabId, { hostKey: msg.hostKey }),
    NOBAR_MIN: () => nobarPatch(tabId, { min: !!msg.min }),
    NOBAR_STOP: async () => {
      await chrome.storage.session.remove(nobarKey(tabId));
      if (msg.tabId) await chrome.tabs.sendMessage(tabId, { type: 'NOBAR_END' }).catch(() => {});
    }
  };
  if (!jobs[msg.type]) return false;
  jobs[msg.type]().then(r => sendResponse(r || { ok: true })).catch(e => sendResponse({ ok: false, error: e.message }));
  return true;
}

// ----------------- Message Listener from Popup/Options -----------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (String(msg.type).startsWith('NOBAR_')) return handleNobar(msg, sender, sendResponse);
  if (msg.type === 'RECONNECT') {
    setupConnection();
    sendResponse({ success: true });
  } else if (msg.type === 'SEND_ACTIVE_TAB') {
    sendLink(msg.url, msg.title, msg.details).then(sendResponse);
    return true; // Keep message channel open for async response
  } else if (msg.type === 'TAB_DETAILS') {
    chrome.tabs.get(msg.tabId).then(tabDetails).then(details => sendResponse({ details })).catch(() => sendResponse({}));
    return true;
  } else if (msg.type === 'GET_STATUS') {
    const isWsOpen = socket && socket.readyState === WebSocket.OPEN;
    sendResponse({
      wsConnected: isWsOpen,
      pollingActive: !!pollInterval
    });
  }
});

// ----------------- Alarms for MV3 Service Worker KeepAlive -----------------
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'sharink_keepalive') {
    checkUpdate();
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setupConnection();
    } else {
      // Ping server to keep connection warm
      socket.send(JSON.stringify({ type: 'PING' }));
    }
  }
});

// Start connection on service worker launch
setupConnection();
checkUpdate();

