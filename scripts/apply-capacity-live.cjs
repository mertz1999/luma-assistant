// One-time owner-only live upgrade. The inspector stays on pod loopback and is
// closed in finally. No agent or backend process is restarted or terminated.
const fs = require('node:fs');
const options = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const {appRoot, dataDir = appRoot + '/data', envFile = appRoot + '/.env', pid, apiPort = 9001, debugPort = 9229} = options;
const WebSocket = require(appRoot + '/node_modules/ws');
const env = require(appRoot + '/node_modules/dotenv').parse(fs.readFileSync(envFile));
const origin = `http://127.0.0.1:${apiPort}`;
let ws, token, paused = false, enabled = false, opened = false;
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
  const result = await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if(result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}
function install(manager, outbox, store, app, policy) {
  if(globalThis.__lumaCapacityUpgrade) return manager.capacityStatus();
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
    health.handle = (_req,res)=>res.json({ok:true,data:{ready:true,desktop:false,uptimeSeconds:Math.floor(process.uptime()),memory:process.memoryUsage(),maxConcurrentRuns:policy.getSettings().maxConcurrentRuns,capacity:manager.capacityStatus()}});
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
  const auth=await(await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:env.PASSWORD||env.APP_PASSWORD})})).json();
  token=auth.data?.token;if(!token)throw new Error('Authentication failed');
  const headers={Authorization:'Bearer '+token};
  process.kill(pid,'SIGUSR1'); opened=true;
  let target;
  for(let i=0;i<40;i++){
    try{target=(await(await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json())[0];if(target)break;}catch{}
    await new Promise(r=>setTimeout(r,100));
  }
  if(!target)throw new Error('Local inspector did not open');
  ws=new WebSocket(target.webSocketDebuggerUrl);
  ws.on('message',raw=>{const m=JSON.parse(raw);if(m.id){const p=pending.get(m.id);if(!p)return;pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}else if(m.method==='Debugger.paused'){paused=true;resolvePaused(m.params.callFrames[0]);}});
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  if(await evaluate('process.pid')!==pid)throw new Error('Inspector PID mismatch');
  const settings=options.settings || {maxConcurrentRuns:4,reserveMemoryMb:768,memoryPerRunMb:512};
  const ts=require(appRoot+'/node_modules/typescript');
  const policyCode=ts.transpile(fs.readFileSync(appRoot+'/apps/server/src/run-capacity.ts','utf8'),{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true});
  await evaluate(`(()=>{ const module={exports:{}}; const require=process.getBuiltinModule('module').createRequire(${JSON.stringify(appRoot+'/package.json')}); new Function('require','exports','module',${JSON.stringify(policyCode)})(require,module.exports,module); globalThis.__lumaLivePolicy = new module.exports.RunCapacity(${JSON.stringify(dataDir+'/run-capacity.json')}, ${JSON.stringify(settings)}); globalThis.__lumaLivePolicy.update(${JSON.stringify(settings)}); return true; })()`);
  await command('Debugger.enable'); enabled=true;
  const found=await command('Runtime.evaluate',{expression:`globalThis.__lumaLiveApp = process._getActiveHandles().flatMap(h=>typeof h.listeners==='function'?h.listeners('request'):[]).find(app=>app._router?.stack.some(s=>s.route?.path==='/api/health')); globalThis.__lumaLiveApp?._router.stack.find(s=>s.route?.path==='/api/health').route.stack[0].handle`});
  if(!found.result.objectId)throw new Error('Could not locate health handler');
  const bp=await command('Debugger.setBreakpointOnFunctionCall',{objectId:found.result.objectId});
  const request=fetch(origin+'/api/health',{headers,signal:AbortSignal.timeout(15000)}).then(r=>r.json());
  const frame=await Promise.race([pausedFrame,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Health breakpoint did not trigger')),5000))]);
  const result=await command('Debugger.evaluateOnCallFrame',{callFrameId:frame.callFrameId,expression:`(${install.toString()})(runManager, outboxProcessor, messageStore, globalThis.__lumaLiveApp, globalThis.__lumaLivePolicy)`,returnByValue:true});
  if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  await command('Debugger.removeBreakpoint',{breakpointId:bp.breakpointId});
  await command('Debugger.resume');paused=false;
  await request;
  console.log(JSON.stringify({applied:result.result.value},null,2));
  const health=await(await fetch(origin+'/api/health',{headers})).json();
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
  if(token)await fetch(origin+'/api/auth/logout',{method:'POST',headers:{Authorization:'Bearer '+token}}).catch(()=>{});
  // Do not leave authentication or debugger URLs in files or output.
});
