const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const sseClients = new Set();

function readDB() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { bookings: [], categories: null }; }
}

function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(payload);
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
  if (req.method === 'GET' && url === '/admin') return serveFile(res, 'admin.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/manifest-client.json') return serveFile(res, 'manifest-client.json', 'application/json');
  if (req.method === 'GET' && url === '/manifest-admin.json') return serveFile(res, 'manifest-admin.json', 'application/json');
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
      if (req.method === 'POST' && url === '/api/bookings') {
        const booking = JSON.parse(body);
        const db = readDB();
        const cap = booking.category === 'wash' ? 2 : 1;
        const used = db.bookings.filter(b => b.category === booking.category && b.date === booking.date && b.time === booking.time && b.status !== 'cancelled').length;
        if (used >= cap) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ error: 'Цей час уже зайнятий.' }));
        }
        booking.id = 'b_' + Date.now();
        booking.ticket = '#АВ-' + (101 + db.bookings.length);
        booking.status = 'new';
        db.bookings.unshift(booking);
        writeDB(db);
        broadcast('new_booking', booking);
        broadcast('sync', db);
        res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(booking));
      }
      if (req.method === 'PATCH' && url.startsWith('/api/bookings/')) {
        const id = url.split('/').pop();
        const patch = JSON.parse(body);
        const db = readDB();
        const item = db.bookings.find(x => x.id === id);
        if (!item) { res.writeHead(404); return res.end(); }
        Object.assign(item, patch);
        writeDB(db);
        broadcast('sync', db);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(item));
      }
      if (req.method === 'DELETE' && url.startsWith('/api/bookings/')) {
        const id = url.split('/').pop();
        const db = readDB();
        db.bookings = db.bookings.filter(x => x.id !== id);
        writeDB(db);
        broadcast('sync', db);
        res.writeHead(200); return res.end('{"ok":true}');
      }
      if (req.method === 'PUT' && url === '/api/categories') {
        const db = readDB();
        db.categories = JSON.parse(body);
        writeDB(db);
        broadcast('sync', db);
        res.writeHead(200); return res.end('{"ok":true}');
      }
      res.writeHead(404); res.end('Not found');
    } catch {
      res.writeHead(400); res.end('Bad request');
    }
  });
});

server.listen(PORT, () => console.log(`СТО Авіцина сервер запущено на порту ${PORT}`));
