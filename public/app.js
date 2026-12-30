// public/app.js - Sharink Web Companion
let ws = null;
let pollTimer = null;
let currentPairCode = localStorage.getItem('sharink_pair_code') || 'FAHRI-JIHAN';
let lastPollTimestamp = 0;
let receivedLinks = [];
let myDeviceId = localStorage.getItem('sharink_device_id');
if (!myDeviceId) {
  myDeviceId = 'web_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 8);
  localStorage.setItem('sharink_device_id', myDeviceId);
}
const mySentLinkIds = new Set();
const recentlySentUrls = new Map();

const pairCodeInput = document.getElementById('pairCodeInput');
const btnJoin = document.getElementById('btnJoin');
const btnGenerate = document.getElementById('btnGenerate');
const linkUrlInput = document.getElementById('linkUrlInput');
const linkTitleInput = document.getElementById('linkTitleInput');
const btnSend = document.getElementById('btnSend');
const sendFeedback = document.getElementById('sendFeedback');
const statusBadge = document.getElementById('statusBadge');
const statusText = document.getElementById('statusText');
const deviceCount = document.getElementById('deviceCount');
const linksList = document.getElementById('linksList');
const autoOpenToggle = document.getElementById('autoOpenToggle');
const bannerImg = document.getElementById('bannerImg');
const avatarFahri = document.getElementById('avatarFahri');
const avatarJihan = document.getElementById('avatarJihan');

// Interactive banner photo switcher
if (bannerImg) {
  const images = ['couple.jpg', 'jihan.jpg', 'fahri.jpg'];
  let currentIdx = 0;

  bannerImg.addEventListener('click', () => {
    currentIdx = (currentIdx + 1) % images.length;
    bannerImg.style.opacity = '0.5';
    setTimeout(() => {
      bannerImg.src = images[currentIdx];
      bannerImg.style.opacity = '1';
    }, 120);
    playBeep();
  });

  if (avatarFahri) {
    avatarFahri.addEventListener('click', () => {
      bannerImg.style.opacity = '0.5';
      setTimeout(() => {
        bannerImg.src = 'fahri.jpg';
        bannerImg.style.opacity = '1';
      }, 120);
      playBeep();
    });
  }

  if (avatarJihan) {
    avatarJihan.addEventListener('click', () => {
      bannerImg.style.opacity = '0.5';
      setTimeout(() => {
        bannerImg.src = 'jihan.jpg';
        bannerImg.style.opacity = '1';
      }, 120);
      playBeep();
    });
  }
}

// Initialize UI
if (currentPairCode) {
  pairCodeInput.value = currentPairCode;
}
autoOpenToggle.checked = localStorage.getItem('sharink_auto_open') === 'true';

autoOpenToggle.addEventListener('change', () => {
  localStorage.setItem('sharink_auto_open', autoOpenToggle.checked);
});

// Random code generator
btnGenerate.addEventListener('click', () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'SHR-';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  pairCodeInput.value = code;
  joinRoom(code);
});

btnJoin.addEventListener('click', () => {
  const code = pairCodeInput.value.trim().toUpperCase();
  if (!code) return;
  joinRoom(code);
});

function setStatus(connected, text) {
  if (connected) {
    statusBadge.classList.add('connected');
    statusText.textContent = text || 'Terhubung';
  } else {
    statusBadge.classList.remove('connected');
    statusText.textContent = text || 'Terputus';
  }
}

function playBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
    gain.gain.setValueAtTime(0.1, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);
    osc.start();
    osc.stop(ctx.currentTime + 0.3);
  } catch (e) {
    // Audio context may require user gesture
  }
}

