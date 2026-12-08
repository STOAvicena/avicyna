const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const sseClients = new Set();
let lastUpdateId = 0;

function readDB() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { bookings: [], categories: null, settings: null, clientBooks: {}, blockedSlots: [], directorReports: [], staff: null }; }
}

function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(payload);
}

function sendTelegram(token, chatId, text) {
  if (!token || !chatId) return;
  try {
    const data = JSON.stringify({ chat_id: chatId, text });
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${token}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    });
    req.on('error', () => {});
    req.write(data);
    req.end();
  } catch {}
}

// Auto-link clients who press /start <phone> in @Avitsyna_sto_bot
setInterval(() => {
  const db = readDB();
  const token = db.settings && db.settings.tgToken;
  if (!token) return;
  https.get(`https://api.telegram.org/bot${token}/getUpdates?offset=${lastUpdateId + 1}&timeout=1`, res => {
    let raw = '';
    res.on('data', c => (raw += c));
    res.on('end', () => {
      try {
        const json = JSON.parse(raw);
        if (!json.ok || !Array.isArray(json.result)) return;
        let changed = false;
        for (const u of json.result) {
          lastUpdateId = Math.max(lastUpdateId, u.update_id);
          const msg = u.message;
          if (msg && msg.text && msg.text.startsWith('/start')) {
            const arg = msg.text.replace('/start', '').trim().replace(/\D/g, '').slice(-9);
            const chatId = String(msg.chat.id);
            if (arg) {
              db.clientBooks = db.clientBooks || {};
              db.clientBooks[arg] = db.clientBooks[arg] || { name: msg.from?.first_name || 'Клієнт', phone: arg, discount: 0, extraWorks: [] };
              db.clientBooks[arg].tgChatId = chatId;
              changed = true;
              sendTelegram(token, chatId, `✅ СТО Авіцина підключено!\nВи отримуватимете сповіщення про нові акції, планове ТО та нагадування про мийку.`);
            } else {
              sendTelegram(token, chatId, `Вітаємо у СТО Авіцина! Щоб прив'язати свій номер для акцій і ТО, перейдіть через кнопку в «Кабінеті» на сайті.`);
            }
          }
        }
        if (changed) { writeDB(db); broadcast('sync', db); }
      } catch {}
    });
  }).on('error', () => {});
}, 8000);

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
  if (req.method === 'GET' && url.endsWith('.apk')) {
    const safeName = path.basename(decodeURIComponent(url));
    const inPublic = path.join(__dirname, 'public', safeName);
    const inRoot = path.join(__dirname, safeName);
    const target = fs.existsSync(inPublic) ? inPublic : inRoot;
    if (!fs.existsSync(target)) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': `attachment; filename="${safeName}"`
    });
    return fs.createReadStream(target).pipe(res);
  }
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
          if (next.settings && next.settings.tgToken && next.settings.tgChatId) {
            sendTelegram(next.settings.tgToken, next.settings.tgChatId, `🔔 Новий запис ${b.ticket}\nКлієнт: ${b.clientName} (${b.clientPhone})\nАвто: ${b.carModel} (${b.carPlate})\nДата: ${b.date} о ${b.time}`);
          }
        }
        writeDB(next);
        broadcast('sync', next);
        res.writeHead(200); return res.end('{"ok":true}');
      }
      if (req.method === 'POST' && url === '/api/pay/create') {
        const { invoiceId } = JSON.parse(body);
        const db = readDB();
        const inv = (db.invoices || []).find(x => x.id === invoiceId);
        const s = db.settings || {};
        if (!inv) { res.writeHead(404); return res.end(JSON.stringify({ error: 'Чек не знайдено' })); }
        if (s.monoToken) {
          const payload = JSON.stringify({
            amount: Math.round(Number(inv.total || 0) * 100),
            ccy: 980,
            merchantPaymInfo: { reference: inv.id, destination: `Оплата чеку ${inv.ticket} (${s.name || 'СТО Авіцина'})` },
            redirectUrl: `https://${req.headers.host}/?pay=${encodeURIComponent(inv.ticket)}`
          });
          const mReq = https.request({
            hostname: 'api.monobank.ua',
            path: '/api/merchant/invoice/create',
            method: 'POST',
            headers: { 'X-Token': s.monoToken, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          }, mRes => {
            let mRaw = ''; mRes.on('data', c => mRaw += c);
            mRes.on('end', () => {
              try {
                const j = JSON.parse(mRaw);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ url: j.pageUrl || s.payUrl || '' }));
              } catch { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ url: s.payUrl || '' })); }
            });
          });
          mReq.on('error', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ url: s.payUrl || '' })); });
          mReq.write(payload); mReq.end();
          return;
        }
        if (s.liqpayPub && s.liqpayPriv) {
          const lpData = Buffer.from(JSON.stringify({
            public_key: s.liqpayPub, version: '3', action: 'pay', paytypes: 'gpay,apay,card,privat24',
            amount: Number(inv.total || 0), currency: 'UAH',
            description: `Оплата чеку ${inv.ticket} (${s.name || 'СТО Авіцина'})`,
            order_id: inv.id,
            result_url: `https://${req.headers.host}/?pay=${encodeURIComponent(inv.ticket)}`
          })).toString('base64');
          const sig = crypto.createHash('sha1').update(s.liqpayPriv + lpData + s.liqpayPriv).digest('base64');
          const lpUrl = `https://www.liqpay.ua/api/3/checkout?data=${encodeURIComponent(lpData)}&signature=${encodeURIComponent(sig)}`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ url: lpUrl }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ url: s.payUrl || '' }));
      }
      if (req.method === 'POST' && url === '/api/broadcast-tg') {
        const { chatIds, text } = JSON.parse(body);
        const db = readDB();
        const token = db.settings && db.settings.tgToken;
        let sent = 0;
        if (token && Array.isArray(chatIds)) {
          chatIds.forEach(cid => { if (cid) { sendTelegram(token, cid, text); sent++; } });
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ sent }));
      }
      res.writeHead(404); res.end('Not found');
    } catch {
      res.writeHead(400); res.end('Bad request');
    }
  });
});

server.listen(PORT, () => console.log(`СТО Авіцина сервер запущено на порту ${PORT}`));
