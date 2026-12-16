const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DB_DIR = process.env.DB_DIR || __dirname;
const DB_FILE = path.join(DB_DIR, 'db.json');
const DATABASE_URL = process.env.DATABASE_URL || '';
const sseClients = new Set();
let lastUpdateId = 0;

const EMPTY_DB = { bookings: [], categories: null, settings: null, clientBooks: {}, blockedSlots: [], directorReports: [], staff: null };
let cachedDB = null;
let pgPool = null;
let pgReady = false;

function readLocalDB() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { ...EMPTY_DB }; }
}

function writeLocalDB(data) {
  try {
    if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
  } catch {}
}

async function initDB() {
  cachedDB = readLocalDB();
  if (!DATABASE_URL) return;
  try {
    const { Pool } = require('pg');
    const isLocal = DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');
    pgPool = new Pool({
      connectionString: DATABASE_URL,
      ssl: isLocal ? false : { rejectUnauthorized: false }
    });
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS app_state (
        id INTEGER PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    const res = await pgPool.query('SELECT data FROM app_state WHERE id = 1');
    if (res.rows.length > 0 && res.rows[0].data) {
      cachedDB = res.rows[0].data;
      writeLocalDB(cachedDB);
    } else if (cachedDB && (cachedDB.settings || (cachedDB.bookings && cachedDB.bookings.length))) {
      await pgPool.query(
        'INSERT INTO app_state (id, data, updated_at) VALUES (1, $1::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()',
        [JSON.stringify(cachedDB)]
      );
    }
    pgReady = true;
    console.log('PostgreSQL підключено успішно');
  } catch (err) {
    console.error('Помилка підключення PostgreSQL, використовується локальний db.json:', err.message);
    pgPool = null;
    pgReady = false;
  }
}

function readDB() {
  if (cachedDB) return cachedDB;
  cachedDB = readLocalDB();
  return cachedDB;
}

async function writeDB(data) {
  cachedDB = data;
  writeLocalDB(data);
  if (pgPool && pgReady) {
    try {
      await pgPool.query(
        'INSERT INTO app_state (id, data, updated_at) VALUES (1, $1::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()',
        [JSON.stringify(data)]
      );
    } catch (err) {
      console.error('Помилка запису в PostgreSQL:', err.message);
    }
  }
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
    res.on('end', async () => {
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
        if (changed) { await writeDB(db); broadcast('sync', db); }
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
  if (req.method === 'GET' && (url === '/' || url === '/fop' || url === '/terms')) return serveFile(res, 'client.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/master') return serveFile(res, 'master.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/tire') return serveFile(res, 'tire.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/wash') return serveFile(res, 'wash.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/admin') return serveFile(res, 'admin.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/director') return serveFile(res, 'director.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url === '/red') return serveFile(res, 'red.html', 'text/html; charset=utf-8');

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
  req.on('end', async () => {
    try {
      if (req.method === 'PUT' && url === '/api/state') {
        const prev = readDB();
        const incoming = JSON.parse(body);
        const sourceRole = incoming.sourceRole || 'client';
        delete incoming.sourceRole;

        let next = { ...prev, ...incoming };
        if (sourceRole === 'red') {
          next = { ...prev, siteBuilder: incoming.siteBuilder || prev.siteBuilder };
        } else if (sourceRole !== 'admin') {
          if (prev.settings) next.settings = prev.settings;
          if (prev.siteBuilder) next.siteBuilder = prev.siteBuilder;
          if (Array.isArray(prev.staff) && prev.staff.length) next.staff = prev.staff;
          if (prev.categories) next.categories = prev.categories;
          if (Array.isArray(prev.news) && prev.news.length) next.news = prev.news;
          if (prev.adminPassword) next.adminPassword = prev.adminPassword;
          if (prev.directorPassword) next.directorPassword = prev.directorPassword;
        } else {
          if (prev.siteBuilder) next.siteBuilder = prev.siteBuilder;
          if (prev.settings && incoming.settings) next.settings = { ...prev.settings, ...incoming.settings };
        }

        if (Array.isArray(next.bookings) && next.bookings.length > (prev.bookings || []).length) {
          const b = next.bookings[0];
          const tgS = next.settings || {};
          if (tgS.tgToken && tgS.tgChatId) {
            sendTelegram(tgS.tgToken, tgS.tgChatId, `🔔 Новий запис ${b.ticket}\nКлієнт: ${b.clientName} (${b.clientPhone})\nАвто: ${b.carModel} (${b.carPlate})\nДата: ${b.date} о ${b.time}`);
          }
        }
        await writeDB(next);
        broadcast('sync', next);
        res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}');
      }
      if (req.method === 'POST' && url === '/api/pay/create') {
        const { invoiceId, invoice } = JSON.parse(body);
        const db = readDB();
        const inv = (db.invoices || []).find(x => x.id === invoiceId) || invoice;
        const s = db.settings || {};
        if (!inv) { res.writeHead(404); return res.end(JSON.stringify({ error: 'Чек не знайдено' })); }
        const baseTotal = Number(inv.total || 0);
        const rawPct = s.onlineDiscountPct !== undefined ? Number(s.onlineDiscountPct) : 10;
        const discPct = Number.isFinite(rawPct) ? Math.min(90, Math.max(0, rawPct)) : 10;
        const onlineAmount = baseTotal > 0 ? (discPct > 0 ? Math.max(1, Math.round(baseTotal * (100 - discPct) / 100)) : baseTotal) : 0;
        const itemsDesc = (inv.items || []).map(it => it.name).filter(Boolean).join(', ');
        const discSuffix = discPct > 0 ? ` (знижка ${discPct}% онлайн)` : '';
        const purpose = (itemsDesc ? `Оплата послуг (${inv.ticket}): ${itemsDesc}${discSuffix}` : `Оплата чеку ${inv.ticket}${discSuffix}`).slice(0, 250);

        if (s.monoToken) {
          const payload = JSON.stringify({
            amount: Math.round(onlineAmount * 100),
            ccy: 980,
            merchantPaymInfo: { reference: inv.id, destination: purpose },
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
                res.end(JSON.stringify({ url: j.pageUrl || s.payUrl || '', onlineAmount, purpose }));
              } catch { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ url: s.payUrl || '', onlineAmount, purpose })); }
            });
          });
          mReq.on('error', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ url: s.payUrl || '', onlineAmount, purpose })); });
          mReq.write(payload); mReq.end();
          return;
        }
        function resolveRroItemId(dbObj, stObj, it) {
  if (it && Number(it.rroItemId)) return Number(it.rroItemId);
  const rawName = String((it && it.name) || '').trim();
  const baseName = rawName.replace(/\s*\(\d+\s*(?:шт\.|кол\.)\)\s*$/i, '').trim().toLowerCase();
  const nameLow = rawName.toLowerCase();
  for (const cat of Object.values((dbObj && dbObj.categories) || {})) {
    const srv = (cat.services || []).find(x => (it && it.id && x.id === it.id) || (x.name && (x.name.trim().toLowerCase() === nameLow || x.name.trim().toLowerCase() === baseName)));
    if (srv) {
      const subId = cat.subcatRro && srv.group ? cat.subcatRro[srv.group] : 0;
      const id = Number(srv.rroItemId || subId || cat.rroItemId || 0);
      if (id) return id;
    }
  }
  const mapped = (stObj.rroItems || []).find(r => r.name && nameLow && (nameLow.includes(r.name.toLowerCase()) || baseName.includes(r.name.toLowerCase())));
  return Number((mapped && mapped.liqpayItemId) || stObj.rroDefaultItemId || 0);
}
        const buildRroInfo = (stObj, invObj, amt) => {
          const rawItems = (invObj.items && invObj.items.length) ? invObj.items : [{ name: `Оплата чеку ${invObj.ticket}`, price: amt }];
          const rawSum = rawItems.reduce((sum, x) => sum + (Number(x.price) || 0), 0) || amt;
          const rroItems = [];
          let accCost = 0;
          rawItems.forEach((it, idx) => {
            const itemId = resolveRroItemId(db, stObj, it);
            if (!itemId) return;
            const origP = Number(it.price) || amt;
            let cost = idx === rawItems.length - 1 ? Math.max(1, amt - accCost) : Math.max(1, Math.round(amt * (origP / rawSum)));
            accCost += cost;
            rroItems.push({ amount: 1, price: cost, cost, id: itemId });
          });
          if (!rroItems.length) return null;
          const info = { items: rroItems };
          if (stObj.rroDefaultEmail) info.delivery_emails = [stObj.rroDefaultEmail];
          return info;
        };

        if (s.liqpayPub && s.liqpayPriv) {
          const useHold = !!s.rroEnabled && !!s.rroHoldMode;
          const lpPayload = {
            public_key: s.liqpayPub, version: '3', action: useHold ? 'hold' : 'pay', paytypes: 'gpay,apay,card,privat24',
            amount: onlineAmount, currency: 'UAH',
            description: purpose,
            order_id: inv.id,
            result_url: `https://${req.headers.host}/?pay=${encodeURIComponent(inv.ticket)}`,
            server_url: `https://${req.headers.host}/api/pay/liqpay-callback`
          };
          if (s.rroEnabled && !useHold) {
            const rroInfo = buildRroInfo(s, inv, onlineAmount);
            if (rroInfo) lpPayload.rro_info = rroInfo;
          }
          const lpData = Buffer.from(JSON.stringify(lpPayload)).toString('base64');
          const sig = crypto.createHash('sha1').update(s.liqpayPriv + lpData + s.liqpayPriv).digest('base64');
          const lpUrl = `https://www.liqpay.ua/api/3/checkout?data=${encodeURIComponent(lpData)}&signature=${encodeURIComponent(sig)}`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ url: lpUrl, onlineAmount, purpose, holdMode: useHold }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ url: s.payUrl || '', onlineAmount, purpose }));
      }
      
      if (req.method === 'POST' && url === '/api/pay/fiscalize') {
        const { invoiceId } = JSON.parse(body || '{}');
        const db = readDB();
        const s = db.settings || {};
        const inv = (db.invoices || []).find(x => x.id === invoiceId);
        if (!inv) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'Чек не знайдено' })); }
        if (!s.liqpayPub || !s.liqpayPriv) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'Заповніть LiqPay Public і Private Key у розділі РРО' })); }

        const baseTotal = Number(inv.total || 0);
        const rawPct = s.onlineDiscountPct !== undefined ? Number(s.onlineDiscountPct) : 10;
        const discPct = Number.isFinite(rawPct) ? Math.min(90, Math.max(0, rawPct)) : 10;
        const onlineAmount = Number(inv.onlinePaidAmount) || (baseTotal > 0 ? (discPct > 0 ? Math.max(1, Math.round(baseTotal * (100 - discPct) / 100)) : baseTotal) : 0);

        const rawItems = (inv.items && inv.items.length) ? inv.items : [{ name: `Оплата чеку ${inv.ticket}`, price: onlineAmount }];
        const rawSum = rawItems.reduce((sum, x) => sum + (Number(x.price) || 0), 0) || onlineAmount;
        const rroItems = [];
        let accCost = 0;
        rawItems.forEach((it, idx) => {
          const itemId = resolveRroItemId(db, s, it);
          if (!itemId) return;
          const origP = Number(it.price) || onlineAmount;
          let cost = idx === rawItems.length - 1 ? Math.max(1, onlineAmount - accCost) : Math.max(1, Math.round(onlineAmount * (origP / rawSum)));
          accCost += cost;
          rroItems.push({ amount: 1, price: cost, cost, id: itemId });
        });
        if (!rroItems.length) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Вкажіть ID товару у розділі РРО' }));
        }
        const lpPayload = {
          public_key: s.liqpayPub,
          version: '3',
          action: 'hold_completion',
          order_id: inv.id,
          amount: onlineAmount,
          rro_info: { items: rroItems, ...(s.rroDefaultEmail ? { delivery_emails: [s.rroDefaultEmail] } : {}) }
        };
        const lpData = Buffer.from(JSON.stringify(lpPayload)).toString('base64');
        const sig = crypto.createHash('sha1').update(s.liqpayPriv + lpData + s.liqpayPriv).digest('base64');
        const postBody = `data=${encodeURIComponent(lpData)}&signature=${encodeURIComponent(sig)}`;

        const lpReq = https.request({
          hostname: 'www.liqpay.ua',
          path: '/api/request',
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(postBody) }
        }, lpRes => {
          let raw = ''; lpRes.on('data', c => raw += c);
          lpRes.on('end', async () => {
            try {
              const j = JSON.parse(raw);
              if (j.result === 'ok' || j.status === 'success') {
                inv.status = 'paid';
                inv.fiscalized = true;
                inv.fiscalId = j.payment_id || j.liqpay_order_id || inv.ticket;
                inv.fiscalizedAt = new Date().toLocaleString('uk-UA');
                inv.paidMethod = inv.paidMethod || 'Картка онлайн (LiqPay ПРРО)';
                await writeDB(db);
                broadcast('sync', db);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: true, invoice: inv, liqpay: j }));
              }
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: j.err_description || j.err_code || j.status || 'LiqPay не підтвердив фіскалізацію', liqpay: j }));
            } catch {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'Некоректна відповідь LiqPay' }));
            }
          });
        });
        lpReq.on('error', err => {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
        lpReq.write(postBody); lpReq.end();
        return;
      }

      if (req.method === 'POST' && url === '/api/pay/liqpay-callback') {
        const params = new URLSearchParams(body);
        const lpData = params.get('data') || '';
        const lpSig = params.get('signature') || '';
        const db = readDB();
        const s = db.settings || {};
        if (s.liqpayPriv && lpData && lpSig) {
          const expected = crypto.createHash('sha1').update(s.liqpayPriv + lpData + s.liqpayPriv).digest('base64');
          if (expected === lpSig) {
            const parsed = JSON.parse(Buffer.from(lpData, 'base64').toString('utf8'));
            const inv = (db.invoices || []).find(x => x.id === parsed.order_id);
            if (inv) {
              if (parsed.status === 'hold_wait') {
                inv.status = 'hold';
                inv.onlinePaidAmount = Number(parsed.amount) || inv.total;
                inv.paidMethod = 'Заморожено (LiqPay Hold)';
              } else if (parsed.status === 'success') {
                inv.status = 'paid';
                if (s.rroEnabled && !s.rroHoldMode) {
                  inv.fiscalized = true;
                  inv.fiscalizedAt = new Date().toLocaleString('uk-UA');
                }
              }
              await writeDB(db);
              broadcast('sync', db);
            }
          }
        }
        res.writeHead(200); return res.end('ok');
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


function getKyivNowMs() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date());
  const map = {};
  parts.forEach(p => { if (p.type !== 'literal') map[p.type] = Number(p.value); });
  return Date.UTC(map.year, map.month - 1, map.day, map.hour === 24 ? 0 : map.hour, map.minute);
}

