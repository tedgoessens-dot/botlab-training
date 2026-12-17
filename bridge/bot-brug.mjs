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

// ---------- trader: automatisch handelen op signalen ----------
// De trader draait in deze brug, ook als de cockpit dicht is. Hij gebruikt dezelfde
// veiligheidsregels als handmatige orders (budget, max per order, einddatum, MODE).
const TRF = path.join(DIR, 'trader.json');
const TDEF = { on: false, coins: ['BTC-EUR', 'ADA-EUR'], orderEur: 5, target: 3, stop: 5, split: 80, maxPerDay: 6, cooldownMin: 60, maxPerCoin: 2,
  intervalMin: 5, pos: { test: {}, live: {} }, log: [], last: {}, lastRun: 0, nextRun: 0, errors: 0, stopped: '', realized: { test: 0, live: 0 } };
let TR = (() => { try { return { ...TDEF, ...JSON.parse(fs.readFileSync(TRF, 'utf8')) }; } catch { return { ...TDEF }; } })();
TR.pos = { test: {}, live: {}, ...(TR.pos || {}) }; TR.realized = { test: 0, live: 0, ...(TR.realized || {}) };
// Veiligheid: stond de trader aan in een andere stand (bijv. TEST) en draait de brug nu op LIVE, dan gaat hij uit.
if (TR.on && TR.onMode !== CFG.mode) { TR.on = false; TR.nextRun = 0; TR.stopped = `De brug staat nu op ${CFG.mode.toUpperCase()}. Zet de trader opnieuw aan om in deze stand te handelen.`; }
const saveTR = () => fs.writeFileSync(TRF, JSON.stringify({ ...TR, log: TR.log.slice(-300) }, null, 2));
const FEE = 0.0025;
const tlog = (e) => { TR.log.push({ ts: Date.now(), mode: CFG.mode, ...e }); if (TR.log.length > 300) TR.log = TR.log.slice(-300); };
const clamp = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

// indicatoren op 15-minutencandles
const emaA = (a, n) => { const k = 2 / (n + 1); let e = a[0]; return a.map((v) => (e = v * k + e * (1 - k))); };
function rsi(c, p = 14) { let g = 0, l = 0; for (let i = 1; i <= p; i++) { const x = c[i] - c[i - 1]; if (x > 0) g += x; else l -= x; } g /= p; l /= p;
  for (let i = p + 1; i < c.length; i++) { const x = c[i] - c[i - 1]; g = (g * (p - 1) + Math.max(x, 0)) / p; l = (l * (p - 1) + Math.max(-x, 0)) / p; } return l === 0 ? 100 : 100 - 100 / (1 + g / l); }
