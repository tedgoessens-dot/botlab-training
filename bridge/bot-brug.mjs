// Bot-brug: koppelt de Crypto Cockpit aan je Bitvavo-account via de officiële Bitvavo API.
// Draait alleen op je eigen pc (127.0.0.1). Je API-sleutel en -geheim staan in .env en
// verlaten deze pc nooit, behalve als ondertekend verzoek naar api.bitvavo.com.
//
// Starten: node bot-brug.mjs   (Windows: dubbelklik start-brug.bat)
// Vereist: Node.js 18 of nieuwer. Geen extra pakketten nodig.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));

// ---------- instellingen ----------
function loadEnv() {
  const f = path.join(DIR, '.env');
  if (!fs.existsSync(f)) return {};
  const out = {};
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}
const E = { ...loadEnv(), ...process.env };
const CFG = {
  key: E.BITVAVO_API_KEY || '',
  secret: E.BITVAVO_API_SECRET || '',
  operatorId: parseInt(E.OPERATOR_ID || '1001', 10),
  mode: (E.MODE || 'test').toLowerCase(),            // test | live | uit
  budget: Number(E.BUDGET_EUR || 50),                 // totaal echt geld dat de brug mag uitgeven
  maxOrder: Number(E.MAX_ORDER_EUR || 10),            // maximum per aankoop
  from: E.BUDGET_FROM || '2026-12-14',                // vanaf deze datum telt het budget
  end: E.END_DATE || '2026-12-31',                    // na deze datum geen orders meer
  markets: (E.ALLOWED_MARKETS || 'ALL').toUpperCase().replace(/\s/g, ''), // ALL of bv. BTC-EUR,ETH-EUR
  port: Number(E.PORT || 8787),
  origins: (E.ALLOWED_ORIGINS || 'https://tedgoessens-dot.github.io').split(',').map((s) => s.trim()).filter(Boolean),
};
if (!['test', 'live', 'uit'].includes(CFG.mode)) CFG.mode = 'test';

// Toegangscode: alleen de cockpit met deze code mag de brug gebruiken.
const TOKF = path.join(DIR, '.token');
let TOKEN = fs.existsSync(TOKF) ? fs.readFileSync(TOKF, 'utf8').trim() : '';
if (!TOKEN) { TOKEN = crypto.randomBytes(16).toString('hex'); fs.writeFileSync(TOKF, TOKEN); }

const LOGF = path.join(DIR, 'orders.json');
const readLog = () => { try { return JSON.parse(fs.readFileSync(LOGF, 'utf8')); } catch { return []; } };
const writeLog = (a) => fs.writeFileSync(LOGF, JSON.stringify(a.slice(-500), null, 2));

// ---------- Bitvavo API ----------
const BASE = 'https://api.bitvavo.com';
async function bv(method, p, body) {
  const ts = Date.now().toString();
  const b = body ? JSON.stringify(body) : '';
  const headers = { 'Content-Type': 'application/json' };
  if (CFG.key && CFG.secret) {
    const sig = crypto.createHmac('sha256', CFG.secret).update(ts + method + '/v2' + p + b).digest('hex');
    Object.assign(headers, {
      'Bitvavo-Access-Key': CFG.key,
      'Bitvavo-Access-Signature': sig,
      'Bitvavo-Access-Timestamp': ts,
      'Bitvavo-Access-Window': '10000',
    });
  }
  const r = await fetch(BASE + '/v2' + p, { method, headers, body: b || undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok || (j && j.errorCode)) {
    const e = new Error('Bitvavo: ' + ((j && j.error) || 'HTTP ' + r.status));
    e.code = j && j.errorCode; throw e;
  }
  return j;
}

let MK = null, MKAT = 0;
async function markets() {
  if (MK && Date.now() - MKAT < 10 * 60e3) return MK;
  const all = await bv('GET', '/markets');
  MK = all.filter((m) => m.quote === 'EUR' && m.status === 'trading')
    .map((m) => ({ market: m.market, base: m.base, min: Math.max(5, Number(m.minOrderInQuoteAsset || 5)), types: m.orderTypes }))
    .sort((a, b) => a.market.localeCompare(b.market));
  MKAT = Date.now();
  return MK;
}
async function price(market) {
  const r = await bv('GET', '/ticker/price?market=' + encodeURIComponent(market));
  return Number(r.price);
}

// ---------- veiligheidsregels ----------
const ymd = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const eur = (v) => '€ ' + Number(v).toFixed(2).replace('.', ',');
const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; return e; };
const spent = (mode) => readLog().filter((o) => o.mode === mode && o.side === 'buy' && o.ok && o.date >= CFG.from)
  .reduce((a, o) => a + Number(o.amountQuote || 0), 0);

