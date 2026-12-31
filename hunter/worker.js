// rixo-hunter-test — Phase 10 isolated Opportunity Finder TEST build.
// Option A authorized Dec 29, 2026. Gate 1 was NOT a clean pass (combined
// worst p99/max 11ms); layers passed separately, so layers are NEVER
// combined here: one symbol per quote/candle invocation, alerts separate,
// no overlapping jobs (DO lock). Paper-only proposals, no order path exists.
// No production endpoints, credentials, or account data. $0, existing
// providers only. Stocks/forex live only if test Worker secrets
// FINNHUB_API_KEY / TWELVE_DATA_API_KEY are set by Hbk in the dashboard;
// otherwise labelled fixture data, never shown as live, never pushed.
const VERSION = "hunter-test-8";
export const SETUP_TTL_MS = 10*60*1000; // stored setup expiry; alert slots every 8 min, send within 10 min of evaluation or not at all
export const SYMBOLS = ["AAPL", "NVDA", "TSLA", "SPY", "BTC", "ETH", "EUR/USD"];
export const WEIGHTS = { trend: 25, momentum: 20, volume: 15, entry: 15, rr: 15, context: 10 };
export const RISK = { riskPct: 0.5, dailyLossPct: 1, maxPosition: 150, minRR: 2,
  testEquity: 300, testBuyingPower: 300, feePct: 0.1, slippagePct: 0.05 };
export const QUOTA_CAPS = { twelvePerDay: 250, finnhubPerDay: 500, krakenPerDay: 1000 };
const enc = new TextEncoder();
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const ub64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const CORS = { "access-control-allow-origin": "https://jvirden31.github.io",
  "access-control-allow-headers": "content-type, x-hunter-admin", "access-control-allow-methods": "GET,POST,OPTIONS" };
const J = (o, s = 200) => Response.json(o, { status: s, headers: CORS });
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const round2 = v => Math.round(v * 100) / 100;

// ---------- indicators (genuine candles only; missing stays missing) ----------
export function ema(values, period) {
  if (!values || values.length < period) return null;
  const k = 2 / (period + 1); let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}
export function rsi(closes, period = 14) {
  if (!closes || closes.length < period + 1) return null;
  let gain = 0, loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1]; if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + (gain / period) / (loss / period));
}
export function atr(candles, period = 14) {
  if (!candles || candles.length < period + 1) return null;
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    sum += Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
  }
  return sum / period;
}
export function aggregate(candles, factor) { // genuine aggregation, gaps unfilled
  const out = [];
  for (let i = 0; i + factor <= candles.length; i += factor) {
    const g = candles.slice(i, i + factor);
    out.push({ t: g[0].t, o: g[0].o, h: Math.max(...g.map(c => c.h)),
      l: Math.min(...g.map(c => c.l)), c: g[g.length - 1].c,
      v: g.every(c => c.v != null) ? g.reduce((a, c) => a + c.v, 0) : null });
  }
  return out;
}

export function validateCandle(c) {
  if (!c || !Number.isFinite(c.t) || c.t <= 0) return false;
  const { o, h, l, c: close } = c;
  if (![o,h,l,close].every(v => Number.isFinite(v) && v > 0)) return false;
  if (h < Math.max(o, close, l) || l > Math.min(o, close, h)) return false;
  if (c.v != null && (!Number.isFinite(c.v) || c.v < 0)) return false;
  return true;
}
export function validateCandles(candles) {
  const valid = [], seen = new Set(); let rejected = 0;
  for (const c of candles || []) {
    if (!validateCandle(c) || seen.has(c.t)) { rejected++; continue; }
    seen.add(c.t); valid.push(c);
  }
  valid.sort((a,b)=>a.t-b.t);
  return { candles: valid, rejected, genuine: valid.length >= 55 };
}
export function parseTwelveCandles(values, symbol) {
  const raw = (values || []).slice().reverse().map(v => ({
    t: Date.parse(String(v?.datetime ?? "").replace(" ","T") + "Z"),
    o: v?.open == null || v.open === "" ? NaN : Number(v.open),
    h: v?.high == null || v.high === "" ? NaN : Number(v.high),
    l: v?.low == null || v.low === "" ? NaN : Number(v.low),
    c: v?.close == null || v.close === "" ? NaN : Number(v.close),
    v: symbol === "EUR/USD" ? null : (v?.volume == null || v.volume === "" ? null : Number(v.volume)) }));
  return validateCandles(raw);
}

// ---------- freshness / quiet hours ----------
export function freshness(symbol, quoteAt, now) {
  if (!quoteAt || !isFinite(quoteAt)) return { ok: false, reason: "missing timestamp", ageSec: null };
  const ageSec = Math.round((now - quoteAt) / 1000);
  const limit = symbol === "EUR/USD" ? 120 : 60;
  if (ageSec < -5) return { ok: false, reason: "future timestamp", ageSec };
  return { ok: ageSec <= limit, ageSec, limitSec: limit,
    label: symbol === "EUR/USD" ? "Forex quote — up to 120 seconds old" : "60-second freshness" };
}
export function quietNow(now = new Date(), tz = "America/New_York") {
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(now));
  return h >= 22 || h < 8;
}
export function marketOpen(symbol, now = new Date()) {
  if (symbol === "BTC" || symbol === "ETH") return true;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York",
    weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(now);
  const get = t => parts.find(p => p.type === t)?.value;
  const day = get("weekday"), mins = Number(get("hour")) * 60 + Number(get("minute"));
  if (symbol === "EUR/USD") return !(day === "Sat" || (day === "Sun" && mins < 17 * 60) || (day === "Fri" && mins >= 17 * 60));
  return ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day) && mins >= 570 && mins < 960;
}

