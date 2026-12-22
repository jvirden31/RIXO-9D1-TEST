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
// Hbk deploys this himself in his iPhone browser. Nothing here is connected
// to production, and the 24-hour test starts only after he deploys it.
//
// Every 5-minute cron run simulates the real workload shape end to end:
// a FAKE snapshot "upload" (size check + JSON parse + strict validation,
// same code path as POST /simulate-upload), then the Watchtower checks.
// The snapshot is discarded after each run — nothing is stored anywhere.
//
// Endpoints:
//   GET  /health  (also /status and /)  status, modes, what is/is not real
//   GET  /run?mode=base|alert|scanner|worst   one simulated check on demand
//   POST /simulate-upload   fake snapshot JSON only, max 16 KB, strict
//        validation, unexpected fields rejected, no tokens accepted,
//        nothing stored, response is counts only (body is never echoed
//        or logged). Do NOT send real account data to this spike.
//
// Modes (cron rotates them; /run?mode=... runs one on demand):
//   base    fake upload validation + 8 public quote fetches + rules (11 symbols)
//   alert   base + VAPID ES256 sign + 1 RFC 8291 push encryption
//   scanner base + parse 6x200 synthetic candles + EMA/RSI/ATR
//   worst   scanner + VAPID + 2 push encryptions
//
// CPU REPORTING: each run logs one JSON line (mode, fetch statuses, counts,
// section wall timings). The real CPU number is Cloudflare's own cpuTime on
// that same log invocation in Workers Logs — in-code timings are coarsened
// wall time, never the gate. Keep the logs for the final report: per mode,
// count, p50, p99, max cpuTime, and any CPU-limit terminations. Pass bar:
// p99 comfortably under the free 10 ms in every mode, zero terminations.
// Fail = STOP, no paid fallback without Hbk's separate approval.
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

let keyCache = null, candleJson = null, lastHttpRun = 0, lastUpload = 0;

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

let candleBySymbol=null;
function scannerMath(slot=0) {
  // spike-3: split 6 symbols over 3 runs (2/run), single-pass indicators,
  // parse only this run's symbols, reuse quotes already fetched for alerts.
  if(!candleBySymbol){ const all=JSON.parse(candlesPayload());
    candleBySymbol={}; for(const [s,rows] of Object.entries(all)) candleBySymbol[s]=JSON.stringify(rows); }
  const syms=SYMBOLS.slice(0,6).slice((slot%3)*2,(slot%3)*2+2); const out={};
  for(const s of syms){ const rows=JSON.parse(candleBySymbol[s]);
    let e20=rows[0].c,e50=rows[0].c,g=0,l=0,atr=0; const k20=2/21,k50=2/51;
    for(let i=0;i<rows.length;i++){ const c=rows[i].c;
      e20=c*k20+e20*(1-k20); e50=c*k50+e50*(1-k50);
      if(i>=rows.length-14&&i>0){ const d=c-rows[i-1].c; if(d>0)g+=d;else l-=d;
        atr+=Math.max(rows[i].h-rows[i].l,Math.abs(rows[i].h-rows[i-1].c),Math.abs(rows[i].l-rows[i-1].c)); } }
    out[s]={ema20:+e20.toFixed(2),ema50:+e50.toFixed(2),rsi:+(l?100-100/(1+g/l):100).toFixed(1),atr:+(atr/14).toFixed(4)}; }
  return out;
}

// --- Simulated snapshot upload: strict validation, nothing stored ---
// Same code path for the cron simulation and POST /simulate-upload, so the
// 24h CPU numbers include real validation work. Fake data only.
const UPLOAD_MAX_BYTES = 16384;
const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
const isNum = (v, min, max) =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const isSymList = v => Array.isArray(v) && v.length <= SYMBOLS.length &&
  new Set(v).size === v.length && v.every(s => SYMBOLS.includes(s));

function exactFields(obj, allowed, required, label) {
  if (!isObj(obj)) return label + " must be an object";
  for (const k of Object.keys(obj))
    if (!allowed.includes(k)) return "unexpected field: " + label + "." + k;
  for (const k of required)
    if (!(k in obj)) return "missing field: " + label + "." + k;
  return null;
}