async function placeOrder(o) {
  if (CFG.mode === 'uit') throw fail('De bot-brug staat uit (MODE=uit in .env).');
  if (ymd() > CFG.end) throw fail(`Na ${CFG.end} plaatst de brug geen orders meer (END_DATE in .env).`);
  const market = String(o.market || '').toUpperCase();
  if (!/^[A-Z0-9]{1,15}-EUR$/.test(market)) throw fail('Alleen euromarkten, bijvoorbeeld BTC-EUR.');
  if (CFG.markets !== 'ALL' && !CFG.markets.split(',').includes(market)) throw fail(`${market} staat niet in ALLOWED_MARKETS.`);
  const mk = (await markets()).find((m) => m.market === market);
  if (!mk) throw fail(`${market} bestaat niet of is nu niet verhandelbaar op Bitvavo.`);
  const side = o.side === 'sell' ? 'sell' : 'buy';
  const body = { market, side, orderType: 'market', operatorId: CFG.operatorId, clientOrderId: crypto.randomUUID() };
  const p = await price(market);
  if (side === 'buy') {
    const q = Math.floor(Number(o.amountQuote) * 100) / 100;
    if (!(q >= mk.min)) throw fail(`Minimaal ${eur(mk.min)} per aankoop voor ${market}.`);
    if (q > CFG.maxOrder) throw fail(`Maximaal ${eur(CFG.maxOrder)} per aankoop (MAX_ORDER_EUR in .env).`);
    const used = spent(CFG.mode);
    if (used + q > CFG.budget + 1e-9) throw fail(`Budget op: ${eur(used)} van ${eur(CFG.budget)} gebruikt, nog ${eur(Math.max(0, CFG.budget - used))} over (${CFG.mode}).`);
    body.amountQuote = q.toFixed(2);
  } else {
    const a = Number(o.amount);
    if (!(a > 0)) throw fail('Geef het aantal munten dat je wilt verkopen.');
    if (a * p < mk.min) throw fail(`Een verkoop moet minimaal ${eur(mk.min)} waard zijn.`);
    body.amount = String(Number(a.toPrecision(8)));
  }
  const rec = { ts: Date.now(), date: ymd(), mode: CFG.mode, market, side, amountQuote: body.amountQuote || null, amount: body.amount || null,
    bot: String(o.bot || '').slice(0, 40), reason: String(o.reason || '').slice(0, 200), priceAtOrder: p };
  try {
    let res;
    if (CFG.mode === 'live') {
      res = await bv('POST', '/order', body);
    } else {
      // Teststand: niets naar Bitvavo; gesimuleerd met de echte koers en 0,25% kosten.
      const fee = 0.0025;
      if (side === 'buy') { const q = Number(body.amountQuote); const net = q / (1 + fee);
        res = { orderId: 'test-' + body.clientOrderId, status: 'filled', filledAmount: String(net / p), filledAmountQuote: net.toFixed(2), feePaid: (q - net).toFixed(2), feeCurrency: 'EUR' };
      } else { const a = Number(body.amount); const gross = a * p;
        res = { orderId: 'test-' + body.clientOrderId, status: 'filled', filledAmount: String(a), filledAmountQuote: gross.toFixed(2), feePaid: (gross * fee).toFixed(2), feeCurrency: 'EUR' }; }
    }
    Object.assign(rec, { ok: true, orderId: res.orderId, status: res.status, filledAmount: res.filledAmount, filledAmountQuote: res.filledAmountQuote, feePaid: res.feePaid, feeCurrency: res.feeCurrency });
    const log = readLog(); log.push(rec); writeLog(log);
    console.log(`[${new Date().toLocaleTimeString('nl-NL')}] ${CFG.mode.toUpperCase()} ${side === 'buy' ? 'KOOP' : 'VERKOOP'} ${market} ${body.amountQuote ? '€ ' + body.amountQuote : body.amount} → ${res.status}`);
    return { ...rec, response: res };
  } catch (e) {
    Object.assign(rec, { ok: false, error: e.message }); const log = readLog(); log.push(rec); writeLog(log);
    throw fail(e.message, 502);
  }
}