// ---------- scoring: 25/20/15/15/15/10, EUR/USD volume unavailable (max 85) ----------
export function scoreSetup(input) {
  const { symbol, quote, candles, now = Date.now(), equity = RISK.testEquity,
    buyingPower = RISK.testBuyingPower, dailyLossUsedPct = 0, spyTrend = null, candleSource = "unknown", candleGenuine = false } = input;
  const evidence = [], conflicts = [], avoid = [], rejects = [];
  const parts = { trend: 0, momentum: 0, volume: 0, entry: 0, rr: 0, context: 0 };
  if (!SYMBOLS.includes(symbol)) rejects.push("symbol not in test universe");
  if (!quote || !isFinite(quote.price) || quote.price <= 0) rejects.push("missing quote price");
  const fresh = freshness(symbol, quote?.at, now);
  if (quote?.live && !fresh.ok) rejects.push("stale/missing quote: " + (fresh.reason || fresh.ageSec + "s old"));
  if (!candles || candles.length < 55) rejects.push("insufficient genuine candles");
  else if (!candles.every(validateCandle)) rejects.push("invalid candle data (OHLC/timestamp validation failed)");
  if (dailyLossUsedPct >= RISK.dailyLossPct) rejects.push("daily loss limit reached");
  if (rejects.length) return { symbol, ok: false, rejects, score: 0, parts, evidence, conflicts, avoid, fresh, evaluatedAt: now, quoteAt: quote?.at ?? null, quoteAgeAtEvalSec: fresh.ageSec, source: quote?.source || null, live: !!quote?.live, price: quote?.price ?? null, candleSource, candleGenuine, expiresAt: now + SETUP_TTL_MS };
  const closes = candles.map(c => c.c);
  const price = quote.price;
  const e20 = ema(closes, 20), e50 = ema(closes, 50);
  const h4 = aggregate(candles, 4), h4closes = h4.map(c => c.c);
  const e20h4 = ema(h4closes, 20);
  const r = rsi(closes), a = atr(candles);
  if (![e20,e50,r,a].every(Number.isFinite) || (e20h4 != null && !Number.isFinite(e20h4)) || a <= 0)
    return { symbol, ok: false, rejects: ["indicator data missing"], score: 0, parts, evidence, conflicts, avoid, fresh, evaluatedAt: now, quoteAt: quote.at, quoteAgeAtEvalSec: fresh.ageSec, source: quote.source, live: !!quote.live, price, candleSource, candleGenuine, expiresAt: now + SETUP_TTL_MS };
  // Trend 25
  if (price > e20) { parts.trend += 8; evidence.push("price above 1h EMA20"); } else conflicts.push("price below 1h EMA20");
  if (e20 > e50) { parts.trend += 9; evidence.push("1h EMA20 above EMA50"); } else conflicts.push("1h EMA20 below EMA50");
  if (e20h4 != null && price > e20h4) { parts.trend += 8; evidence.push("price above aggregated 4h EMA20"); }
  else conflicts.push("price below aggregated 4h EMA20");
  // Momentum 20 — overbought penalized, never a bullish vote
  if (r >= 50 && r <= 65) { parts.momentum += 14; evidence.push("RSI " + r.toFixed(0) + " in healthy momentum zone"); }
  else if (r > 65 && r <= 72) { parts.momentum += 7; conflicts.push("RSI " + r.toFixed(0) + " extended"); }
  else if (r > 72) { conflicts.push("RSI " + r.toFixed(0) + " overbought — reversal risk"); avoid.push("overbought, chasing risk"); }
  else if (r >= 40) { parts.momentum += 6; conflicts.push("RSI " + r.toFixed(0) + " weak momentum"); }
  else conflicts.push("RSI " + r.toFixed(0) + " bearish momentum");
  const roc = (closes[closes.length - 1] / closes[closes.length - 11] - 1) * 100;
  if (roc > 0.5) { parts.momentum += 6; evidence.push("10h rate of change +" + roc.toFixed(2) + "%"); }
  else if (roc > 0) parts.momentum += 3; else conflicts.push("10h rate of change " + roc.toFixed(2) + "%");
  parts.momentum = clamp(parts.momentum, 0, 20);
  // Volume 15 — genuine only; EUR/USD unavailable, max total 85
  let volumeAvailable = false;
  if (symbol !== "EUR/USD" && candles.every(c => c.v != null)) {
    volumeAvailable = true;
    const vols = candles.map(c => c.v);
    const avg = vols.slice(-21, -1).reduce((x, y) => x + y, 0) / 20;
    const last = vols[vols.length - 1];
    if (avg > 0 && last >= avg * 1.5) { parts.volume = 15; evidence.push("volume " + (last / avg).toFixed(1) + "x 20h average"); }
    else if (avg > 0 && last >= avg) { parts.volume = 10; evidence.push("volume above 20h average"); }
    else if (avg > 0 && last >= avg * 0.6) { parts.volume = 5; conflicts.push("volume below average"); }
    else conflicts.push("volume well below average");
  } else {
    conflicts.push("genuine volume unavailable — 15 points unavailable, max score 85");
  }
  // Entry structure 15 + stop/targets from genuine swing levels and ATR
  const recent = candles.slice(-30);
  const support = Math.min(...recent.map(c => c.l));
  const resistance = Math.max(...recent.map(c => c.h));
  const entryLow = price - 0.25 * a, entryHigh = price + 0.1 * a;
  const stop = Math.min(support - 0.1 * a, price - 1.0 * a);
  const riskPerUnit = price - stop;
  if (!(stop > 0) || riskPerUnit <= 0 || riskPerUnit > 3 * a) rejects.push("invalid/arbitrary stop");
  if (price > resistance + 0.5 * a) rejects.push("missed entry — extended beyond resistance");
  const distToSupport = (price - support) / a;
  if (distToSupport <= 1.5) { parts.entry += 9; evidence.push("entry near genuine support"); }
  else if (distToSupport <= 3) parts.entry += 5; else { conflicts.push("entry far above support"); avoid.push("poor entry location"); }
  if (price <= resistance) parts.entry += 6; else conflicts.push("price above recent resistance");
  // Reward/risk 15 after fees + slippage; min 2:1 hard refusal
  const costPct = (RISK.feePct + RISK.slippagePct) * 2 / 100;
  const target1 = price + 2 * riskPerUnit, target2 = price + 3 * riskPerUnit;
  const netRisk = riskPerUnit + price * costPct;
  const netReward1 = 2 * riskPerUnit - price * costPct;
  const rr1 = netRisk > 0 ? netReward1 / netRisk : 0;
  const resistanceRR = netRisk > 0 ? (resistance - price - price * costPct) / netRisk : 0;
  if (rr1 < RISK.minRR) rejects.push("reward/risk after fees " + rr1.toFixed(2) + ":1 below 2:1");
  if (resistance > price && resistanceRR < 1) avoid.push("resistance too close for 2R target");
  parts.rr = clamp(Math.round(rr1 / 3 * 15), 0, 15);
  if (rr1 >= 2) evidence.push("2R target R:R after fees " + rr1.toFixed(2) + ":1");
  // Context 10
  const atrPct = a / price * 100;
  if (atrPct >= 0.1 && atrPct <= 2.5) { parts.context += 5; evidence.push("ATR volatility in usable range"); }
  else conflicts.push("ATR volatility outside usable range (" + atrPct.toFixed(2) + "%)");
  if (marketOpen(symbol, new Date(now))) parts.context += 3; else conflicts.push("market closed for symbol");
  if (spyTrend == null) parts.context += 2;
  else if (spyTrend > 0) { parts.context += 2; evidence.push("SPY context positive"); }
  else conflicts.push("SPY context negative");
  parts.context = clamp(parts.context, 0, 10);
  const score = parts.trend + parts.momentum + parts.volume + parts.entry + parts.rr + parts.context;
  const maxScore = volumeAvailable ? 100 : 85;
  // Sizing: stop-distance, caps, buying power
  const maxRiskDollars = equity * RISK.riskPct / 100;
  let qty = riskPerUnit > 0 ? maxRiskDollars / riskPerUnit : 0;
  let positionValue = qty * price;
  if (positionValue > RISK.maxPosition) { qty = RISK.maxPosition / price; positionValue = RISK.maxPosition; }
  if (positionValue > buyingPower) { qty = buyingPower / price; positionValue = buyingPower; }
  if (qty <= 0 || positionValue <= 0) rejects.push("position size zero under caps/buying power");
  if (!candleGenuine) { conflicts.push("candle indicators not genuine ("+candleSource+") — Strong push blocked until genuine candles"); avoid.push("fixture/unknown candle indicators"); }
  const ok = rejects.length === 0;
  const strong = ok && score >= 80 && candleGenuine;
  return { symbol, direction: "long", ok, strong, developing: ok && !strong, score, maxScore,
    parts, evidence, conflicts, avoid, rejects, fresh,
    price, source: quote.source, live: !!quote.live, quoteAt: quote.at,
    candleAt: candles[candles.length - 1].t, candleSource, candleGenuine, candleCount: candles.length,
    entryZone: [round2(entryLow), round2(entryHigh)], stop: round2(stop),
    invalidation: "1h close below stop " + round2(stop),
    target1: round2(target1), target2: round2(target2), rrAfterFees: round2(rr1),
    qty: Math.round(qty * 10000) / 10000, positionValue: round2(positionValue),
    maxRisk: round2(qty * netRisk), rsi: round2(r), atr: round2(a),
    wording: "PROPOSAL — NOT AN ORDER", note: "Score ranks evidence; not a probability of profit.",
    evaluatedAt: now, quoteAgeAtEvalSec: fresh.ageSec, expiresAt: now + SETUP_TTL_MS };
}