function joinRoom(code) {
  currentPairCode = code;
  localStorage.setItem('sharink_pair_code', code);
  pairCodeInput.value = code;

  // Clear any existing polling
  if (pollTimer) clearInterval(pollTimer);

  // Determine WebSocket or Polling based on protocol
  const loc = window.location;
  const isHttps = loc.protocol === 'https:';
  const wsProtocol = isHttps ? 'wss:' : 'ws:';
  const wsUrl = `${wsProtocol}//${loc.host}`;

  try {
    if (ws) {
      ws.close();
      ws = null;
    }

    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      setStatus(true, 'Terhubung');
      ws.send(JSON.stringify({
        type: 'JOIN_ROOM',
        pairCode: code,
        deviceName: 'Web Browser (' + (navigator.userAgentData?.platform || 'Device') + ')',
        deviceId: myDeviceId
      }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'ROOM_JOINED') {
          deviceCount.textContent = `${msg.devicesCount || 1} perangkat aktif`;
          if (Array.isArray(msg.history)) {
            receivedLinks = msg.history;
            renderLinks();
          }
        } else if (msg.type === 'DEVICE_JOINED' || msg.type === 'DEVICE_LEFT') {
          deviceCount.textContent = `${msg.devicesCount || 1} perangkat aktif`;
        } else if (msg.type === 'RECEIVE_LINK') {
          handleIncomingLink(msg);
        }
      } catch (e) {
        console.error(e);
      }
    };

    ws.onerror = () => {
      // If WebSocket fails (e.g. deployed to pure Vercel serverless without WS)
      startHttpPolling(code);
    };

    ws.onclose = () => {
      // Fallback to polling or reconnect
      setTimeout(() => {
        if (currentPairCode === code && (!ws || ws.readyState === WebSocket.CLOSED)) {
          startHttpPolling(code);
        }
      }, 2000);
    };
  } catch (e) {
    startHttpPolling(code);
  }
}

// Polling fallback (essential for Vercel Serverless environment!)
function startHttpPolling(code) {
  setStatus(true, 'Terhubung');
  
  const poll = async () => {
    try {
      const res = await fetch(`/api/poll?pairCode=${encodeURIComponent(code)}&since=${lastPollTimestamp}&excludeSender=${encodeURIComponent(myDeviceId)}`);
      if (res.ok) {
        const data = await res.json();
        if (data.links && data.links.length > 0) {
          data.links.forEach(handleIncomingLink);
        }
        lastPollTimestamp = data.lastTimestamp || Date.now();
      }
    } catch (e) {
      setStatus(false, 'Koneksi terputus');
    }
  };

  poll();
  pollTimer = setInterval(poll, 3000);
}

function handleIncomingLink(item) {
  if (!item || !item.url) return;

  // Never receive links sent by this device!
  if (item.senderId && item.senderId === myDeviceId) return;
  if (item.id && mySentLinkIds.has(item.id)) return;
  if (recentlySentUrls.has(item.url)) {
    const sentTime = recentlySentUrls.get(item.url);
    if (Date.now() - sentTime < 25000) return;
  }

  // Avoid duplicate IDs
  if (receivedLinks.some(l => l.id === item.id)) return;

  receivedLinks.unshift(item);
  renderLinks();
  playBeep();

  // Desktop notification if granted
  if (Notification && Notification.permission === 'granted') {
    new Notification('Link baru: ' + (item.title || 'Sharink'), {
      body: item.url,
      icon: 'icon48.png'
    });
  }

  // Auto open if toggle enabled
  if (autoOpenToggle.checked && item.url) {
    window.open(item.url, '_blank');
  }
}

const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'i');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', 'ui/icons.svg#' + name);
  svg.appendChild(use);
  return svg;
};