// ---------- lokale API voor de cockpit ----------
function send(res, status, obj) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }
function cors(req, res) {
  const o = req.headers.origin;
  if (o && CFG.origins.includes(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Brug-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}
const readBody = (req) => new Promise((ok, no) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e4) { no(fail('Te groot')); req.destroy(); } }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { no(fail('Ongeldige JSON')); } }); });

const server = http.createServer(async (req, res) => {
  cors(req, res);
  const o = req.headers.origin;
  if (o && !CFG.origins.includes(o)) return send(res, 403, { error: `Herkomst ${o} is niet toegestaan (ALLOWED_ORIGINS).` });
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.headers['x-brug-token'] !== TOKEN) return send(res, 401, { error: 'Onjuiste of ontbrekende toegangscode.' });
  try {
    if (req.method === 'GET' && u.pathname === '/api/status') {
      let bitvavo = false, keyOk = false, keyErr = '';
      try { await bv('GET', '/time'); bitvavo = true; } catch {}
      if (CFG.key && CFG.secret) { try { await bv('GET', '/balance'); keyOk = true; } catch (e) { keyErr = e.message; } }
      const used = spent(CFG.mode);
      return send(res, 200, { ok: true, mode: CFG.mode, budget: CFG.budget, spent: used, remaining: Math.max(0, CFG.budget - used), maxOrder: CFG.maxOrder,
        from: CFG.from, end: CFG.end, markets: CFG.markets, operatorId: CFG.operatorId, keySet: !!(CFG.key && CFG.secret), keyOk, keyErr, bitvavo });
    }
    if (req.method === 'GET' && u.pathname === '/api/markets') return send(res, 200, await markets());
    if (req.method === 'GET' && u.pathname === '/api/price') return send(res, 200, { market: u.searchParams.get('market'), price: await price(String(u.searchParams.get('market') || '').toUpperCase()) });
    if (req.method === 'GET' && u.pathname === '/api/balance') {
      if (!(CFG.key && CFG.secret)) return send(res, 200, []);
      const b = await bv('GET', '/balance');
      return send(res, 200, b.filter((x) => Number(x.available) + Number(x.inOrder) > 0).map((x) => ({ symbol: x.symbol, available: Number(x.available), inOrder: Number(x.inOrder) })));
    }
    if (req.method === 'GET' && u.pathname === '/api/orders') return send(res, 200, readLog().slice(-100).reverse());
    if (req.method === 'POST' && u.pathname === '/api/order') return send(res, 200, await placeOrder(await readBody(req)));
    return send(res, 404, { error: 'Onbekende actie.' });
  } catch (e) {
    return send(res, e.status || 500, { error: e.message });
  }
});

server.listen(CFG.port, '127.0.0.1', () => {
  const line = '─'.repeat(64);
  console.log(line);
  console.log(' Bot-brug voor Crypto Cockpit');
  console.log(line);
  console.log(` Adres:          http://127.0.0.1:${CFG.port}`);
  console.log(` Toegangscode:   ${TOKEN}`);
  console.log(` Stand:          ${CFG.mode.toUpperCase()}${CFG.mode === 'test' ? '  (orders worden gesimuleerd, niets naar Bitvavo)' : CFG.mode === 'live' ? '  (ECHTE ORDERS op Bitvavo)' : '  (geen orders)'}`);
  console.log(` Budget:         € ${CFG.budget.toFixed(2)} vanaf ${CFG.from} · max € ${CFG.maxOrder.toFixed(2)} per aankoop · tot en met ${CFG.end}`);
  console.log(` Munten:         ${CFG.markets === 'ALL' ? 'alle euromarkten op Bitvavo' : CFG.markets}`);
  console.log(` API-sleutel:    ${CFG.key && CFG.secret ? 'ingesteld' : 'NIET ingesteld (zie .env.voorbeeld)'}`);
  console.log(line);
  console.log(' Vul adres en toegangscode in bij "Handelen via bot" in je cockpit.');
  console.log(' Dit venster open laten zolang je via de bot wilt handelen.');
  console.log(line);
});