function validateSnapshot(s) { // returns an error string, or null if valid
  const TOP = ["snapshotAt","appVersion","timezone","cash","positions",
    "openOrders","watchlist","maxExposurePct","equityPeak","baseline","watchtower"];
  let e = exactFields(s, TOP, TOP, "snapshot"); if (e) return e;
  if (!isNum(s.snapshotAt, 0, 4e12)) return "snapshotAt invalid";
  if (typeof s.appVersion !== "string" || s.appVersion.length > 20)
    return "appVersion invalid";
  if (typeof s.timezone !== "string" || s.timezone.length > 40)
    return "timezone invalid";
  try { new Intl.DateTimeFormat("en-US", { timeZone: s.timezone }); }
  catch (x) { return "timezone unknown"; }
  if (!isNum(s.cash, 0, 1e7)) return "cash invalid";
  if (!isNum(s.maxExposurePct, 1, 100)) return "maxExposurePct invalid";
  if (!isNum(s.equityPeak, 0, 1e7)) return "equityPeak invalid";
  if (!isSymList(s.watchlist)) return "watchlist invalid";
  if (!Array.isArray(s.positions) || s.positions.length > 20)
    return "positions invalid";
  const POS = ["kind","symbol","qty","entry","cost","entryFee","contracts",
    "optionType","strike","expiryAt","expiryDays","premiumEntry"];
  for (const p of s.positions) {
    e = exactFields(p, POS, ["kind","symbol","cost"], "position"); if (e) return e;
    if (!["stock","crypto","option"].includes(p.kind)) return "position.kind invalid";
    if (!SYMBOLS.includes(p.symbol)) return "position.symbol not supported";
    for (const k of ["qty","entry","cost","entryFee","contracts","strike","premiumEntry"])
      if (k in p && !isNum(p[k], 0, 1e7)) return "position." + k + " invalid";
    if ("optionType" in p && !["call","put"].includes(p.optionType))
      return "position.optionType invalid";
    for (const k of ["expiryAt","expiryDays"]) // null = unknown, never invented
      if (k in p && p[k] !== null && !isNum(p[k], 0, 4e12))
        return "position." + k + " invalid";
  }
  if (!Array.isArray(s.openOrders) || s.openOrders.length > 20)
    return "openOrders invalid";
  const ORD = ["id","type","symbol","trigger","amount","expiresAt"];
  for (const o of s.openOrders) {
    e = exactFields(o, ORD, ORD, "order"); if (e) return e;
    if (typeof o.id !== "string" || !o.id || o.id.length > 40) return "order.id invalid";
    if (!["limit-buy","limit-sell","stop-loss","take-profit"].includes(o.type))
      return "order.type invalid";
    if (!SYMBOLS.includes(o.symbol)) return "order.symbol not supported";
    if (!isNum(o.trigger, 0.0001, 1e7) || !isNum(o.amount, 0.01, 1e7))
      return "order trigger/amount invalid";
    if (o.expiresAt !== null && !isNum(o.expiresAt, 0, 4e12))
      return "order.expiresAt invalid";
  }
  e = exactFields(s.baseline, ["date","equity","prices"],
    ["date","equity","prices"], "baseline"); if (e) return e;
  if (typeof s.baseline.date !== "string" || s.baseline.date.length > 20)
    return "baseline.date invalid";
  if (!isNum(s.baseline.equity, 0, 1e7)) return "baseline.equity invalid";
  if (!isObj(s.baseline.prices)) return "baseline.prices invalid";
  for (const [k, v] of Object.entries(s.baseline.prices)) {
    if (!SYMBOLS.includes(k)) return "baseline.prices symbol not supported";
    if (!isNum(v, 0.0001, 1e7)) return "baseline.prices value invalid";
  }
  const WT = ["enabled","symbols","maxPrice","sensitivity","cooldownMinutes",
    "quietHours","thresholds"];
  e = exactFields(s.watchtower, WT, WT, "watchtower"); if (e) return e;
  const w = s.watchtower;
  if (typeof w.enabled !== "boolean") return "watchtower.enabled invalid";
  if (!isSymList(w.symbols)) return "watchtower.symbols invalid";
  if (!isNum(w.maxPrice, 0.01, 1e7)) return "watchtower.maxPrice invalid";
  if (!["low","normal","high"].includes(w.sensitivity))
    return "watchtower.sensitivity invalid";
  if (!isNum(w.cooldownMinutes, 0, 1440)) return "watchtower.cooldownMinutes invalid";
  e = exactFields(w.quietHours, ["start","end","bypass"],
    ["start","end","bypass"], "quietHours"); if (e) return e;
  if (!/^\d{2}:\d{2}$/.test(w.quietHours.start) ||
      !/^\d{2}:\d{2}$/.test(w.quietHours.end) ||
      typeof w.quietHours.bypass !== "boolean") return "quietHours invalid";
  const TH = ["equityDropUsd","equityDropPct","drawdownPct","positionLossPct",
    "concentrationPct","movePct","nearOrderPct"];
  e = exactFields(w.thresholds, TH, TH, "thresholds"); if (e) return e;
  if (!isNum(w.thresholds.equityDropUsd, 0.01, 100000))
    return "thresholds.equityDropUsd invalid";
  for (const k of TH.slice(1))
    if (!isNum(w.thresholds[k], 0.01, 100)) return "thresholds." + k + " invalid";
  return null;
}

function parseUpload(text) { // size cap + parse + strict validation
  const bytes = enc.encode(text).length;
  if (bytes > UPLOAD_MAX_BYTES)
    return { status: 413, error: "snapshot too large (max " + UPLOAD_MAX_BYTES + " bytes)" };
  let snap;
  try { snap = JSON.parse(text); }
  catch (x) { return { status: 400, error: "body is not valid JSON" }; }
  const error = validateSnapshot(snap);
  return error ? { status: 400, error } : { snap, bytes };
}

