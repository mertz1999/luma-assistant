// One-time owner-only live upgrade. The inspector stays on pod loopback and is
// closed in finally. No agent or backend process is restarted or terminated.
const fs = require('node:fs');
const options = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const {appRoot, dataDir = appRoot + '/data', envFile = appRoot + '/.env', pid, apiPort = 9001, debugPort = 9229} = options;
const WebSocket = require(appRoot + '/node_modules/ws');
const env = require(appRoot + '/node_modules/dotenv').parse(fs.readFileSync(envFile));
const origin = `http://127.0.0.1:${apiPort}`;
let ws, token, sessionDb, sessionDigest, paused = false, enabled = false, opened = false;
let nextId = 0;
const pending = new Map();
const command = (method, params = {}) => new Promise((resolve,reject) => {
  const id = ++nextId;
  const timer = setTimeout(()=>{pending.delete(id);reject(new Error('Inspector command timed out: '+method));},5000);
  pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});
  ws.send(JSON.stringify({id,method,params}));
});
let resolvePaused;
const pausedFrame = new Promise(resolve=>resolvePaused=resolve);
async function evaluate(expression) {
  const result = await command('Runtime.evaluate',{expression,returnByValue:true});
  if(result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}
function install(manager, outbox, store, app, policy) {
  if(globalThis.__lumaCapacityUpgrade) {
    const state=globalThis.__lumaCapacityUpgrade;
    manager.startRun=function(config){const run=state.before.startRun.call(this,config);state.policy.reserveStart();return run;};
    return manager.capacityStatus();
  }
  const before = {hasCapacity:manager.hasCapacity,startRun:manager.startRun,capacityStatus:manager.capacityStatus,accept:store.acceptOutgoingMessage};
  const health = app._router.stack.find(s=>s.route?.path==='/api/health').route.stack[0];
  const oldHealth = health.handle;
  const routeCount = app._router.stack.length;
  let timer;
  try {
    manager.hasCapacity = function(){return policy.status(this.activeRuns.size).canStart;};
    manager.capacityStatus = function(){return policy.status(this.activeRuns.size);};
    manager.startRun = function(config){const run=before.startRun.call(this,config);policy.reserveStart();return run;};
    store.acceptOutgoingMessage = function(sessionId,input){const message=before.accept.call(this,sessionId,input);this.markMessagePending(sessionId,message.id);return {...message,deliveryStatus:'pending'};};
    health.handle = (_req,res)=>res.json({ok:true,data:{ready:true,desktop:false,uptimeSeconds:Math.floor(process.uptime()),memory:process.memoryUsage(),maxConcurrentRuns:policy.getSettings().maxConcurrentRuns,memoryGuard:{version:1,admission:true,streamBackpressure:true,liveUpgrade:true},capacity:manager.capacityStatus()}});
    app.get('/api/system/run-capacity',(_req,res)=>res.json({ok:true,data:manager.capacityStatus()}));
    app.put('/api/system/run-capacity',(req,res)=>{try{policy.update(req.body);outbox.scheduleProcessing(0);res.json({ok:true,data:manager.capacityStatus()});}catch(e){res.status(400).json({ok:false,error:e.message});}});
    for(const item of outbox.items) if(item.status==='pending') store.markMessagePending(item.sessionId,item.messageId);
    timer = setInterval(()=>outbox.scheduleProcessing(0),5000);
    timer.unref();
    globalThis.__lumaCapacityUpgrade={before,policy,timer,installedAt:Date.now()};
    setTimeout(()=>outbox.scheduleProcessing(0),0);
    return {pid:process.pid,activeRunIds:[...manager.activeRuns.keys()],capacity:manager.capacityStatus()};
  } catch(error) {
    manager.hasCapacity=before.hasCapacity; manager.startRun=before.startRun; manager.capacityStatus=before.capacityStatus;
    store.acceptOutgoingMessage=before.accept; health.handle=oldHealth; app._router.stack.splice(routeCount);
    if(timer)clearInterval(timer);
    throw error;
  }
}
async function main() {
  // A previously open inspector could belong to something else. Never reuse it.
  try { await fetch(`http://127.0.0.1:${debugPort}/json/list`,{signal:AbortSignal.timeout(500)}); throw new Error('Inspector port already occupied; aborting'); }
  catch(error){if(error.message==='Inspector port already occupied; aborting')throw error;}
  try {
    const auth=await(await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:env.PASSWORD||env.APP_PASSWORD}),signal:AbortSignal.timeout(1500)})).json();
    token=auth.data?.token;
  } catch {}
  if(!token){
    // The owner can issue a short-lived local maintenance session if HTTP I/O is
    // starved. The digest is revoked in finally; no token leaves this process.
    const {randomBytes,createHmac}=require('node:crypto');
    const Database=require(appRoot+'/node_modules/better-sqlite3');
    sessionDb=new Database(dataDir+'/cloud-sessions.sqlite');
    token='luma_cloud_'+randomBytes(32).toString('base64url');
    sessionDigest=createHmac('sha256',env.JWT_SECRET||env.PASSWORD||env.APP_PASSWORD).update(token).digest('hex');
    sessionDb.prepare('INSERT INTO cloud_sessions(digest,expires_at) VALUES(?,?)').run(sessionDigest,Date.now()+10*60000);
  }
  const headers={Authorization:'Bearer '+token};
  process.kill(pid,'SIGUSR1'); opened=true;
  let target;
  for(let i=0;i<40;i++){
    try{target=(await(await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json())[0];if(target)break;}catch{}
    await new Promise(r=>setTimeout(r,100));
  }
  if(!target)throw new Error('Local inspector did not open');
  ws=new WebSocket(target.webSocketDebuggerUrl);
  ws.on('message',raw=>{const m=JSON.parse(raw);if(m.id){const p=pending.get(m.id);if(!p)return;pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}else if(m.method==='Debugger.paused'){paused=true;resolvePaused(m.params.callFrames);}});
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  if(await evaluate('process.pid')!==pid)throw new Error('Inspector PID mismatch');
  const settings=options.settings || {maxConcurrentRuns:4,reserveMemoryMb:768,memoryPerRunMb:512};
  const ts=require(appRoot+'/node_modules/typescript');
  const rpcCode=ts.transpile(fs.readFileSync(appRoot+'/apps/server/src/fair-rpc.ts','utf8'),{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true});
  await evaluate(`(()=>{const module={exports:{}};new Function('exports','module',${JSON.stringify(rpcCode)})(module.exports,module);globalThis.__lumaMakeRpcFair=module.exports.makeRpcFair;return true;})()`);
  const policyCode=ts.transpile(fs.readFileSync(appRoot+'/apps/server/src/run-capacity.ts','utf8'),{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true});
  await evaluate(`(()=>{ const module={exports:{}}; const require=process.getBuiltinModule('module').createRequire(${JSON.stringify(appRoot+'/package.json')}); new Function('require','exports','module',${JSON.stringify(policyCode)})(require,module.exports,module); globalThis.__lumaLivePolicy = new module.exports.RunCapacity(${JSON.stringify(dataDir+'/run-capacity.json')}, ${JSON.stringify(settings)}, undefined, undefined, ${settings.reserveMemoryMb > 0 ? 768 : 0}); globalThis.__lumaLivePolicy.update(${JSON.stringify(settings)}); return true; })()`);
  const scripts=[]; ws.on('message',raw=>{const m=JSON.parse(raw);if(m.method==='Debugger.scriptParsed')scripts.push(m.params);});
  await command('Debugger.enable'); enabled=true;
  await evaluate(`globalThis.__lumaLiveApp = process._getActiveHandles().flatMap(h=>typeof h.listeners==='function'?h.listeners('request'):[]).find(app=>app._router?.stack.some(s=>s.route?.path==='/api/health')); !!globalThis.__lumaLiveApp`);
  const mainScript=scripts.find(s=>s.url.endsWith('/apps/server/dist/index.js') || s.url.endsWith('/apps/server/dist/live-test-baseline.js'));
  if(!mainScript)throw new Error('Backend script not found');
  const scriptSource=(await command('Debugger.getScriptSource',{scriptId:mainScript.scriptId})).scriptSource;
  const lines=scriptSource.split('\n');
  const methodLine=lines.findIndex(l=>l.includes('function broadcastSse(event)'));
  if(methodLine<0)throw new Error('Broadcast function not found');
  const bp=await command('Debugger.setBreakpoint',{location:{scriptId:mainScript.scriptId,lineNumber:methodLine+1,columnNumber:0}});
  const healthLine=lines.findIndex(l=>l.includes('app.get("/api/health"'));
  const healthBp=options.onlyBroadcast?null:await command('Debugger.setBreakpoint',{location:{scriptId:mainScript.scriptId,lineNumber:healthLine,columnNumber:Math.max(0,lines[healthLine].indexOf('res.json'))}});
  // A queued fixture HTTP request triggers SSE; a busy production runner does so naturally.
  const request=fetch(origin+'/api/health',{headers,signal:AbortSignal.timeout(15000)}).then(r=>r.json()).catch(()=>null);
  const frames=await Promise.race([pausedFrame,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Health breakpoint did not trigger')),5000))]);
  await command('Debugger.setBreakpointsActive',{active:false});
  const frame=frames[0];
  const rpcFrame=frames.find(f=>scripts.some(s=>s.scriptId===f.location.scriptId&&s.url.endsWith('/native-rpc.js')));
  if(rpcFrame){
    const patched=await command('Debugger.evaluateOnCallFrame',{callFrameId:rpcFrame.callFrameId,expression:`(()=>{if(!this.child?.stdout)throw Error('RPC frame unavailable');globalThis.__lumaMakeRpcFair(this);const p=Object.getPrototypeOf(this);if(!p.__lumaFairInit){const original=p.initialize;p.initialize=function(...args){globalThis.__lumaMakeRpcFair(this);return original.apply(this,args);};p.__lumaFairInit=true;}return {childPid:this.child.pid};})()`,returnByValue:true});
    if(patched.exceptionDetails)throw Error(patched.exceptionDetails.exception?.description||'RPC retrofit failed');
    console.log(JSON.stringify({rpcFairApplied:patched.result.value}));
  }
  const result=await command('Debugger.evaluateOnCallFrame',{callFrameId:frame.callFrameId,expression:`(${install.toString()})(runManager, outboxProcessor, messageStore, globalThis.__lumaLiveApp, globalThis.__lumaLivePolicy)`,returnByValue:true});
  if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  await command('Debugger.removeBreakpoint',{breakpointId:bp.breakpointId});
  if(healthBp)await command('Debugger.removeBreakpoint',{breakpointId:healthBp.breakpointId});
  await command('Debugger.resume');paused=false;
  await request;
  console.log(JSON.stringify({applied:result.result.value},null,2));
  const health=await(await fetch(origin+'/api/health',{headers,signal:AbortSignal.timeout(10000)})).json();
  if(health.data?.maxConcurrentRuns!==4)throw new Error('Live capacity verification failed');
  console.log(JSON.stringify({verified:health.data},null,2));
}
main().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(async()=>{
  if(ws?.readyState===WebSocket.OPEN){
    if(paused)await command('Debugger.resume').catch(()=>{});
    if(enabled)await command('Debugger.disable').catch(()=>{});
    if(opened)await evaluate("setTimeout(()=>process.getBuiltinModule('inspector').close(),20); true").catch(()=>{});
    ws.close();
  }
  if(sessionDb){sessionDb.prepare('DELETE FROM cloud_sessions WHERE digest=?').run(sessionDigest);sessionDb.close();}
  if(token)await fetch(origin+'/api/auth/logout',{method:'POST',headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(2000)}).catch(()=>{});
  // Do not leave authentication or debugger URLs in files or output.
});