// ---------- dedupe / cooldown / alert decision ----------
export function alertDecision(setup, alertLog, now, opts = {}) {
  if (!setup?.ok || !setup.strong) return { send: false, reason: "not Strong" };
  if (!setup.live) return { send: false, reason: "fixture/test data never pushes" };
  if (!setup.candleGenuine) return { send: false, reason: "candle indicators not genuine — Strong push blocked" };
  if (!setup.evaluatedAt || !setup.fresh?.ok) return { send: false, reason: "quote was not fresh at evaluation" };
  if (now > setup.expiresAt) return { send: false, reason: "expired" };
  if (quietNow(new Date(now), opts.tz)) return { send: false, reason: "quiet hours — held alert expires, no morning burst", heldExpired: true };
  if (!setup.candleAt || !isFinite(setup.candleAt) || now - setup.candleAt > 3*3600*1000 || setup.candleAt > now + 3600*1000)
    return { send: false, reason: "stale/missing candles" };
  const key = setup.symbol + "|" + setup.direction + "|" + Math.round(setup.entryZone[0] * 100) + "|" + Math.floor(setup.score / 5);
  const prev = (alertLog || []).find(a => a.key === key);
  if (prev && now - prev.at < 4 * 3600 * 1000) return { send: false, reason: "duplicate/cooldown", key };
  return { send: true, key };
}


