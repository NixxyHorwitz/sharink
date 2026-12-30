// server.js - Sharink Real-time Link Relay Server
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

// Load .env for local runs (Vercel injects environment variables itself)
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(line => {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  });
} catch (e) { /* no .env file */ }

const { handleWatch, storageMode } = require('./api/_watch');
const { saveLink, getLinks, makeLink, pollLinks } = require('./api/_storage');

const PORT = process.env.PORT || 3000;

// In-memory data store
// rooms: Map<pairCode, { sockets: Set<WebSocket>, lastActive: number }> (links live in api/_storage.js)
const rooms = new Map();

function getOrCreateRoom(rawCode) {
  const pairCode = String(rawCode || '').trim().toUpperCase();
  if (!pairCode) return null;

  if (!rooms.has(pairCode)) {
    rooms.set(pairCode, {
      sockets: new Set(),
      lastActive: Date.now()
    });
  }
  const room = rooms.get(pairCode);
  room.lastActive = Date.now();
  return room;
}

// Push a link to the sockets connected to this instance; everyone else gets it by polling
function broadcastLink(pairCode, link, except) {
  const room = getOrCreateRoom(pairCode);
  const msg = JSON.stringify({ type: 'RECEIVE_LINK', ...link });
  let count = 0;
  if (room) {
    room.sockets.forEach((ws) => {
      if (ws === except || ws.readyState !== WebSocket.OPEN) return;
      if (link.senderId && ws.deviceId === link.senderId) return;
      ws.send(msg);
      count++;
    });
  }
  return count;
}

// Clean up inactive rooms older than 24 hours
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (room.sockets.size === 0 && now - room.lastActive > 24 * 60 * 60 * 1000) {
      rooms.delete(code);
    }
  }
}, 60 * 60 * 1000);

// Basic MIME types for static companion web app
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.zip': 'application/zip'
};

// HTTP Server
const server = http.createServer((req, res) => {
  // Enable CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // Healthcheck
  if (pathname === '/api/health' || pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', uptime: process.uptime(), watchStorage: storageMode(), time: new Date().toISOString() }));
    return;
  }

  const json = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  // REST API: POST /api/send
  if (pathname === '/api/send' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 20000) req.destroy();
    });
    req.on('end', async () => {
      let payload;
      try { payload = JSON.parse(body || '{}') || {}; } catch (err) { return json(400, { success: false, error: 'Invalid JSON payload' }); }
      if (!payload.pairCode || !payload.url) return json(400, { success: false, error: 'pairCode and url are required' });
      try {
        const link = makeLink(payload, 'Web');
        await saveLink(payload.pairCode, link);
        json(200, { success: true, link, deliveredSockets: broadcastLink(payload.pairCode, link) });
      } catch (err) {
        console.error('send error:', err.message);
        json(503, { success: false, error: 'Link belum tersimpan, coba kirim lagi' });
      }
    });
    return;
  }

  // REST API: GET /api/poll?pairCode=...&since=...  and  GET /api/history?pairCode=...
  if ((pathname === '/api/poll' || pathname === '/api/history') && req.method === 'GET') {
    const q = parsedUrl.searchParams;
    const pairCode = q.get('pairCode');
    if (!pairCode) return json(400, { success: false, error: 'pairCode parameter required' });
    pollLinks(pairCode, pathname === '/api/poll' ? q.get('since') : 0, (q.get('excludeSender') || '').trim())
      .then(data => json(200, data))
      .catch((err) => {
        console.error('poll error:', err.message);
        json(503, { success: false, error: 'Link belum bisa dibaca' });
      });
    return;
  }

  // REST API: GET/POST /api/watch (Nonton YouTube Bareng sync)
  if (pathname === '/api/watch' && (req.method === 'GET' || req.method === 'POST')) {
    const respond = (out) => {
      res.writeHead(out.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out.body));
    };
    const run = (body) => {
      handleWatch({ method: req.method, query: Object.fromEntries(parsedUrl.searchParams), body })
        .then(respond)
        .catch(err => respond({ status: 500, body: { success: false, error: err.message } }));
    };
    if (req.method === 'GET') {
      run({});
    } else {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 20000) req.destroy();
      });
      req.on('end', () => run(body));
    }
    return;
  }

  // Serve static files from ./public
  // Keep these path.join calls literal: Vercel traces them to bundle public/ with this function.
  let filePath = path.join(__dirname, 'public', pathname === '/' ? 'index.html' : pathname);
  if (pathname === '/watch' || pathname === '/watch/') {
    filePath = path.join(__dirname, 'public', 'watch.html');
  }
  
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      // Fallback to index.html
      filePath = path.join(__dirname, 'public', 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    });
  });
});

