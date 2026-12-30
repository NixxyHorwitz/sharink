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

const PORT = process.env.PORT || 3000;

// In-memory data store
// rooms: Map<pairCode, { sockets: Set<WebSocket>, links: Array<Link>, lastActive: number }>
const rooms = new Map();

function getOrCreateRoom(rawCode) {
  const pairCode = String(rawCode || '').trim().toUpperCase();
  if (!pairCode) return null;

  if (!rooms.has(pairCode)) {
    rooms.set(pairCode, {
      sockets: new Set(),
      links: [],
      lastActive: Date.now()
    });
  }
  const room = rooms.get(pairCode);
  room.lastActive = Date.now();
  return room;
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

  // REST API: POST /api/send
  if (pathname === '/api/send' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const { id, pairCode, url, title, sender, senderId } = payload;

        if (!pairCode || !url) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'pairCode and url are required' }));
          return;
        }

        const room = getOrCreateRoom(pairCode);
        const linkItem = {
          id: id || ('link_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)),
          url: url.trim(),
          title: (title || '').trim() || url.trim(),
          sender: (sender || 'Web').trim(),
          senderId: (senderId || '').trim(),
          timestamp: Date.now()
        };

        // Save to room history (max 30 items)
        room.links.unshift(linkItem);
        if (room.links.length > 30) room.links.pop();

        // Broadcast to all connected sockets in this room (except sender)
        const msg = JSON.stringify({ type: 'RECEIVE_LINK', ...linkItem });
        let sentCount = 0;
        room.sockets.forEach(ws => {
          if (ws.readyState === WebSocket.OPEN && (!senderId || ws.deviceId !== senderId)) {
            ws.send(msg);
            sentCount++;
          }
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, link: linkItem, deliveredSockets: sentCount }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
      }
    });
    return;
  }

  // REST API: GET /api/poll?pairCode=...&since=...
  if (pathname === '/api/poll' && req.method === 'GET') {
    const pairCode = parsedUrl.searchParams.get('pairCode');
    const since = parseInt(parsedUrl.searchParams.get('since') || '0', 10);
    const excludeSender = (parsedUrl.searchParams.get('excludeSender') || '').trim();

    if (!pairCode) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'pairCode parameter required' }));
      return;
    }

    const room = getOrCreateRoom(pairCode);
    let newLinks = room.links.filter(l => l.timestamp > since);
    if (excludeSender) {
      newLinks = newLinks.filter(l => !l.senderId || l.senderId !== excludeSender);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, links: newLinks, lastTimestamp: Date.now() }));
    return;
  }

  // REST API: GET /api/history?pairCode=...
  if (pathname === '/api/history' && req.method === 'GET') {
    const pairCode = parsedUrl.searchParams.get('pairCode');
    if (!pairCode) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'pairCode parameter required' }));
      return;
    }
    const room = getOrCreateRoom(pairCode);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, links: room.links }));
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

  ws.on('message', (raw) => {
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

          ws.send(JSON.stringify({
            type: 'ROOM_JOINED',
            pairCode: currentPairCode,
            devicesCount: room.sockets.size,
            history: room.links.slice(0, 10) // send recent 10 links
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

          const room = getOrCreateRoom(pairCode);
          const linkItem = {
            id: data.id || ('link_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)),
            url,
            title,
            sender,
            senderId,
            timestamp: Date.now()
          };

          // Save link history
          room.links.unshift(linkItem);
          if (room.links.length > 30) room.links.pop();

          console.log(`[->] Link sent in [${pairCode}] by ${sender}: ${url}`);

          // Broadcast to ALL OTHER clients in room (skip sender socket and matching deviceId)
          let broadcastedCount = 0;
          room.sockets.forEach(client => {
            if (client !== ws && (!senderId || client.deviceId !== senderId) && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({
                type: 'RECEIVE_LINK',
                ...linkItem
              }));
              broadcastedCount++;
            }
          });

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

