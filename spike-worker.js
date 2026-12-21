// rixo-cpu-spike — THROWAWAY Cloudflare CPU test. Delete after the 24h test.
// NO account data (all fixtures are fake), NO real token, NO connection to
// Worker 9C-1 / rixo-market-api, NO production credentials, NO trading,
// NO real push sent (crypto is exercised locally, nothing is delivered).
// The keys below are throwaway test keys generated for this spike only.
//
// AUTHORITATIVE CPU = Cloudflare Workers Logs (cpuTime) / dashboard metrics.
// In-code performance.now() on Workers is coarsened and typically only
// advances around I/O (Spectre mitigation), so section timings may read 0
// and are WALL-ish, not CPU. They are logged for shape only — never use them
// as the gate. Waiting on fetch/D1 does not count as CPU; parsing does.
//
// Modes (cron rotates them; /run?mode=... runs one on demand):
//   base    8 parallel public quote fetches + snapshot parse + rules (11 symbols)
//   alert   base + VAPID ES256 sign + 1 RFC 8291 push encryption
//   scanner base + parse 6x200 synthetic candles + EMA/RSI/ATR
//   worst   scanner + VAPID + 2 push encryptions
// Fetch stand-in: Kraken PUBLIC ticker (no key), 8 parallel subrequests to
// approximate 8 quote subrequests in the real design. Kraken may rate-limit
// shared Cloudflare IPs (small error bodies = less parse CPU), so statuses
// are logged every run; runs with many non-200s UNDERSTATE fetch handling.
// D1: optional. If a DB binding exists, one read + one write per run;
// otherwise skipped and logged as d1:"not-bound" (D1 overhead EXCLUDED).

const SYMBOLS = ["AAPL","NVDA","TSLA","SPY","QQQ","DIA","IWM","GLD","BTC","ETH","EURUSD"];
const KRAKEN_PAIRS = ["XBTUSD","ETHUSD","SOLUSD","ADAUSD","DOTUSD","LINKUSD","LTCUSD","XRPUSD"];

// Fake snapshot, shape/size like the approved minimal snapshot. Not real.
const SNAPSHOT_JSON = JSON.stringify({
  snapshotAt: 0, appVersion: "spike", timezone: "America/New_York", cash: 111.11,
  positions: [
    { kind:"stock", symbol:"AAPL", qty:0.5, entry:200, cost:100, entryFee:0.5 },
    { kind:"option", symbol:"AAPL", contracts:1, entry:25, cost:25, entryFee:0,
      optionType:"call", strike:250, expiryAt:null, expiryDays:null, premiumEntry:25 },
    { kind:"crypto", symbol:"BTC", qty:0.001, entry:50000, cost:50, entryFee:0.25 }],
  openOrders: [
    { id:"fake1", type:"limit-buy", symbol:"TSLA", trigger:100, amount:50, expiresAt:null },
    { id:"fake2", type:"limit-buy", symbol:"AAPL", trigger:100, amount:50, expiresAt:null },
    { id:"fake3", type:"limit-buy", symbol:"NVDA", trigger:90, amount:50, expiresAt:null }],
  watchlist: SYMBOLS, maxExposurePct: 50, equityPeak: 700,
  baseline: { date:"2026-01-01", equity:650,
    prices:Object.fromEntries(SYMBOLS.map((s,i)=>[s,100+i*37])) },
  watchtower: { enabled:true, symbols:SYMBOLS, maxPrice:1000, sensitivity:"normal",
    cooldownMinutes:60, quietHours:{ start:"22:00", end:"08:00", bypass:false },
    thresholds:{ equityDropUsd:25, equityDropPct:5, drawdownPct:10, positionLossPct:8,
      concentrationPct:80, movePct:4, nearOrderPct:2 } }
});

// Throwaway TEST keys only — never reuse anywhere.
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

let keyCache = null, candleJson = null, lastHttpRun = 0;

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