export function twelveTimeToUtcMs(datetime) {
  // Twelve Data datetime is exchange wall time (America/New_York for US
  // stocks; EUR/USD series also returned in that zone in test). Convert
  // wall time to UTC using Intl offset, never append Z blindly.
  const m = String(datetime).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return Date.parse(datetime);
  const [,Y,Mo,D,H,Mi,Se] = m.map(Number);
  let utc = Date.UTC(Y, Mo-1, D, H, Mi, Se||0);
  for (let i=0;i<2;i++) {
    const parts = new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date(utc));
    const g=t=>Number(parts.find(x=>x.type===t).value);
    const asUtc = Date.UTC(g("year"),g("month")-1,g("day"),g("hour"),g("minute"),g("second"));
    utc += Date.UTC(Y,Mo-1,D,H,Mi,Se||0) - asUtc;
  }
  return utc;
}

// ---------- providers (existing only; secrets are test-Worker secrets) ----------
export function fixtureData(symbol, now = Date.now()) {
  // Deterministic labelled fixture — never live, never pushed.
  const base = { AAPL: 260, NVDA: 180, TSLA: 380, SPY: 690, BTC: 90000, ETH: 3000, "EUR/USD": 1.08 }[symbol] || 100;
  const candles = [];
  for (let i = 0; i < 120; i++) {
    const drift = 1 + i * 0.0012, wave = 1 + Math.sin(i / 6) * 0.004;
    const c = base * drift * wave, o = c * 0.999;
    candles.push({ t: now - (120 - i) * 3600e3, o, h: c * 1.002, l: c * 0.997, c,
      v: symbol === "EUR/USD" ? null : 1000 + (i % 7) * 120 });
  }
  return { quote: { price: candles[candles.length - 1].c, at: now, source: "fixture-test", live: false }, candles };
}
async function fetchJson(fetchFn, url, headers) {
  const r = await fetchFn(url, { headers: headers || {} });
  if (!r.ok) throw new Error("provider HTTP " + r.status);
  return r.json();
}
export async function providerQuote(env, symbol, fetchFn = fetch, now = Date.now()) {
  if (symbol === "BTC" || symbol === "ETH") {
    const pair = symbol === "BTC" ? "XBTUSD" : "ETHUSD";
    const j = await fetchJson(fetchFn, "https://api.kraken.com/0/public/Ticker?pair=" + pair);
    const row = Object.values(j.result || {})[0];
    if (!row) throw new Error("Kraken quote missing");
    return { quote: { price: Number(row.c[0]), at: now, source: "Kraken", live: true }, provider: "kraken" };
  }
  if (symbol === "EUR/USD") {
    if (!env.TWELVE_DATA_API_KEY) return { ...fixtureData(symbol, now), provider: "fixture", missingSecret: "TWELVE_DATA_API_KEY" };
    const j = await fetchJson(fetchFn, "https://api.twelvedata.com/quote?symbol=EUR/USD&apikey=" + env.TWELVE_DATA_API_KEY);
    const at = j.last_quote_at ? j.last_quote_at * 1000 : (j.timestamp ? j.timestamp * 1000 : null);
    return { quote: { price: Number(j.close), at, source: "Twelve Data", live: true }, provider: "twelve" };
  }
  if (!env.FINNHUB_API_KEY) return { ...fixtureData(symbol, now), provider: "fixture", missingSecret: "FINNHUB_API_KEY" };
  const j = await fetchJson(fetchFn, "https://finnhub.io/api/v1/quote?symbol=" + symbol + "&token=" + env.FINNHUB_API_KEY);
  return { quote: { price: Number(j.c), at: j.t ? j.t * 1000 : null, source: "Finnhub", live: true }, provider: "finnhub" };
}
export async function providerCandles(env, symbol, fetchFn = fetch, now = Date.now()) {
  if (symbol === "BTC" || symbol === "ETH") {
    const pair = symbol === "BTC" ? "XBTUSD" : "ETHUSD";
    const j = await fetchJson(fetchFn, "https://api.kraken.com/0/public/OHLC?pair=" + pair + "&interval=60");
    const rows = Object.values(j.result || {}).find(v => Array.isArray(v)) || [];
    const parsed = validateCandles(rows.map(r => ({ t: Number(r[0]) * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[6] })));
    return { candles: parsed.candles, rejected: parsed.rejected, provider: "kraken", source: "Kraken", genuine: parsed.genuine };
  }
  if (!env.TWELVE_DATA_API_KEY) return { candles: fixtureData(symbol, now).candles, provider: "fixture", source: "fixture-test", genuine: false, missingSecret: "TWELVE_DATA_API_KEY" };
  const sym = encodeURIComponent(symbol);
  const j = await fetchJson(fetchFn, "https://api.twelvedata.com/time_series?symbol=" + sym + "&interval=1h&outputsize=120&timezone=UTC&apikey=" + env.TWELVE_DATA_API_KEY);
  if (j.status === "error" || j.code) throw new Error("Twelve Data error " + (j.code || j.status));
  const parsed = parseTwelveCandles(j.values, symbol); // timezone=UTC requested explicitly
  return { candles: parsed.candles, rejected: parsed.rejected, provider: "twelve", source: "Twelve Data", genuine: parsed.genuine };
}