// Built from DOM nodes only: titles and URLs come from other people
function renderLinks() {
  linksList.textContent = '';
  if (receivedLinks.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'links-empty';
    empty.textContent = 'Belum ada link. Yang dikirim pasanganmu muncul di sini.';
    linksList.appendChild(empty);
    return;
  }

  receivedLinks.forEach((link) => {
    const raw = String(link.url || '').trim();
    const url = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
    const time = new Date(link.timestamp || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const row = document.createElement('div');
    row.className = 'link';
    const main = document.createElement('div');
    main.className = 'link-main';
    const title = document.createElement('a');
    title.className = 'link-title';
    title.href = url;
    title.target = '_blank';
    title.rel = 'noopener noreferrer';
    title.textContent = link.title || url;
    const meta = document.createElement('div');
    meta.className = 'link-meta';
    meta.textContent = `${link.sender || 'Pasangan'}, ${time} · ${url.replace(/^https?:\/\/(www\.)?/, '')}`;
    main.append(title, meta);

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn btn-icon';
    copy.title = 'Salin link';
    copy.setAttribute('aria-label', 'Salin link');
    copy.appendChild(icon('copy'));
    copy.addEventListener('click', () => {
      navigator.clipboard.writeText(url).then(() => {
        copy.replaceChildren('✓');
        setTimeout(() => copy.replaceChildren(icon('copy')), 1500);
      }).catch(() => prompt('Salin link ini:', url));
    });

    const open = document.createElement('a');
    open.className = 'btn';
    open.href = url;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    open.textContent = 'Buka';

    row.append(main, copy, open);
    linksList.appendChild(row);
  });
}
renderLinks();

// Hearts from the send button once a link is on its way
function heartBurst() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const from = btnSend.getBoundingClientRect();
  for (let i = 0; i < 9; i++) {
    const h = icon('heart');
    h.classList.add('burst');
    h.style.left = (from.left + from.width * Math.random()) + 'px';
    h.style.top = (from.top + from.height * 0.3) + 'px';
    h.style.width = h.style.height = (14 + Math.random() * 16) + 'px';
    h.style.setProperty('--dx', Math.round(Math.random() * 80 - 40) + 'px');
    h.style.setProperty('--r', Math.round(Math.random() * 60 - 30) + 'deg');
    h.style.animationDelay = (i * 0.05) + 's';
    document.body.appendChild(h);
    setTimeout(() => h.remove(), 2000);
  }
}

// Send Link
document.getElementById('sendForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = linkUrlInput.value.trim();
  const title = linkTitleInput.value.trim();

  if (!currentPairCode) {
    sendFeedback.className = 'feedback error';
    sendFeedback.textContent = 'Sambungkan kode pasangan dulu.';
    return;
  }

  if (!url) {
    sendFeedback.className = 'feedback error';
    sendFeedback.textContent = 'Isi link yang mau dikirim dulu.';
    return;
  }

  const linkId = 'link_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
  mySentLinkIds.add(linkId);
  recentlySentUrls.set(url, Date.now());

  sendFeedback.className = 'feedback';
  sendFeedback.textContent = 'Mengirim…';

  const payload = {
    id: linkId,
    pairCode: currentPairCode,
    url,
    title: title || url,
    sender: 'Web Companion',
    senderId: myDeviceId
  };

  // Send via WebSocket if connected
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'SEND_LINK',
      ...payload
    }));
    sendFeedback.className = 'feedback success';
    sendFeedback.textContent = 'Terkirim ke kesayangan kamu.';
    heartBurst();
    linkUrlInput.value = '';
    linkTitleInput.value = '';
    setTimeout(() => { sendFeedback.textContent = ''; }, 3000);
  } else {
    // Send via HTTP REST
    try {
      const res = await fetch('/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success) {
        sendFeedback.className = 'feedback success';
        sendFeedback.textContent = 'Terkirim ke kesayangan kamu.';
    heartBurst();
        linkUrlInput.value = '';
        linkTitleInput.value = '';
        setTimeout(() => { sendFeedback.textContent = ''; }, 3000);
      } else {
        throw new Error(data.error || 'Gagal mengirim link');
      }
    } catch (err) {
      sendFeedback.className = 'feedback error';
      sendFeedback.textContent = 'Gagal mengirim: ' + err.message;
    }
  }
});

// Auto-connect if pair code already exists
if (currentPairCode) {
  joinRoom(currentPairCode);
}