async function checkVisitReminders() {
  try {
    const db = readDB();
    const token = db.settings && db.settings.tgToken;
    if (!token || !Array.isArray(db.bookings) || !db.clientBooks) return;
    const nowMs = getKyivNowMs();
    let changed = false;
    for (const b of db.bookings) {
      if (!b || b.status === 'cancelled' || b.status === 'done' || b.tgReminder30Sent) continue;
      if (!b.date || !b.time) continue;
      const [y, m, d] = b.date.split('-').map(Number);
      const [hh, mm] = b.time.split(':').map(Number);
      if (!y || !m || !d || Number.isNaN(hh) || Number.isNaN(mm)) continue;
      const visitMs = Date.UTC(y, m - 1, d, hh, mm);
      const diffMins = (visitMs - nowMs) / 60000;
      if (diffMins > 0 && diffMins <= 35) {
        const phoneKey = String(b.clientPhone || '').replace(/\D/g, '').slice(-9);
        const book = phoneKey ? db.clientBooks[phoneKey] : null;
        if (book && book.tgChatId) {
          const srvs = (b.services || []).map(x => x.name).filter(Boolean).join(', ');
          const addr = (db.settings && db.settings.address) || 'м. Нікополь';
          sendTelegram(
            token,
            book.tgChatId,
            `⏰ Нагадування про візит у СТО Авіцина!\nЧерез ${Math.max(1, Math.round(diffMins))} хв (о ${b.time}) чекаємо на вас.\nТалон: ${b.ticket}\nАвто: ${b.carModel || ''} (${b.carPlate || ''})\nПослуги: ${srvs || 'За записом'}\nАдреса: ${addr}`
          );
          b.tgReminder30Sent = true;
          changed = true;
        }
      }
    }
    if (changed) { await writeDB(db); broadcast('sync', db); }
  } catch {}
}
setInterval(checkVisitReminders, 60000);

initDB().then(() => {
  server.listen(PORT, () => {
    setTimeout(checkVisitReminders, 5000);
    console.log(`СТО Авіцина сервер запущено на порту ${PORT} (${pgReady ? 'PostgreSQL' : 'db.json'})`);
  });
});
