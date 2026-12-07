const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const sseClients = new Set();

function readDB() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { bookings: [], categories: null, settings: null, clientBooks: {}, blockedSlots: [], directorReports: [], staff: null, tireStorage: [], inventory: [] }; }
}

function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(payload);
}

function sendTelegram(settings, text) {
  if (!settings || !settings.tgToken || !settings.tgChatId) return;
  try {
    const data = JSON.stringify({ chat_id: settings.tgChatId, text });
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${settings.tgToken}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    });
    req.on('error', () => {});
    req.write(data);
    req.end();
  } catch {}
}

function serveFile(res, filename, contentType) {
  const inPublic = path.join(__dirname, 'public', filename);
  const inRoot = path.join(__dirname, filename);
  const target = fs.existsSync(inPublic) ? inPublic : inRoot;
  if (!fs.existsSync(target)) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': contentType });
  fs.createReadStream(target).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/') return serveFile(res, 'client.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/master') return serveFile(res, 'master.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/tire') return serveFile(res, 'tire.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/wash') return serveFile(res, 'wash.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/admin') return serveFile(res, 'admin.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/director') return serveFile(res, 'director.html', 'text/html; charset=utf-8');

  if (req.method === 'GET' && url === '/manifest-client.json') return serveFile(res, 'manifest-client.json', 'application/json');
  if (req.method === 'GET' && url === '/manifest-admin.json') return serveFile(res, 'manifest-admin.json', 'application/json');
  if (req.method === 'GET' && url === '/manifest-master.json') return serveFile(res, 'manifest-master.json', 'application/json');
  if (req.method === 'GET' && url === '/manifest-tire.json') return serveFile(res, 'manifest-tire.json', 'application/json');
  if (req.method === 'GET' && url === '/manifest-wash.json') return serveFile(res, 'manifest-wash.json', 'application/json');
  if (req.method === 'GET' && url === '/manifest-director.json') return serveFile(res, 'manifest-director.json', 'application/json');
  if (req.method === 'GET' && url === '/sw.js') return serveFile(res, 'sw.js', 'application/javascript');
  if (req.method === 'GET' && url === '/icon-client-192.png') return serveFile(res, 'icon-client-192.png', 'image/png');
  if (req.method === 'GET' && url === '/icon-client-512.png') return serveFile(res, 'icon-client-512.png', 'image/png');
  if (req.method === 'GET' && url === '/icon-admin-192.png') return serveFile(res, 'icon-admin-192.png', 'image/png');
  if (req.method === 'GET' && url === '/icon-admin-512.png') return serveFile(res, 'icon-admin-512.png', 'image/png');

  if (req.method === 'GET' && url === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'GET' && url === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(readDB()));
  }

  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    try {
      if (req.method === 'PUT' && url === '/api/state') {
        const prev = readDB();
        const next = JSON.parse(body);
        if (Array.isArray(next.bookings) && next.bookings.length > (prev.bookings || []).length) {
          const b = next.bookings[0];
          sendTelegram(next.settings, `🔔 Новий запис ${b.ticket}\nКлієнт: ${b.clientName} (${b.clientPhone})\nАвто: ${b.carModel} (${b.carPlate})\nДата: ${b.date} о ${b.time}`);
        }
        writeDB(next);
        broadcast('sync', next);
        res.writeHead(200); return res.end('{"ok":true}');
      }
      res.writeHead(404); res.end('Not found');
    } catch {
      res.writeHead(400); res.end('Bad request');
    }
  });
});

server.listen(PORT, () => console.log(`СТО Авіцина сервер запущено на порту ${PORT}`));
