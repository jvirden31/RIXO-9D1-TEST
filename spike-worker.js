// rixo-cpu-spike spike-4-phase10 — THROWAWAY isolated CPU test, Gate 1.
// Fake data only. NO account data, NO production connection (not the
// market Worker, not the watchtower Worker, not v23), NO provider calls, NO
// push sent (crypto exercised locally), NO trading. Test keys below are
// the same documented throwaway spike keys; never reuse anywhere real.
//
// Tests the proposed $0 Phase 10 incremental architecture (report §5.3/§6A):
//   quote   parse 11 fake quote payloads (8 stock + BTC/ETH + EURUSD),
//           O(1) incremental EMA/RSI/ATR update per symbol, rank, dedupe,
//           Durable Object SQLite state read + write (small JSON)
//   candle1 1 symbol, parse 200 fake 1h candles, single-pass
//           EMA20/50 + Wilder RSI + Wilder ATR + volume avg, DO read+write
//   alert   VAPID ES256 sign + 1 RFC 8291 push encryption, nothing sent
//   worst   quote + candle1 + alert in one invocation
// Cron */5 rotates modes equally (72 runs/mode/day).
//
// AUTHORITATIVE CPU = Cloudflare Workers Logs cpuTimeMs per invocation,
// split by the "mode" field in each run's JSON log line. In-code timings
// are coarsened wall time, never the gate. Pass bar (predefined):
// p99 comfortably under 10 ms every mode, zero CPU terminations, >=24h
// including a market session. Fail = stop background Hunter, app-open-only
// $0 alternative; no paid fallback without Hbk changing his budget.

const VERSION = "spike-4-phase10";
const STOCKS = ["AAPL","NVDA","TSLA","SPY","QQQ","DIA","IWM","GLD"];
const SYMBOLS = [...STOCKS, "BTC", "ETH", "EURUSD"];
const MODES = ["quote", "candle1", "alert", "worst"];

// Throwaway TEST keys only — never reuse anywhere real.
const TEST_VAPID_JWK = { kty:"EC", crv:"P-256",
  x:"Z6Suk8Mqh5lCrjiRGi_zSvILm_KuCsEu15tQZ81LM6Q",
  y:"K9glkQ8Sd311qxKSjpkHZva8oEYJ8IPVnZtmvB5-OrU",
  d:"0zY9gQwy1TsNwXrx4kwJfg3zLoc-dx6Hk5WfoeeNJWk" };
const TEST_SUB_PUB = "BHVufo_Hyj9bFcxiWcDjxUK1OouVTEvG6B2T40nQ9ceQAybr2VL-AbxpRmGGCiR9AkgeCO1j_sRv9loaGiYMVdQ";
const TEST_AUTH = "UcbP3XGo1v1bbYviCop_3g";

const enc = new TextEncoder();
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b)))
  .replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const ub64 = s => Uint8Array.from(
  atob(s.replace(/-/g,"+").replace(/_/g,"/") + "=".repeat((4 - s.length % 4) % 4)),
  c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n,x)=>n+x.length,0));
  let i=0; for (const x of a){ o.set(x,i); i+=x.length; } return o; };