// WebSocket Server
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  let currentPairCode = null;
  let deviceName = 'Browser';
  ws.isAlive = true;

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', async (raw) => {
    try {
      const data = JSON.parse(raw);

      switch (data.type) {
        case 'JOIN_ROOM': {
          const rawCode = String(data.pairCode || '').trim().toUpperCase();
          if (!rawCode) {
            ws.send(JSON.stringify({ type: 'ERROR', message: 'Pair code required' }));
            return;
          }

          // Leave old room if switching
          if (currentPairCode && rooms.has(currentPairCode)) {
            rooms.get(currentPairCode).sockets.delete(ws);
          }

          currentPairCode = rawCode;
          deviceName = (data.deviceName || 'Browser').trim();
          ws.deviceId = (data.deviceId || '').trim();

          const room = getOrCreateRoom(currentPairCode);
          room.sockets.add(ws);

          console.log(`[+] Device "${deviceName}" joined room: ${currentPairCode} (Total in room: ${room.sockets.size})`);

          const history = (await getLinks(currentPairCode).catch(() => [])).slice(0, 10);
          ws.send(JSON.stringify({
            type: 'ROOM_JOINED',
            pairCode: currentPairCode,
            devicesCount: room.sockets.size,
            history
          }));

          // Notify others in room
          room.sockets.forEach(client => {
            if (client !== ws && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({
                type: 'DEVICE_JOINED',
                deviceName,
                devicesCount: room.sockets.size
              }));
            }
          });
          break;
        }

        case 'SEND_LINK': {
          const pairCode = String(data.pairCode || currentPairCode || '').trim().toUpperCase();
          const url = (data.url || '').trim();
          const title = (data.title || url).trim();
          const sender = (data.sender || deviceName).trim();
          const senderId = (data.senderId || ws.deviceId || '').trim();

          if (!pairCode || !url) {
            ws.send(JSON.stringify({ type: 'ERROR', message: 'Missing pairCode or url' }));
            return;
          }

          const linkItem = makeLink({ id: data.id, url, title, sender, senderId }, deviceName);
          await saveLink(pairCode, linkItem);
          const broadcastedCount = broadcastLink(pairCode, linkItem, ws);

          // Confirm back to sender
          ws.send(JSON.stringify({
            type: 'LINK_SENT_SUCCESS',
            id: linkItem.id,
            url: linkItem.url,
            deliveredTo: broadcastedCount
          }));
          break;
        }

        case 'PING': {
          ws.send(JSON.stringify({ type: 'PONG' }));
          break;
        }

        default:
          break;
      }
    } catch (err) {
      console.error('Error handling WebSocket message:', err);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ERROR', message: 'Gagal memproses, coba lagi' }));
    }
  });

  ws.on('close', () => {
    if (currentPairCode && rooms.has(currentPairCode)) {
      const room = rooms.get(currentPairCode);
      room.sockets.delete(ws);
      console.log(`[-] Device "${deviceName}" disconnected from room: ${currentPairCode} (Remaining: ${room.sockets.size})`);
      
      // Notify remaining clients
      room.sockets.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({
            type: 'DEVICE_LEFT',
            deviceName,
            devicesCount: room.sockets.size
          }));
        }
      });
    }
  });

  ws.on('error', (err) => {
    console.error('WebSocket client error:', err.message);
  });
});

// Heartbeat interval to drop dead connections
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

// Start Server
server.listen(PORT, '0.0.0.0', () => {
  console.log(`
=====================================================
  🔗 Sharink Relay Server is RUNNING!
  - HTTP & Web App:    http://localhost:${PORT}
  - WebSocket Relay:   ws://localhost:${PORT}
  - Environment PORT:  ${PORT}
=====================================================
`);
});