// ---------- push (separate test subscription, VAPID in test DO) ----------
async function hkdf(ikm, salt, info, bytes) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
}
export async function pushEncrypt(sub, payload) {
  const subPubBytes = ub64(sub.keys.p256dh), auth = ub64(sub.keys.auth);
  const subPub = await crypto.subtle.importKey("raw", subPubBytes, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: subPub }, eph.privateKey, 256));
  const ikm = await hkdf(secret, auth, cat(enc.encode("WebPush: info\0"), subPubBytes, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, cat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array(4); new DataView(rs.buffer).setUint32(0, 4096);
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function getVapid(env) {
  const stub = env.HUNTER_STATE.get(env.HUNTER_STATE.idFromName("hunter-test"));
  const r = await stub.fetch("https://hunter/vapid"); return r.json();
}
async function pushSend(env, sub, payload, fetchFn = fetch) {
  const v = await getVapid(env);
  const key = await crypto.subtle.importKey("jwk", v.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const aud = new URL(sub.endpoint).origin;
  const h = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const b = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 3600, sub: "https://jvirden31.github.io" })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(h + "." + b));
  const body = await pushEncrypt(sub, payload);
  const r = await fetchFn(sub.endpoint, { method: "POST", headers: {
    "content-encoding": "aes128gcm", "content-type": "application/octet-stream",
    ttl: "3600", urgency: "normal", authorization: "vapid t=" + h + "." + b + "." + b64u(sig) + ", k=" + v.pub }, body });
  return r.status; // accepted != delivered
}

// ---------- state (DO SQLite, test only) ----------
const blankState = () => ({ enabled: true, quotes: {}, candles: {}, candleMeta: {}, setups: [], alertLog: [],
  pushSub: null, quota: {}, layers: {}, lock: null, errors: [] });
async function loadState(env) {
  const stub = env.HUNTER_STATE.get(env.HUNTER_STATE.idFromName("hunter-test"));
  const r = await stub.fetch("https://hunter/state"); return { stub, state: await r.json() };
}
async function saveState(stub, state) {
  await stub.fetch("https://hunter/state", { method: "POST", body: JSON.stringify(state) });
}
function quotaHit(state, provider, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  state.quota[day] = state.quota[day] || { twelve: 0, finnhub: 0, kraken: 0, fixture: 0 };
  const caps = { twelve: QUOTA_CAPS.twelvePerDay, finnhub: QUOTA_CAPS.finnhubPerDay, kraken: QUOTA_CAPS.krakenPerDay };
  if (caps[provider] && state.quota[day][provider] >= caps[provider]) return true;
  state.quota[day][provider] = (state.quota[day][provider] || 0) + 1;
  return false;
}
export function providerFor(layer, symbol, env) {
  if (symbol === "BTC" || symbol === "ETH") return "kraken";
  if (layer === "candle") return env.TWELVE_DATA_API_KEY ? "twelve" : "fixture";
  if (symbol === "EUR/USD") return env.TWELVE_DATA_API_KEY ? "twelve" : "fixture";
  return env.FINNHUB_API_KEY ? "finnhub" : "fixture";
}
const CAPS = { twelve: QUOTA_CAPS.twelvePerDay, finnhub: QUOTA_CAPS.finnhubPerDay, kraken: QUOTA_CAPS.krakenPerDay };
async function reserveQuota(stub, state, provider, now) {
  // Reserve BEFORE any provider fetch, atomically in the DO, so concurrent
  // invocations cannot bypass the cap. Count stays consumed on provider
  // failure (provider may have counted it) — fail safe, $0.
  const day = new Date(now).toISOString().slice(0, 10);
  state.quota[day] = state.quota[day] || { twelve: 0, finnhub: 0, kraken: 0, fixture: 0 };
  if (!CAPS[provider]) { state.quota[day][provider] = (state.quota[day][provider]||0)+1; return { ok: true, count: state.quota[day][provider] }; }
  const r = await stub.fetch("https://hunter/quota-reserve", { method: "POST",
    body: JSON.stringify({ day, provider, cap: CAPS[provider], floor: state.quota[day][provider] || 0 }) });
  const j = await r.json();
  state.quota[day][provider] = j.count;
  return j;
}
export function layerForMinute(minute) { // cron */1; exactly one layer per invocation
  // 16-minute cycle: 7 quote minutes (one symbol each) + alert +
  // 7 candle minutes (one symbol each) + alert. Candle provider call is
  // gated in runLayer: skipped if genuine candles fetched <55 min ago,
  // so initial fixture->genuine fill completes in one cycle, then each
  // symbol refreshes about hourly. Layers never combined.
  const slot = minute % 16;
  if (slot === 7 || slot === 15) return "alert";
  if (slot >= 8) return "candle";
  return "quote";
}
export function symbolForMinute(minute) {
  const slot = minute % 16;
  if (slot === 7 || slot === 15) return null;
  return SYMBOLS[slot >= 8 ? slot - 8 : slot];
}
export function symbolForTick(tick) { return SYMBOLS[tick % SYMBOLS.length]; }