// RFC 8291 aes128gcm encryption, exercised locally. Nothing is sent.
async function pushEncrypt(payload) {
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

function syntheticQuotes() { // fake prices for all 11 symbols
  const q = {}; SYMBOLS.forEach((s,i)=> q[s] = { price: 95 + i*41 + (Date.now()/60000 % 7),
    at: Date.now(), provider:"spike" }); return q;
}

async function fetchQuotes(nofetch) {
  if (nofetch) return { quotes: syntheticQuotes(), statuses: ["nofetch"], bytes: 0 };
  let bytes = 0;
  const res = await Promise.all(KRAKEN_PAIRS.map(async p => {
    try {
      const r = await fetch("https://api.kraken.com/0/public/Ticker?pair=" + p,
        { headers: { accept: "application/json" } });
      const t = await r.text(); bytes += t.length;
      try { JSON.parse(t); } catch (e) { /* parse cost still paid */ }
      return r.status;
    } catch (e) { return "err"; }
  }));
  return { quotes: syntheticQuotes(), statuses: res, bytes };
}

// Alert-rule evaluation, same shape as v22 thresholds. Fake data in, count out.
function evaluate(snap, quotes) {
  const th = snap.watchtower.thresholds, alerts = [];
  let invested = 0; const bySymbol = {};
  for (const p of snap.positions) {
    const price = quotes[p.symbol]?.price; if (!price) continue;
    // Option: simple labelled model value, null expiry => never expiry alerts.
    const value = p.kind === "option"
      ? Math.max(0, (price - p.strike)) * 0.5 + p.premiumEntry * 0.4
      : p.qty * price;
    invested += value; bySymbol[p.symbol] = (bySymbol[p.symbol]||0) + value;
    if (p.cost && (value - p.cost) / p.cost * 100 <= -th.positionLossPct)
      alerts.push("position-loss:" + p.symbol);
  }
  const equity = snap.cash + invested;
  if (snap.baseline.equity - equity >= th.equityDropUsd) alerts.push("equity-drop-usd");
  if ((snap.baseline.equity - equity) / snap.baseline.equity * 100 >= th.equityDropPct)
    alerts.push("equity-drop-pct");
  if ((snap.equityPeak - equity) / snap.equityPeak * 100 >= th.drawdownPct)
    alerts.push("drawdown");
  for (const [s,v] of Object.entries(bySymbol))
    if (equity && v / equity * 100 >= th.concentrationPct) alerts.push("concentration:" + s);
  for (const s of snap.watchtower.symbols) {
    const q = quotes[s], b = snap.baseline.prices[s]; if (!q || !b) continue;
    if (Date.now() - q.at > (s === "EURUSD" ? 120000 : 60000)) continue; // stale never alerts
    if (Math.abs((q.price - b) / b * 100) >= th.movePct) alerts.push("move:" + s);
  }
  for (const o of snap.openOrders) {
    const q = quotes[o.symbol]; if (!q) continue;
    const d = Math.abs((q.price - o.trigger) / o.trigger * 100);
    if (q.price <= o.trigger) alerts.push("trigger-reached:" + o.symbol); // never "filled"
    else if (d <= th.nearOrderPct) alerts.push("near-order:" + o.symbol);
  }
  // Quiet hours 22:00-08:00 local, no bypass (Intl cost is part of the test).
  const hour = Number(new Intl.DateTimeFormat("en-US",
    { timeZone: snap.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date()));
  return { equity: Math.round(equity*100)/100, alerts,
    quiet: hour >= 22 || hour < 8 };
}

function candlesPayload() { // built once per isolate; parse cost paid per run
  if (!candleJson) {
    const all = {};
    for (const s of SYMBOLS.slice(0,6)) {
      let p = 100 + s.length * 30; const rows = [];
      for (let i=0;i<200;i++){ p *= 1 + Math.sin(i/7 + s.length) * 0.004;
        rows.push({ t: 1766000000 + i*3600, o:+p.toFixed(4), h:+(p*1.003).toFixed(4),
          l:+(p*0.997).toFixed(4), c:+(p*1.001).toFixed(4), v: 100000 + i*913 }); }
      all[s] = rows;
    }
    candleJson = JSON.stringify(all);
  }
  return candleJson;
}

function scannerMath() {
  const all = JSON.parse(candlesPayload()); const out = {};
  for (const [s, rows] of Object.entries(all)) {
    const c = rows.map(r=>r.c);
    const ema = (n) => { const k=2/(n+1); let e=c[0];
      for (const x of c) e = x*k + e*(1-k); return e; };
    let gains=0, losses=0;
    for (let i=c.length-14;i<c.length;i++){ const d=c[i]-c[i-1];
      if (d>0) gains+=d; else losses-=d; }
    const rsi = losses ? 100 - 100/(1 + gains/losses) : 100;
    let atr=0;
    for (let i=rows.length-14;i<rows.length;i++)
      atr += Math.max(rows[i].h-rows[i].l, Math.abs(rows[i].h-rows[i-1].c),
        Math.abs(rows[i].l-rows[i-1].c));
    out[s] = { ema20:+ema(20).toFixed(2), ema50:+ema(50).toFixed(2),
      rsi:+rsi.toFixed(1), atr:+(atr/14).toFixed(4) };
  }
  return out;
}

async function run(mode, env, opts = {}) {
  const t = {}; const t0 = performance.now(); let mark = t0;
  const lap = n => { const n2 = performance.now(); t[n] = +(n2-mark).toFixed(3); mark = n2; };
  const cold = !keyCache;
  const snap = JSON.parse(SNAPSHOT_JSON); lap("snapshotParse");
  const f = await fetchQuotes(opts.nofetch); lap("fetchWall"); // wall, not CPU
  const ev = evaluate(snap, f.quotes); lap("rules");
  let d1 = "not-bound";
  if (env && env.DB) {
    await env.DB.prepare("SELECT v FROM spike_state WHERE k='dedupe'").first();
    await env.DB.prepare(
      "INSERT INTO spike_state(k,v) VALUES('dedupe',?) " +
      "ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .bind(JSON.stringify({ at: Date.now(), alerts: ev.alerts })).run();
    d1 = "read+write";
  }
  lap("d1Wall");
  let scan = null;
  if (mode === "scanner" || mode === "worst") { scan = scannerMath(); lap("scanner"); }
  let pushBytes = 0;
  if (mode === "alert" || mode === "worst") {
    await vapidSign();
    const n = mode === "worst" ? 2 : 1;
    for (let i=0;i<n;i++)
      pushBytes += (await pushEncrypt(JSON.stringify({
        title:"RIXO spike", body:"Critical: equity threshold reached. Open RIXO for details."
      }))).length;
    lap("pushCrypto");
  }
  const result = { spike:"rixo-cpu-spike", mode, coldIsolate: cold, at: new Date().toISOString(),
    fetchStatuses: f.statuses, fetchBytes: f.bytes, d1,
    alerts: ev.alerts.length, quiet: ev.quiet,
    scanned: scan ? Object.keys(scan).length : 0, pushBytes,
    sectionsMs: t, totalWallMs: +(performance.now()-t0).toFixed(3),
    note:"CPU is in Cloudflare Logs cpuTime, not these timings" };
  console.log(JSON.stringify(result));
  return result;
}

export default {
  async scheduled(event, env, ctx) {
    const m = new Date(event.scheduledTime).getUTCMinutes();
    const mode = m % 30 === 0 ? "worst" : m % 15 === 0 ? "scanner"
      : m % 10 === 0 ? "alert" : "base";
    ctx.waitUntil(run(mode, env));
  },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname !== "/run")
      return Response.json({ spike:"rixo-cpu-spike", use:"/run?mode=base|alert|scanner|worst" });
    if (Date.now() - lastHttpRun < 5000)
      return Response.json({ error:"spike rate guard, wait 5s" }, { status:429 });
    lastHttpRun = Date.now();
    const mode = ["base","alert","scanner","worst"].includes(u.searchParams.get("mode"))
      ? u.searchParams.get("mode") : "base";
    return Response.json(await run(mode, env, { nofetch: u.searchParams.get("nofetch") === "1" }));
  }
};