function signals(d) { // d: oud → nieuw, {o,h,l,c}
  const c = d.map((x) => x.c), n = c.length, x = c[n - 1], out = {};
  const r = rsi(c); out.RSI = r < 30 ? 1 : r > 70 ? -1 : 0;
  const w = c.slice(-20), m = w.reduce((a, v) => a + v, 0) / 20, sd = Math.sqrt(w.reduce((a, v) => a + (v - m) ** 2, 0) / 20);
  out.Bollinger = x < m - 2 * sd ? 1 : x > m + 2 * sd ? -1 : 0;
  const e20 = emaA(c, 20), e50 = emaA(c, 50); out.Trend = x > e20[n - 1] && e20[n - 1] > e50[n - 1] ? 1 : x < e20[n - 1] && e20[n - 1] < e50[n - 1] ? -1 : 0;
  const a = emaA(c, 12), b = emaA(c, 26), mc = a.map((v, i) => v - b[i]), sg = emaA(mc, 9), h = mc[n - 1] - sg[n - 1];
  out.MACD = h > 0 && mc[n - 1] > 0 ? 1 : h < 0 && mc[n - 1] < 0 ? -1 : 0;
  let po = 0, pc = 0; const ha = d.map((z, i) => { const cc = (z.o + z.h + z.l + z.c) / 4, oo = i ? (po + pc) / 2 : (z.o + z.c) / 2; po = oo; pc = cc; return cc > oo ? 1 : -1; }).slice(-3);
  out['Heikin-Ashi'] = ha.every((v) => v > 0) ? 1 : ha.every((v) => v < 0) ? -1 : 0;
  const prev = d.slice(-21, -1), hh = Math.max(...prev.map((z) => z.h)), ll = Math.min(...prev.map((z) => z.l)); out.Uitbraak = x > hh ? 1 : x < ll ? -1 : 0;
  const v = Object.values(out), k = v.filter((q) => q === 1).length, s = v.filter((q) => q === -1).length;
  return { score: (k - s) / v.length, k, s, n: v.length, rsi: r, detail: out, price: x };
}
async function candles(market) {
  const r = await bv('GET', `/${market}/candles?interval=15m&limit=100`);
  return r.map((z) => ({ t: +z[0], o: +z[1], h: +z[2], l: +z[3], c: +z[4] })).sort((a, b) => a.t - b.t);
}
const ordersToday = () => TR.log.filter((e) => e.trade && e.mode === CFG.mode && ymd(new Date(e.ts)) === ymd()).length;
let RUNNING = false;
async function runTrader(force = false) {
  if (RUNNING) return; if (!TR.on && !force) return; RUNNING = true;
  try {
    if (CFG.mode === 'uit') { TR.on = false; TR.stopped = 'De brug staat op MODE=uit.'; return; }
    if (ymd() > CFG.end) { TR.on = false; TR.stopped = `Einddatum ${CFG.end} voorbij.`; tlog({ msg: TR.stopped }); return; }
    const mk = await markets(); const P = TR.pos[CFG.mode] = TR.pos[CFG.mode] || {};
    let bal = null; if (CFG.mode === 'live') { try { bal = Object.fromEntries((await bv('GET', '/balance')).map((b) => [b.symbol, Number(b.available)])); } catch (e) { throw new Error('Saldo ophalen mislukt: ' + e.message); } }
    let runErr = 0;
    for (const market of TR.coins) { try {
      const m = mk.find((x) => x.market === market); if (!m) { TR.last[market] = { t: Date.now(), err: 'niet verhandelbaar' }; continue; }
      let sig; try { sig = signals(await candles(market)); } catch (e) { TR.last[market] = { t: Date.now(), err: e.message }; continue; }
      const p = sig.price, pp = P[market] || { qty: 0, cost: 0, buys: 0, lastBuy: 0 }; P[market] = pp;
      let act = 'houd', why = 'Geen duidelijk signaal';
      const avg = pp.qty > 0 ? pp.cost / pp.qty : 0, gain = avg ? (p * (1 - FEE)) / avg - 1 : 0, val = pp.qty * p;
      // verkopen
      if (pp.qty > 0 && val >= 1) {
        let frac = 0;
        if (gain <= -TR.stop / 100) { frac = 1; why = `Stop-loss: ${(gain * 100).toFixed(1)}%`; }
        else if (gain >= TR.target / 100) { frac = TR.split / 100; why = `Winstdoel +${TR.target}% gehaald (${(gain * 100).toFixed(1)}%)`; }
        else if (sig.score <= -0.33 && gain >= 0.01) { frac = TR.split / 100; why = `Verkoopsignaal en ${(gain * 100).toFixed(1)}% winst`; }
        if (frac > 0) {
          let qty = pp.qty * frac; if (qty * p < m.min || (pp.qty - qty) * p < m.min) qty = pp.qty; // deel of restant onder het Bitvavo-minimum: dan alles
          if (bal) qty = Math.min(qty, bal[market.split('-')[0]] || 0);
          if (qty * p >= m.min) {
            if (ordersToday() >= TR.maxPerDay) { act = 'houd'; why += ' · daglimiet orders bereikt'; }
            else {
              const r = await placeOrder({ market, side: 'sell', amount: qty, bot: 'Trader', reason: why });
              const fa = Number(r.filledAmount) || qty, got = Number(r.filledAmountQuote) - (r.feeCurrency === 'EUR' ? Number(r.feePaid) || 0 : 0);
              const cOut = pp.cost * Math.min(1, fa / pp.qty); pp.qty = Math.max(0, pp.qty - fa); pp.cost = Math.max(0, pp.cost - cOut); pp.buys = 0; if (pp.qty * p < 0.01) { pp.qty = 0; pp.cost = 0; }
              const pl = got - cOut; TR.realized[CFG.mode] = (TR.realized[CFG.mode] || 0) + pl; act = 'verkoop';
              tlog({ trade: true, market, side: 'sell', eur: got, qty: fa, price: p, reason: why, score: sig.score, pl });
            }
          } else why += ' · te klein om te verkopen (min ' + eur(m.min) + ')';
        }
      }
      // kopen
      if (act === 'houd' && sig.score >= 0.33) {
        const used = spent(CFG.mode), amt = Math.min(TR.orderEur, CFG.maxOrder);
        if (pp.buys >= TR.maxPerCoin) why = `Koopsignaal, maar al ${pp.buys} aankopen open in ${market}`;
        else if (Date.now() - (pp.lastBuy || 0) < TR.cooldownMin * 60e3) why = 'Koopsignaal, maar wacht na vorige aankoop';
        else if (ordersToday() >= TR.maxPerDay) why = 'Koopsignaal, maar daglimiet orders bereikt';
        else if (used + amt > CFG.budget + 1e-9) why = `Koopsignaal, maar budget op (${eur(used)} van ${eur(CFG.budget)})`;
        else if (amt < m.min) why = `Ordergrootte onder minimum ${eur(m.min)}`;
        else if (bal && (bal.EUR || 0) < amt) why = `Koopsignaal, maar te weinig euro op Bitvavo (${eur(bal.EUR || 0)})`;
        else {
          why = `Koopsignaal: ${sig.k} van ${sig.n} methodes positief`;
          const r = await placeOrder({ market, side: 'buy', amountQuote: amt, bot: 'Trader', reason: why });
          const fa = Number(r.filledAmount) || 0, cost = Number(r.filledAmountQuote) + (r.feeCurrency === 'EUR' ? Number(r.feePaid) || 0 : 0);
          pp.qty += fa; pp.cost += cost; pp.buys = (pp.buys || 0) + 1; pp.lastBuy = Date.now(); act = 'koop';
          tlog({ trade: true, market, side: 'buy', eur: cost, qty: fa, price: p, reason: why, score: sig.score });
        }
      } else if (act === 'houd' && sig.score <= -0.33 && !(pp.qty > 0)) why = 'Verkoopsignaal, maar de trader heeft hier niets';
      TR.last[market] = { t: Date.now(), score: sig.score, k: sig.k, s: sig.s, n: sig.n, rsi: sig.rsi, detail: sig.detail, price: p, act, why, qty: pp.qty, cost: pp.cost };
    } catch (e) { runErr++; TR.errors++; TR.last[market] = { ...(TR.last[market] || {}), t: Date.now(), err: e.message }; tlog({ msg: `Fout bij ${market}: ${e.message}` });
      console.log(`[${new Date().toLocaleTimeString('nl-NL')}] TRADER fout ${market}: ${e.message}`);
      if (TR.errors >= 3) { TR.on = false; TR.stopped = 'Trader gestopt na 3 fouten op rij: ' + e.message; console.log(' TRADER UIT: ' + TR.stopped); break; } } }
    if (!runErr) TR.errors = 0;
  } catch (e) {
    TR.errors++; tlog({ msg: 'Fout: ' + e.message });
    console.log(`[${new Date().toLocaleTimeString('nl-NL')}] TRADER fout: ${e.message}`);
    if (TR.errors >= 3) { TR.on = false; TR.stopped = 'Trader gestopt na 3 fouten op rij: ' + e.message; console.log(' TRADER UIT: ' + TR.stopped); }
  } finally {
    TR.lastRun = Date.now(); TR.nextRun = TR.on ? Date.now() + TR.intervalMin * 60e3 : 0; RUNNING = false; saveTR();
  }
}
setInterval(() => { if (TR.on && Date.now() >= (TR.nextRun || 0)) runTrader(); }, 15e3);