export async function runLayer(env, layer, symbol, fetchFn = fetch, now = Date.now()) {
  const { stub, state } = await loadState(env);
  const log = { layer, symbol: symbol || null, at: new Date(now).toISOString(), version: VERSION };
  if (!state.enabled) { log.skipped = "hunter shutdown flag on (9D-2 unaffected — separate system)"; console.log(JSON.stringify(log)); return log; }
  if (state.lock && now - state.lock < 90000) { log.skipped = "overlap lock"; console.log(JSON.stringify(log)); return log; }
  // Atomic DO lock: concurrent invocations cannot both proceed.
  const lockRes = await stub.fetch("https://hunter/lock-acquire", { method: "POST", body: JSON.stringify({ now, ttlMs: 90000 }) }).then(r=>r.json()).catch(()=>({ok:true,owner:null}));
  if (!lockRes.ok) { log.skipped = "overlap lock"; log.overlapBlocked = true; console.log(JSON.stringify(log)); return log; }
  log.lockOwner = !!lockRes.owner;
  state.lock = now;
  try {
    if (layer === "quote") {
      if (!marketOpen(symbol, new Date(now)) && symbol !== "BTC" && symbol !== "ETH") {
        log.skipped = "market closed";
      } else {
        const provider = providerFor("quote", symbol, env);
        const reserved = await reserveQuota(stub, state, provider, now);
        if (!reserved.ok) { log.skipped = "quota cap " + provider + " (reserved before fetch, provider not called)"; log.quotaCount = reserved.count; }
        else {
          const res = await providerQuote(env, symbol, fetchFn, now);
          state.quotes[symbol] = res.quote; log.provider = res.provider;
          log.live = res.quote.live; log.missingSecret = res.missingSecret || null;
          state.candleMeta = state.candleMeta || {};
          if (res.candles && !state.candleMeta[symbol]?.genuine) {
            state.candles[symbol] = res.candles.slice(-120);
            state.candleMeta[symbol] = { source: "fixture-test", provider: "fixture", genuine: false, fetchedAt: now, count: state.candles[symbol].length, lastCandleAt: state.candles[symbol].at(-1)?.t ?? null };
          }
          // Evaluate THIS symbol now, while its quote is fresh, using stored
          // candles. Alert layer later only sends stored Strong setups.
          const cm = (state.candleMeta || {})[symbol] || { source: "unknown", genuine: false };
          const setup = scoreSetup({ symbol, quote: res.quote, candles: state.candles[symbol] || [], now, candleSource: cm.source, candleGenuine: !!cm.genuine });
          log.candleSource = cm.source; log.candleGenuine = !!cm.genuine;
          state.setups = [...(state.setups || []).filter(x => x.symbol !== symbol), setup];
          log.evaluated = symbol; log.setupOk = setup.ok; log.strong = !!setup.strong;
          log.score = setup.score; log.quoteAgeAtEvalSec = setup.quoteAgeAtEvalSec;
          log.rejects = setup.rejects || [];
        }
      }
    } else if (layer === "candle") {
      state.candleMeta = state.candleMeta || {};
      let cm = state.candleMeta[symbol];
      const storedValid = validateCandles(state.candles[symbol] || []);
      if (cm?.genuine && !storedValid.genuine) { cm = { ...cm, genuine: false, invalidStored: true }; state.candleMeta[symbol] = cm; log.invalidStoredCandles = true; }
      if (!marketOpen(symbol, new Date(now)) && symbol !== "BTC" && symbol !== "ETH" && cm?.genuine) {
        log.skipped = "market closed, genuine candles retained";
      } else if (cm?.genuine && now - cm.fetchedAt < 55*60*1000 && cm.lastCandleAt <= now + 5*60*1000 && now - cm.lastCandleAt < 3*3600*1000) {
        log.skipped = "genuine candles fresh (<55m), provider call saved";
        log.candleSource = cm.source; log.candles = cm.count;
      } else {
        const provider = providerFor("candle", symbol, env);
        const reserved = await reserveQuota(stub, state, provider, now);
        if (!reserved.ok) { log.skipped = "quota cap " + provider + " (reserved before fetch, provider not called)"; log.quotaCount = reserved.count; }
        else { const res = await providerCandles(env, symbol, fetchFn, now);
          state.candles[symbol] = res.candles.slice(-120); log.provider = res.provider;
          log.candles = res.candles.length; log.missingSecret = res.missingSecret || null;
          state.candleMeta[symbol] = { source: res.source, provider: res.provider, genuine: !!res.genuine,
            rejected: res.rejected || 0, fetchedAt: now, count: state.candles[symbol].length,
            lastCandleAt: state.candles[symbol].at(-1)?.t ?? null };
          log.candleSource = res.source; log.candleGenuine = !!res.genuine; log.rejectedCandles = res.rejected || 0; }
      }
    } else if (layer === "alert") {
      // Alert decision only on setups stored at fresh-quote evaluation.
      // No provider fetch, no re-scoring stale stored quotes here.
      const setups = state.setups || [];
      log.stored = setups.length;
      log.expired = setups.filter(s => s.strong && now > s.expiresAt).length;
      log.strong = setups.filter(s => s.strong).map(s => s.symbol);
      for (const s of setups) {
        const d = alertDecision(s, state.alertLog, now);
        if (d.send && state.pushSub) {
          try {
            const status = await pushSend(env, state.pushSub, JSON.stringify({
              title: "RIXO Hunter TEST", body: "Strong setup. Open test page to verify. PROPOSAL — NOT AN ORDER." }), fetchFn);
            log.providerStatus = status; // accepted != delivered
            if (status === 404 || status === 410) { state.pushSub = null; log.pushSubscriptionRemoved = status; log.notPushed = "push subscription gone ("+status+"), removed; re-register on iPhone"; }
            else if (status >= 200 && status < 300) { state.alertLog.push({ key: d.key, at: now, providerStatus: status }); log.pushed = s.symbol; }
            else log.notPushed = "push provider rejected " + status + " (not marked sent, no dedupe entry)";
          } catch (e) { log.notPushed = "push failed safely: " + String(e && e.message || e); log.pushError = true; }
        } else if (s.strong) log.notPushed = d.reason || "no push subscription";
      }
    } else log.skipped = "unknown layer";
  } catch (e) {
    log.error = String(e && e.message || e);
    state.errors = [...(state.errors || []).slice(-19), { at: now, layer, error: log.error }];
  } finally {
    state.lock = null;
    if (lockRes?.owner) await stub.fetch("https://hunter/lock-release", { method: "POST", body: JSON.stringify({ owner: lockRes.owner }) }).catch(()=>{});
    state.layers[layer] = { at: now, symbol: symbol || null, skipped: log.skipped || null, error: log.error || null };
    await saveState(stub, state);
  }
  console.log(JSON.stringify(log));
  return log;
}