let keyCache = null, lastHttpRun = 0;
async function keys() {
  if (!keyCache) keyCache = {
    vapid: await crypto.subtle.importKey("jwk", TEST_VAPID_JWK,
      { name:"ECDSA", namedCurve:"P-256" }, false, ["sign"]),
    subPubBytes: ub64(TEST_SUB_PUB),
    subPub: await crypto.subtle.importKey("raw", ub64(TEST_SUB_PUB),
      { name:"ECDH", namedCurve:"P-256" }, false, []),
    auth: ub64(TEST_AUTH) };
  return keyCache;
}
async function vapidSign() {
  const { vapid } = await keys();
  const head = b64u(enc.encode(JSON.stringify({ typ:"JWT", alg:"ES256" })));
  const body = b64u(enc.encode(JSON.stringify({
    aud:"https://web.push.apple.com", exp: Math.floor(Date.now()/1000) + 3600,
    sub:"mailto:spike@example.invalid" })));
  const sig = await crypto.subtle.sign({ name:"ECDSA", hash:"SHA-256" },
    vapid, enc.encode(head + "." + body));
  return head + "." + body + "." + b64u(sig);
}
async function hkdf(ikm, salt, info, bytes) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name:"HKDF", hash:"SHA-256", salt, info }, k, bytes * 8));
}
async function pushEncrypt(payload) { // RFC 8291 aes128gcm; nothing sent
  const { subPub, subPubBytes, auth } = await keys();
  const eph = await crypto.subtle.generateKey(
    { name:"ECDH", namedCurve:"P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const secret = new Uint8Array(await crypto.subtle.deriveBits(
    { name:"ECDH", public: subPub }, eph.privateKey, 256));
  const ikm = await hkdf(secret, auth,
    cat(enc.encode("WebPush: info\0"), subPubBytes, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name:"AES-GCM", iv:nonce },
    aes, cat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array(4); new DataView(rs.buffer).setUint32(0, 4096);
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

// ---- Incremental indicator state (the $0 design under test) ----
// Per symbol small JSON: {p:prevClose, e20, e50, ag:avgGain, al:avgLoss,
// atr, n:samples, lastAlertAt, lastScore}
function seedState(price) {
  return { p: price, e20: price, e50: price, ag: 0, al: 0,
           atr: price * 0.004, n: 1, lastAlertAt: 0, lastScore: 0 };
}
// O(1) Wilder-style update from one new price (+ fake high/low range).
function incrementalUpdate(s, price, hi, lo) {
  const d = price - s.p;
  const gain = d > 0 ? d : 0, loss = d < 0 ? -d : 0;
  const tr = Math.max(hi - lo, Math.abs(hi - s.p), Math.abs(lo - s.p));
  if (s.n < 14) { // seeding phase: simple averages, same as batch seed
    s.ag = (s.ag * s.n + gain) / (s.n + 1);
    s.al = (s.al * s.n + loss) / (s.n + 1);
    s.atr = (s.atr * s.n + tr) / (s.n + 1);
  } else { // Wilder smoothing
    s.ag = (s.ag * 13 + gain) / 14;
    s.al = (s.al * 13 + loss) / 14;
    s.atr = (s.atr * 13 + tr) / 14;
  }
  s.e20 = price * (2/21) + s.e20 * (1 - 2/21);
  s.e50 = price * (2/51) + s.e50 * (1 - 2/51);
  s.p = price; s.n += 1;
  return s;
}
const rsiOf = s => s.al === 0 ? (s.ag === 0 ? 50 : 100)
  : 100 - 100 / (1 + s.ag / s.al);
function scoreOf(s) { // transparent rule count, not AI/probability
  let score = 0; const rsi = rsiOf(s);
  if (s.p > s.e20) score += 20;
  if (s.e20 > s.e50) score += 20;
  if (rsi >= 50 && rsi <= 70) score += 20;
  if (rsi > 70) score -= 10; // overbought = reversal risk, not bullish
  if (s.atr > 0 && Math.abs(s.p - s.e20) < 1.5 * s.atr) score += 10;
  return score;
}
// Batch reference (single pass over candles) — candle1 mode + test oracle.
function batchIndicators(rows) {
  let s = seedState(rows[0].c);
  let vol = 0;
  for (let i = 1; i < rows.length; i++) {
    incrementalUpdate(s, rows[i].c, rows[i].h, rows[i].l);
    vol += rows[i].v;
  }
  return { e20: s.e20, e50: s.e50, rsi: rsiOf(s), atr: s.atr,
           volAvg: vol / Math.max(1, rows.length - 1), state: s };
}

// ---- Fake provider payloads (parse cost is real, data is not) ----
function fakeQuotePayloads(tick) {
  const out = [];
  STOCKS.forEach((s, i) => { // Finnhub-shaped
    const p = 95 + i * 41 + Math.sin(tick / 3 + i) * 2;
    out.push({ symbol: s, json: JSON.stringify({ c: +p.toFixed(2),
      h: +(p * 1.004).toFixed(2), l: +(p * 0.996).toFixed(2),
      o: +(p * 0.999).toFixed(2), pc: +(p * 0.998).toFixed(2),
      t: Math.floor(Date.now() / 1000) }) });
  });
  ["BTC", "ETH"].forEach((s, i) => { // Kraken-shaped
    const p = (i ? 3200 : 97000) + Math.sin(tick / 4 + i) * (i ? 40 : 900);
    out.push({ symbol: s, json: JSON.stringify({ error: [], result: {
      [s === "BTC" ? "XXBTZUSD" : "XETHZUSD"]: {
        a: [String(p + 1), "1", "1.000"], b: [String(p - 1), "1", "1.000"],
        c: [String(p.toFixed(1)), "0.001"],
        h: [String((p * 1.01).toFixed(1)), String((p * 1.012).toFixed(1))],
        l: [String((p * 0.99).toFixed(1)), String((p * 0.988).toFixed(1))],
        o: String((p * 0.999).toFixed(1)) } } }) });
  });
  const eur = 1.085 + Math.sin(tick / 5) * 0.002; // Twelve-Data-shaped
  out.push({ symbol: "EURUSD", json: JSON.stringify({ symbol: "EUR/USD",
    price: eur.toFixed(5), timestamp: Math.floor(Date.now() / 1000) }) });
  return out;
}
function parseQuote(symbol, json) {
  const j = JSON.parse(json);
  if (STOCKS.includes(symbol)) return { price: j.c, hi: j.h, lo: j.l };
  if (symbol === "EURUSD") { const p = Number(j.price);
    return { price: p, hi: p * 1.0006, lo: p * 0.9994 }; }
  const r = Object.values(j.result)[0];
  return { price: Number(r.c[0]), hi: Number(r.h[1]), lo: Number(r.l[1]) };
}
function fakeCandleJson(symbol, tick) { // Twelve-Data-shaped, 200 x 1h
  const base = 90 + SYMBOLS.indexOf(symbol) * 37;
  const values = [];
  for (let i = 0; i < 200; i++) {
    const p = base * (1 + Math.sin((i + tick) / 9) * 0.03 + i * 0.0002);
    values.push({ datetime: "2026-12-28 00:00:00",
      open: p.toFixed(4), high: (p * 1.003).toFixed(4),
      low: (p * 0.997).toFixed(4), close: (p * 1.001).toFixed(4),
      volume: String(100000 + i * 913) });
  }
  return JSON.stringify({ meta: { symbol, interval: "1h" },
    values, status: "ok" });
}
function parseCandles(json) {
  const j = JSON.parse(json);
  return j.values.map(v => ({ o: +v.open, h: +v.high, l: +v.low,
    c: +v.close, v: +v.volume })).reverse();
}

// ---- Durable Object SQLite state (storage bound in quote/candle modes) ----
export class SpikeState {
  constructor(state) { this.state = state; }
  async fetch(request) {
    const u = new URL(request.url);
    if (u.pathname === "/state" && request.method === "GET") {
      const v = await this.state.storage.get("state");
      return Response.json(v || {});
    }
    if (u.pathname === "/state" && request.method === "PUT") {
      const v = await request.json();
      await this.state.storage.put("state", v);
      return Response.json({ ok: true, bytes: JSON.stringify(v).length });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }
}
async function doStub(env) {
  if (!env || !env.SPIKE_STATE) return null;
  return env.SPIKE_STATE.get(env.SPIKE_STATE.idFromName("spike4"));
}
async function readState(env) {
  const stub = await doStub(env);
  if (!stub) return { state: {}, storage: "not-bound" };
  const r = await stub.fetch("https://spike/state");
  return { state: await r.json(), storage: "do-sqlite" };
}
async function writeState(env, state) {
  const stub = await doStub(env);
  if (!stub) return "not-bound";
  await stub.fetch("https://spike/state", { method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(state) });
  return "do-sqlite";
}

// ---- Modes ----
async function quoteLayer(env, tick) {
  const { state, storage } = await readState(env);
  let bytes = 0; const ranked = [];
  for (const { symbol, json } of fakeQuotePayloads(tick)) {
    bytes += json.length;
    const q = parseQuote(symbol, json);
    const s = state[symbol] ? incrementalUpdate(state[symbol], q.price, q.hi, q.lo)
                            : seedState(q.price);
    state[symbol] = s;
    ranked.push({ symbol, score: scoreOf(s), rsi: +rsiOf(s).toFixed(1) });
  }
  ranked.sort((a, b) => b.score - a.score);
  // High-quality-only + dedupe/cooldown shape (fake, counts only).
  let alerts = 0; const now = Date.now();
  for (const r of ranked) {
    const s = state[r.symbol];
    if (r.score >= 60 && now - s.lastAlertAt > 3600000) {
      alerts++; s.lastAlertAt = now; s.lastScore = r.score;
    }
  }
  const wrote = await writeState(env, state);
  return { symbols: ranked.length, top: ranked[0], alerts,
           payloadBytes: bytes, storage: wrote === storage ? storage : wrote,
           stateBytes: JSON.stringify(state).length };
}
async function candleLayer(env, tick) {
  const symbol = SYMBOLS[tick % SYMBOLS.length]; // rotate 1 symbol/run
  const { state, storage } = await readState(env);
  const json = fakeCandleJson(symbol, tick);
  const rows = parseCandles(json);
  const ind = batchIndicators(rows);
  const prev = state[symbol] || {};
  state[symbol] = { ...ind.state,
    lastAlertAt: prev.lastAlertAt || 0, lastScore: scoreOf(ind.state) };
  const wrote = await writeState(env, state);
  return { symbol, candles: rows.length, payloadBytes: json.length,
    e20: +ind.e20.toFixed(2), e50: +ind.e50.toFixed(2),
    rsi: +ind.rsi.toFixed(1), atr: +ind.atr.toFixed(4),
    score: scoreOf(ind.state),
    storage: wrote === storage ? storage : wrote,
    stateBytes: JSON.stringify(state).length };
}
async function alertLayer() {
  await vapidSign();
  const body = await pushEncrypt(JSON.stringify({
    title: "RIXO spike", body: "High-quality setup. Open RIXO to verify." }));
  return { pushBytes: body.length, sent: false };
}

async function run(mode, env) {
  const t0 = performance.now(); const tick = Math.floor(Date.now() / 300000);
  const out = { spike: "rixo-cpu-spike", version: VERSION, mode,
    at: new Date().toISOString(), fakeData: true };
  if (mode === "quote" || mode === "worst") out.quote = await quoteLayer(env, tick);
  if (mode === "candle1" || mode === "worst") out.candle = await candleLayer(env, tick);
  if (mode === "alert" || mode === "worst") out.alert = await alertLayer();
  out.wallMs = +(performance.now() - t0).toFixed(3);
  out.note = "CPU is Cloudflare Logs cpuTimeMs, not wallMs";
  console.log(JSON.stringify(out));
  return out;
}

export default {
  async scheduled(event, env, ctx) {
    const slot = Math.floor(new Date(event.scheduledTime).getUTCMinutes() / 5) % 4;
    ctx.waitUntil(run(MODES[slot], env));
  },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (["/", "/health", "/status"].includes(u.pathname)) {
      if (request.method !== "GET")
        return Response.json({ error: "GET only" }, { status: 405 });
      return Response.json({ ok: true, spike: "rixo-cpu-spike",
        version: VERSION, at: new Date().toISOString(),
        purpose: "Gate 1 isolated Phase 10 CPU spike, fake data only",
        cron: "*/5 * * * * rotating quote|candle1|alert|worst",
        modes: MODES,
        storage: env && env.SPIKE_STATE ? "do-sqlite bound" : "NOT BOUND",
        data: "fake fixtures only; no account, no production connection, " +
              "no provider calls, no push sent, no trading",
        passBar: "p99 comfortably <10ms every mode, zero terminations, " +
                 "real Workers Logs cpuTimeMs, >=24h incl market session" });
    }
    if (u.pathname === "/run") {
      if (request.method !== "GET")
        return Response.json({ error: "GET only" }, { status: 405 });
      if (Date.now() - lastHttpRun < 5000)
        return Response.json({ error: "spike rate guard, wait 5s" }, { status: 429 });
      lastHttpRun = Date.now();
      const mode = MODES.includes(u.searchParams.get("mode"))
        ? u.searchParams.get("mode") : "quote";
      return Response.json(await run(mode, env));
    }
    return Response.json({ error: "not found", use: "GET /health" }, { status: 404 });
  }
};