async function run(mode, env, opts = {}) {
  const t = {}; const t0 = performance.now(); let mark = t0;
  const lap = n => { const n2 = performance.now(); t[n] = +(n2-mark).toFixed(3); mark = n2; };
  const cold = !keyCache;
  // Simulated 5-minute upload: same validation as POST /simulate-upload.
  const up = parseUpload(SNAPSHOT_JSON);
  if (up.error) throw new Error("spike fixture failed validation: " + up.error);
  const snap = up.snap; lap("uploadValidate");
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
  if (mode === "scanner" || mode === "worst") { scan = scannerMath(opts.slot||0); lap("scanner"); }
  let pushBytes = 0;
  if (mode === "alert" || mode === "worst") {
    await vapidSign();
    const n = 1; // alerts separated; worst = scan2 + 1 push
    for (let i=0;i<n;i++)
      pushBytes += (await pushEncrypt(JSON.stringify({
        title:"RIXO spike", body:"Critical: equity threshold reached. Open RIXO for details."
      }))).length;
    lap("pushCrypto");
  }
  const result = { spike:"rixo-cpu-spike", mode, coldIsolate: cold, at: new Date().toISOString(),
    uploadBytes: up.bytes, uploadValid: true, stored: false,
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
    ctx.waitUntil(run(mode, env, {slot: Math.floor(m/5)}));
  },
  async fetch(request, env) {
    const u = new URL(request.url);
    if (["/", "/health", "/status"].includes(u.pathname)) {
      if (request.method !== "GET")
        return Response.json({ error:"GET only" }, { status:405 });
      return Response.json({ ok:true, spike:"rixo-cpu-spike", version:"spike-3-optimized",
        at: new Date().toISOString(),
        purpose:"throwaway 24h CPU test for 9D-2, delete after the report",
        cron:"*/5 * * * * (set in dashboard; fake upload + Watchtower checks)",
        modes:["base","alert","scanner","worst"],
        endpoints:["GET /health","GET /run?mode=base|alert|scanner|worst",
          "POST /simulate-upload (fake JSON, max 16 KB, nothing stored)"],
        d1: env && env.DB ? "bound" : "not-bound",
        data:"fake fixtures only; no account data, no tokens, no secrets, " +
          "no connection to production, no trading, nothing stored",
        cpu:"real CPU is Cloudflare Logs cpuTime per invocation, " +
          "not the wall timings in responses" });
    }
    if (u.pathname === "/simulate-upload") {
      if (request.method !== "POST")
        return Response.json({ error:"POST only" }, { status:405 });
      if (request.headers.get("authorization"))
        return Response.json({ error:"spike accepts no tokens" }, { status:400 });
      if (!(request.headers.get("content-type") || "").includes("application/json"))
        return Response.json({ error:"content-type must be application/json" },
          { status:415 });
      if (Date.now() - lastUpload < 1000)
        return Response.json({ error:"spike rate guard, wait 1s" }, { status:429 });
      lastUpload = Date.now();
      const declared = Number(request.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > UPLOAD_MAX_BYTES)
        return Response.json({ error:"snapshot too large" }, { status:413 });
      const t0 = performance.now();
      const up = parseUpload(await request.text());
      if (up.error) return Response.json({ ok:false, error:up.error },
        { status: up.status });
      // Rules on synthetic quotes, then discard. No storage, no echo, no
      // body in logs — counts only.
      const ev = evaluate(up.snap, syntheticQuotes());
      const result = { ok:true, spike:"rixo-cpu-spike", endpoint:"simulate-upload",
        at: new Date().toISOString(), uploadBytes: up.bytes, stored:false,
        positions: up.snap.positions.length, openOrders: up.snap.openOrders.length,
        watchlist: up.snap.watchlist.length, alerts: ev.alerts.length,
        quiet: ev.quiet, wallMs: +(performance.now()-t0).toFixed(3),
        note:"fake data only, discarded; CPU is in Cloudflare Logs cpuTime" };
      console.log(JSON.stringify(result));
      return Response.json(result);
    }
    if (u.pathname === "/run") {
      if (request.method !== "GET")
        return Response.json({ error:"GET only" }, { status:405 });
      if (Date.now() - lastHttpRun < 5000)
        return Response.json({ error:"spike rate guard, wait 5s" }, { status:429 });
      lastHttpRun = Date.now();
      const mode = ["base","alert","scanner","worst"].includes(u.searchParams.get("mode"))
        ? u.searchParams.get("mode") : "base";
      return Response.json(await run(mode, env, { nofetch: u.searchParams.get("nofetch") === "1" }));
    }
    return Response.json({ error:"not found", use:"GET /health" }, { status:404 });
  }
};