export class HunterState {
  constructor(state) { this.state = state; this.queue = Promise.resolve(); }
  enqueue(fn) { const run = () => fn(); this.queue = this.queue.then(run, run); return this.queue; }
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/vapid") {
      let v = await this.state.storage.get("vapid");
      if (!v) {
        const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
        const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
        const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
        v = { jwk, pub: b64u(raw) };
        await this.state.storage.put("vapid", v);
      }
      return Response.json(v);
    }
    if (u.pathname === "/admin-claim" && req.method === "POST") return this.enqueue(async () => {
      if (await this.state.storage.get("adminHash")) return Response.json({ error: "already claimed" }, { status: 409 });
      const token = b64u(crypto.getRandomValues(new Uint8Array(32)));
      await this.state.storage.put("adminHash", await sha256Hex(token));
      return Response.json({ token }); // returned once only; hash stored
    });
    if (u.pathname === "/admin-status") return Response.json({ claimed: !!(await this.state.storage.get("adminHash")) });
    if (u.pathname === "/admin-verify" && req.method === "POST") {
      const { token } = await req.json().catch(() => ({}));
      const hash = await this.state.storage.get("adminHash");
      if (!hash || !token) return Response.json({ ok: false });
      return Response.json({ ok: timingEq(await sha256Hex(String(token)), hash) });
    }
    if (u.pathname === "/rate" && req.method === "POST") return this.enqueue(async () => {
      const { key, limit, windowMs, now } = await req.json().catch(() => ({}));
      const k = "rate:" + String(key).slice(0, 120);
      let r = await this.state.storage.get(k);
      if (!r || now >= r.resetAt) r = { count: 0, resetAt: now + windowMs };
      r.count++;
      await this.state.storage.put(k, r);
      return Response.json({ ok: r.count <= limit, count: r.count, resetAt: r.resetAt });
    });
    if (u.pathname === "/quota-reserve" && req.method === "POST") return this.enqueue(async () => {
      const { day, provider, cap, floor } = await req.json().catch(() => ({}));
      const k = "quota:" + day + ":" + provider;
      let count = Math.max((await this.state.storage.get(k)) || 0, floor || 0);
      if (count >= cap) { await this.state.storage.put(k, count); return Response.json({ ok: false, count, cap }); }
      count++;
      await this.state.storage.put(k, count);
      return Response.json({ ok: true, count, cap });
    });
    if (u.pathname === "/lock-acquire" && req.method === "POST") return this.enqueue(async () => {
      const { now, ttlMs } = await req.json().catch(() => ({}));
      const cur = await this.state.storage.get("lock");
      if (cur && now < cur.until) return Response.json({ ok: false, until: cur.until });
      const owner = b64u(crypto.getRandomValues(new Uint8Array(12)));
      await this.state.storage.put("lock", { owner, until: now + ttlMs });
      return Response.json({ ok: true, owner });
    });
    if (u.pathname === "/lock-release" && req.method === "POST") return this.enqueue(async () => {
      const { owner } = await req.json().catch(() => ({}));
      const cur = await this.state.storage.get("lock");
      if (cur && cur.owner === owner) await this.state.storage.delete("lock");
      return Response.json({ ok: true });
    });
    if (req.method === "POST") {
      const s = await req.json().catch(() => null);
      if (!s) return Response.json({ error: "bad state" }, { status: 400 });
      await this.state.storage.put("state", s);
      return Response.json({ ok: true });
    }
    return Response.json(await this.state.storage.get("state") || blankState());
  }
}

// ---------- admin auth (test endpoints) ----------
// Token claimed once from the test page (stored hashed in DO, shown once,
// kept in page localStorage), or env secret HUNTER_ADMIN_TOKEN override /
// recovery if set in dashboard. No token in logs/responses after claim.
export async function sha256Hex(str) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(str));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
}
export function timingEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function stubOf(env) { return env.HUNTER_STATE.get(env.HUNTER_STATE.idFromName("hunter-test")); }
async function rateCheck(env, key, limit) {
  try {
    const r = await stubOf(env).fetch("https://hunter/rate", { method: "POST",
      body: JSON.stringify({ key, limit, windowMs: 3600e3, now: Date.now() }) });
    return (await r.json()).ok;
  } catch { return true; }
}
async function authorize(req, env) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  if (!(await rateCheck(env, "req:" + ip, 240))) return { ok: false, status: 429, error: "rate limited" };
  const token = req.headers.get("x-hunter-admin") || "";
  let ok = false;
  if (env.HUNTER_ADMIN_TOKEN) ok = timingEq(token, env.HUNTER_ADMIN_TOKEN);
  else if (token) {
    const r = await stubOf(env).fetch("https://hunter/admin-verify", { method: "POST", body: JSON.stringify({ token }) }).catch(() => null);
    ok = !!(r && (await r.json().catch(() => ({}))).ok);
  }
  if (!ok) {
    if (!(await rateCheck(env, "authfail:" + ip, 30))) return { ok: false, status: 429, error: "rate limited" };
    return { ok: false, status: 401, error: "unauthorized — claim/enter admin token on test page" };
  }
  return { ok: true };
}
async function readJson(req, maxBytes = 16384) {
  const text = await req.text();
  if (text.length > maxBytes) return { error: "body too large", status: 413 };
  if (!text) return { value: {} };
  try { return { value: JSON.parse(text) }; } catch { return { error: "invalid JSON", status: 400 }; }
}
export function validSubscription(sub) {
  if (!sub || typeof sub.endpoint !== "string" || sub.endpoint.length > 2048) return false;
  let u; try { u = new URL(sub.endpoint); } catch { return false; }
  if (u.protocol !== "https:") return false;
  const k = sub.keys || {};
  return typeof k.p256dh === "string" && k.p256dh.length >= 40 && k.p256dh.length <= 200 &&
    typeof k.auth === "string" && k.auth.length >= 10 && k.auth.length <= 100;
}