function traderView() {
  const P = TR.pos[CFG.mode] || {};
  return { on: TR.on, mode: CFG.mode, coins: TR.coins, orderEur: TR.orderEur, target: TR.target, stop: TR.stop, split: TR.split, maxPerDay: TR.maxPerDay,
    cooldownMin: TR.cooldownMin, maxPerCoin: TR.maxPerCoin, intervalMin: TR.intervalMin, lastRun: TR.lastRun, nextRun: TR.nextRun, running: RUNNING,
    stopped: TR.stopped, ordersToday: ordersToday(), realized: TR.realized[CFG.mode] || 0, pos: P, last: TR.last,
    log: TR.log.slice(-60).reverse(), budget: CFG.budget, spent: spent(CFG.mode), maxOrder: CFG.maxOrder, end: CFG.end };
}
async function setTrader(b) {
  if (b.coins !== undefined) {
    const mk = await markets(); const ok = new Set(mk.map((m) => m.market));
    const list = (Array.isArray(b.coins) ? b.coins : []).map((x) => String(x).toUpperCase()).filter((x) => /^[A-Z0-9]{1,15}-EUR$/.test(x) && ok.has(x) && (CFG.markets === 'ALL' || CFG.markets.split(',').includes(x)));
    TR.coins = [...new Set(list)].slice(0, 10);
  }
  TR.orderEur = clamp(b.orderEur ?? TR.orderEur, 5, CFG.maxOrder, 5); TR.target = clamp(b.target ?? TR.target, 0.5, 100, 3); TR.stop = clamp(b.stop ?? TR.stop, 1, 50, 5);
  TR.split = clamp(b.split ?? TR.split, 10, 100, 80); TR.maxPerDay = Math.round(clamp(b.maxPerDay ?? TR.maxPerDay, 1, 48, 6)); TR.cooldownMin = Math.round(clamp(b.cooldownMin ?? TR.cooldownMin, 5, 1440, 60));
  TR.maxPerCoin = Math.round(clamp(b.maxPerCoin ?? TR.maxPerCoin, 1, 10, 2)); TR.intervalMin = Math.round(clamp(b.intervalMin ?? TR.intervalMin, 1, 60, 5));
  if (b.on === true && !TR.on) {
    if (CFG.mode === 'uit') throw fail('De brug staat op MODE=uit: de trader kan niet aan.');
    if (ymd() > CFG.end) throw fail(`Na ${CFG.end} kan de trader niet meer aan (END_DATE).`);
    if (!TR.coins.length) throw fail('Kies eerst minstens één munt.');
    if (CFG.mode === 'live' && b.confirmLive !== true) throw fail('Bevestig dat de trader met echt geld mag handelen.');
    if (CFG.mode === 'live' && !(CFG.key && CFG.secret)) throw fail('Geen API-sleutel ingesteld in .env.');
    TR.on = true; TR.onMode = CFG.mode; TR.stopped = ''; TR.errors = 0; TR.nextRun = 0; tlog({ msg: `Trader AAN (${CFG.mode.toUpperCase()}) · ${TR.coins.join(', ')}` });
    console.log(`[${new Date().toLocaleTimeString('nl-NL')}] TRADER AAN · ${CFG.mode.toUpperCase()} · ${TR.coins.join(', ')}`);
  } else if (b.on === false && TR.on) {
    TR.on = false; TR.nextRun = 0; tlog({ msg: 'Trader UIT' }); console.log(`[${new Date().toLocaleTimeString('nl-NL')}] TRADER UIT`);
  }
  saveTR(); if (TR.on && b.on === true) runTrader();
  return traderView();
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
    if (req.method === 'GET' && u.pathname === '/api/trader') return send(res, 200, traderView());
    if (req.method === 'POST' && u.pathname === '/api/trader') return send(res, 200, await setTrader(await readBody(req)));
    if (req.method === 'POST' && u.pathname === '/api/trader/run') { await runTrader(true); return send(res, 200, traderView()); }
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
  console.log(` Trader:         ${TR.on ? 'AAN' : 'uit'} · ${TR.coins.join(', ') || 'geen munten'} (aan/uit in het dashboard)`);
  console.log(line);
  console.log(' Vul adres en toegangscode in bij "Handelen via bot" in je cockpit.');
  console.log(' Dit venster open laten zolang je via de bot wilt handelen.');
  console.log(line);
});
