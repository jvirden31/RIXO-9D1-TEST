// rixo-watchtower — Phase 9D-2 push-only production. Opt-in, not auto-enabled.
// No production connection, no market scanning, no trading, no read-back.
const enc=new TextEncoder();
const b64u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const ub64=s=>Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-s.length%4)%4)),c=>c.charCodeAt(0));
const cat=(...a)=>{const o=new Uint8Array(a.reduce((n,x)=>n+x.length,0));let i=0;for(const x of a){o.set(x,i);i+=x.length}return o};
async function sha(s){return b64u(await crypto.subtle.digest("SHA-256",enc.encode(s)))}
const rand=()=>b64u(crypto.getRandomValues(new Uint8Array(32)));
// KV op counter (per invocation, logged; daily guard via counter key)
let ops={r:0,w:0,d:0};
async function kvGet(env,k){ops.r++;return env.KV.get(k)}
async function kvPut(env,k,v,o){ops.w++;return env.KV.put(k,v,o)}
async function kvDel(env,k){ops.d++;return env.KV.delete(k)}
async function writeGuard(env){ // protect 1000/day: soft cap 800
  const day=new Date().toISOString().slice(0,10); const k="wcount:"+day;
  const n=Number(await kvGet(env,k)||0);
  if(n>=800) return false;
  await kvPut(env,k,String(n+1),{expirationTtl:90000}); return true;
}
let vapidCache=null;
async function getVapid(env){
 if(vapidCache)return vapidCache;
 const stub=env.REVOCATION.get(env.REVOCATION.idFromName("vapid-keys"));
 const r=await stub.fetch("https://revocation/vapid");vapidCache=await r.json();return vapidCache;
}
async function vapidJWT(env,aud){
  const v=await getVapid(env);
  const key=await crypto.subtle.importKey("jwk",v.jwk,{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  const h=b64u(enc.encode(JSON.stringify({typ:"JWT",alg:"ES256"})));
  const b=b64u(enc.encode(JSON.stringify({aud,exp:Math.floor(Date.now()/1000)+3600,sub:"https://jvirden31.github.io"})));
  const sig=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,enc.encode(h+"."+b));
  return h+"."+b+"."+b64u(sig);
}
async function hkdf(ikm,salt,info,bytes){const k=await crypto.subtle.importKey("raw",ikm,"HKDF",false,["deriveBits"]);return new Uint8Array(await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",salt,info},k,bytes*8))}
async function pushSend(env,sub,payload){
  const subPubBytes=ub64(sub.keys.p256dh), auth=ub64(sub.keys.auth);
  const subPub=await crypto.subtle.importKey("raw",subPubBytes,{name:"ECDH",namedCurve:"P-256"},false,[]);
  const eph=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},true,["deriveBits"]);
  const asPub=new Uint8Array(await crypto.subtle.exportKey("raw",eph.publicKey));
  const secret=new Uint8Array(await crypto.subtle.deriveBits({name:"ECDH",public:subPub},eph.privateKey,256));
  const ikm=await hkdf(secret,auth,cat(enc.encode("WebPush: info\0"),subPubBytes,asPub),32);
  const salt=crypto.getRandomValues(new Uint8Array(16));
  const cek=await hkdf(ikm,salt,enc.encode("Content-Encoding: aes128gcm\0"),16);
  const nonce=await hkdf(ikm,salt,enc.encode("Content-Encoding: nonce\0"),12);
  const aes=await crypto.subtle.importKey("raw",cek,"AES-GCM",false,["encrypt"]);
  const ct=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce},aes,cat(enc.encode(payload),new Uint8Array([2]))));
  const rs=new Uint8Array(4);new DataView(rs.buffer).setUint32(0,4096);
  const body=cat(salt,rs,new Uint8Array([asPub.length]),asPub,ct);
  const aud=new URL(sub.endpoint).origin;
  const jwt=await vapidJWT(env,aud);const v=await getVapid(env);
  const r=await fetch(sub.endpoint,{method:"POST",headers:{
    "content-encoding":"aes128gcm","content-type":"application/octet-stream",
    ttl:"3600",urgency:"normal",
    authorization:`vapid t=${jwt}, k=${v.pub}`},body});
  return r.status; // accepted != delivered
}
function evaluate(snap){
  const alerts=[];const th=snap.thresholds||{};
  let invested=0;const by={};
  for(const p of snap.positions||[]){invested+=p.value||0;by[p.symbol]=(by[p.symbol]||0)+(p.value||0);
    if(p.cost&&(p.value-p.cost)/p.cost*100<=-8)alerts.push("position-loss");}
  const equity=(snap.cash||0)+invested;
  if(snap.baselineEquity&&snap.baselineEquity-equity>=25)alerts.push("equity-drop");
  if(snap.equityPeak&&(snap.equityPeak-equity)/snap.equityPeak*100>=10)alerts.push("drawdown");
  for(const v of Object.values(by))if(equity&&v/equity*100>=80)alerts.push("concentration");
  for(const o of snap.openOrders||[]){const price=(snap.prices||{})[o.symbol];
    if(price&&price<=o.trigger)alerts.push("order-trigger");}
  return [...new Set(alerts)];
}
function quietNow(tz){const h=Number(new Intl.DateTimeFormat("en-US",{timeZone:tz||"America/New_York",hour:"numeric",hourCycle:"h23"}).format(new Date()));return h>=22||h<8}
async function auth(env,req){
  const t=(req.headers.get("authorization")||"").replace(/^Bearer /,"");
  if(!t)return null;
  const rec=await kvGet(env,"device:"+await sha(t));
  if(!rec)return null; const d=JSON.parse(rec);
  if(d.expiresAt<Date.now())return null;
  if(await isRevoked(env,d.id))return null;
  return d;
}
const CORS={"access-control-allow-origin":"https://jvirden31.github.io","access-control-allow-headers":"content-type,authorization","access-control-allow-methods":"GET,POST,OPTIONS"};
const J=(o,s=200)=>Response.json(o,{status:s,headers:CORS});
export default{
 async scheduled(e,env,ctx){ops={r:0,w:0,d:0};
   // cron: staleness/quiet check only, no scanning. Read device index.
   const idx=await kvGet(env,"index"); let checked=0;
   if(idx){const d=JSON.parse(await kvGet(env,"device:"+idx)||"null");
     if(d&&!d.paused){checked=1;}}
   console.log(JSON.stringify({workload:"cron",checked,ops}));
 },
 async fetch(req,env){
  ops={r:0,w:0,d:0};
  const u=new URL(req.url);const path=u.pathname;
  if(req.method==="OPTIONS")return new Response(null,{headers:CORS});
  const done=(workload,o,s=200)=>{console.log(JSON.stringify({workload,ops,status:s}));return J(o,s)};
  if(path==="/health")return done("health",{ok:true,worker:"rixo-watchtower",version:"prod-1",vapidPublicKey:(await getVapid(env)).pub,note:"push-only, opt-in, no read-back, no trading, no scanning"});
  if(path==="/pair/start"&&req.method==="POST"){
    if(!await writeGuard(env))return done("pair",{error:"write guard"},429);
    const secret=rand();
    await kvPut(env,"pair:"+await sha(secret),"1",{expirationTtl:600});
    return done("pair",{pairingSecret:secret,expiresInSec:600});
  }
  if(path==="/pair/exchange"&&req.method==="POST"){
    const {pairingSecret}=await req.json().catch(()=>({}));
    if(!pairingSecret)return done("exchange",{error:"missing"},400);
    const k="pair:"+await sha(pairingSecret);
    if(!await kvGet(env,k))return done("exchange",{error:"invalid or expired"},401);
    await kvDel(env,k);
    const old=await kvGet(env,"index");
    if(old){await revoke(env,old);await kvDel(env,"device:"+old);await kvDel(env,"snapshot:"+old);await kvDel(env,"push:"+old);await kvDel(env,"alerts:"+old)}
    const token=rand();const id=await sha(token);
    const dev={id,paused:false,expiresAt:Date.now()+90*864e5,lastSnapshotAt:0};
    await kvPut(env,"device:"+id,JSON.stringify(dev));
    await kvPut(env,"index",id);
    return done("exchange",{token,expiresAt:dev.expiresAt});
  }
  // all below require write-only token
  const dev=await auth(env,req);
  if(!dev)return done("auth-fail",{error:"unauthorized"},401);
  if(path==="/push/register"&&req.method==="POST"){
    const sub=await req.json().catch(()=>null);
    if(!sub||!sub.endpoint||!sub.keys)return done("push-register",{error:"bad subscription"},400);
    await kvPut(env,"push:"+dev.id,JSON.stringify(sub));
    return done("push-register",{ok:true});
  }
  if(path==="/push/test"&&req.method==="POST"){
    const sub=JSON.parse(await kvGet(env,"push:"+dev.id)||"null");
    if(!sub)return done("push-test",{error:"no subscription"},400);
    const status=await pushSend(env,sub,JSON.stringify({title:"RIXO Watchtower TEST",body:"Test alert. Open RIXO to verify."}));
    return done("push-test",{ok:true,providerStatus:status,note:"accepted != delivered"});
  }
  if(path==="/snapshot"&&req.method==="POST"){
    if(dev.paused)return done("snapshot",{ok:true,paused:true});
    const snap=await req.json().catch(()=>null);
    if(!snap||typeof snap.snapshotAt!=="number")return done("snapshot",{error:"bad snapshot"},400);
    if(snap.snapshotAt<=dev.lastSnapshotAt)return done("snapshot",{error:"replay rejected"},409);
    const age=Date.now()-snap.snapshotAt;const stale=age>15*60*1000;
    await kvPut(env,"snapshot:"+dev.id,JSON.stringify({...snap,stale}));
    dev.lastSnapshotAt=snap.snapshotAt;
    await kvPut(env,"device:"+dev.id,JSON.stringify(dev));
    let alerts=[],pushed=false;
    if(!stale){
      alerts=evaluate(snap);
      const prev=JSON.parse(await kvGet(env,"alerts:"+dev.id)||"[]");
      const fresh=alerts.filter(a=>!prev.includes(a));
      if(fresh.length&&!quietNow(snap.timezone)){
        const sub=JSON.parse(await kvGet(env,"push:"+dev.id)||"null");
        if(sub){await pushSend(env,sub,JSON.stringify({title:"RIXO alert",body:"An order trigger may have been reached at your last sync. Open RIXO to verify."}));pushed=true}
      }
      await kvPut(env,"alerts:"+dev.id,JSON.stringify(alerts));
    }
    return done("snapshot",{ok:true,stale,ageSec:Math.round(age/1000),alerts,pushed});
  }
  if(path==="/pause"&&req.method==="POST"){dev.paused=true;await kvPut(env,"device:"+dev.id,JSON.stringify(dev));return done("pause",{ok:true,paused:true})}
  if(path==="/resume"&&req.method==="POST"){dev.paused=false;await kvPut(env,"device:"+dev.id,JSON.stringify(dev));return done("resume",{ok:true,paused:false})}
  if(path==="/delete"&&req.method==="POST"){
    await revoke(env,dev.id);
    await kvDel(env,"device:"+dev.id);await kvDel(env,"snapshot:"+dev.id);
    await kvDel(env,"push:"+dev.id);await kvDel(env,"alerts:"+dev.id);await kvDel(env,"index");
    return done("delete",{ok:true,deleted:true});
  }
  return done("not-found",{error:"not found"},404); // no read-back route exists
 }
};

export class Revocation{
 constructor(state){this.state=state}
 async fetch(req){
  const u=new URL(req.url);
  if(u.pathname==="/revoke"){await this.state.storage.put("revoked",Date.now());return Response.json({revoked:true})}
  if(u.pathname==="/vapid"){
   let v=await this.state.storage.get("vapid");
   if(!v){
    const kp=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
    const jwk=await crypto.subtle.exportKey("jwk",kp.privateKey);
    const raw=new Uint8Array(await crypto.subtle.exportKey("raw",kp.publicKey));
    const pub=b64u(raw); v={jwk,pub};
    await this.state.storage.put("vapid",v);
   }
   return Response.json(v);
  }
  const r=await this.state.storage.get("revoked");
  return Response.json({revoked:!!r});
 }
}
async function isRevoked(env,id){
 const stub=env.REVOCATION.get(env.REVOCATION.idFromName(id));
 const r=await stub.fetch("https://revocation/check");const j=await r.json();return j.revoked;
}
async function revoke(env,id){
 const stub=env.REVOCATION.get(env.REVOCATION.idFromName(id));
 await stub.fetch("https://revocation/revoke",{method:"POST"});
}