export default {
  async scheduled(event, env, ctx) {
    const d = new Date(event.scheduledTime);
    const layer = layerForMinute(d.getUTCMinutes());
    const symbol = symbolForMinute(d.getUTCMinutes());
    ctx.waitUntil(runLayer(env, layer, symbol));
  },
  async fetch(req, env) {
    const u = new URL(req.url), path = u.pathname;
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (path === "/health") {
      const v = await getVapid(env).catch(() => ({ pub: null }));
      const claimed = env.HUNTER_ADMIN_TOKEN ? true :
        await stubOf(env).fetch("https://hunter/admin-status").then(r=>r.json()).then(j=>!!j.claimed).catch(()=>null);
      return J({ ok: true, worker: "rixo-hunter-test", version: VERSION, test: true,
        vapidPublicKey: v.pub, universe: SYMBOLS, weights: WEIGHTS, adminClaimed: claimed,
        secretsPresent: { finnhub: !!env.FINNHUB_API_KEY, twelve: !!env.TWELVE_DATA_API_KEY },
        note: "isolated TEST, proposals only, no order path, production untouched; sensitive endpoints require admin token" });
    }
    if (path === "/admin/claim" && req.method === "POST") {
      const ip = req.headers.get("cf-connecting-ip") || "unknown";
      if (!(await rateCheck(env, "claim:" + ip, 5))) return J({ error: "rate limited" }, 429);
      if (env.HUNTER_ADMIN_TOKEN) return J({ error: "admin token set via dashboard secret; claim disabled" }, 409);
      const r = await stubOf(env).fetch("https://hunter/admin-claim", { method: "POST" });
      const j = await r.json();
      if (!r.ok) return J({ error: "already claimed — enter existing token, or set HUNTER_ADMIN_TOKEN secret in dashboard to recover" }, 409);
      return J({ ok: true, token: j.token, note: "shown once; page stores it locally" });
    }
    const sensitive = ["/state", "/run", "/push/register", "/push/test", "/shutdown"];
    if (sensitive.includes(path)) {
      const auth = await authorize(req, env);
      if (!auth.ok) return J({ error: auth.error }, auth.status);
    }
    if (path === "/state") {
      const { state } = await loadState(env);
      const { pushSub, candles, ...safe } = state; // raw candles + subscription never returned
      return J({ ok: true, test: true, ...safe, pushRegistered: !!pushSub,
        quiet: quietNow(), secretsPresent: { finnhub: !!env.FINNHUB_API_KEY, twelve: !!env.TWELVE_DATA_API_KEY } });
    }
    if (path === "/run" && req.method === "POST") {
      const { value, error, status } = await readJson(req);
      if (error) return J({ error }, status);
      const { layer, symbol } = value;
      if (!["quote", "candle", "alert"].includes(layer)) return J({ error: "layer quote|candle|alert" }, 400);
      if (layer !== "alert" && !SYMBOLS.includes(symbol)) return J({ error: "bad symbol" }, 400);
      return J(await runLayer(env, layer, symbol || null));
    }
    if (path === "/push/register" && req.method === "POST") {
      const { value: sub, error, status } = await readJson(req);
      if (error) return J({ error }, status);
      if (!validSubscription(sub)) return J({ error: "bad subscription" }, 400);
      const { stub, state } = await loadState(env);
      state.pushSub = { endpoint: sub.endpoint, keys: sub.keys, expirationTime: sub.expirationTime ?? null };
      await saveState(stub, state);
      return J({ ok: true, test: true });
    }
    if (path === "/push/test" && req.method === "POST") {
      const { state } = await loadState(env);
      if (!state.pushSub) return J({ error: "no subscription" }, 400);
      try {
        const status = await pushSend(env, state.pushSub, JSON.stringify({
          title: "RIXO Hunter TEST", body: "Test alert. Open test page to verify. PROPOSAL — NOT AN ORDER." }));
        return J({ ok: true, providerStatus: status, note: "accepted != delivered" });
      } catch (e) { return J({ error: "push failed safely: " + String(e && e.message || e) }, 502); }
    }
    if (path === "/shutdown" && req.method === "POST") {
      const { value, error, status } = await readJson(req);
      if (error) return J({ error }, status);
      if (typeof value.enabled !== "boolean") return J({ error: "enabled boolean required" }, 400);
      const { stub, state } = await loadState(env);
      state.enabled = value.enabled; await saveState(stub, state);
      return J({ ok: true, enabled: state.enabled, note: "Hunter test only; 9D-2 separate and unaffected" });
    }
    return J({ error: "not found" }, 404);
  }
};
