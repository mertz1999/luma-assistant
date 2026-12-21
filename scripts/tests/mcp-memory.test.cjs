const test = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');

test('PM2 supervises the actual helper processes with bounded memory and a drain timeout', () => {
  const config = {exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(root,'scripts/pm2/ecosystem.config.cjs'),'utf8'), {
    module:config, __dirname:path.join(root,'scripts/pm2'), process:{env:{}},
    require: name => name === 'dotenv' ? {config(){}} : name.includes('verify-memory-guard') ? {verifyMemoryGuard(){}} : require(name),
  });
  for (const name of ['telegram','image']) {
    const helper = config.exports.apps.find(app => app.name === `luma-${name}-mcp`);
    assert.equal(helper.script,path.join(root,`apps/${name}-mcp/dist/index.js`));
    assert.equal(helper.interpreter,'node');
    assert.equal(helper.args.length,0);
    assert.equal(helper.node_args,'--max-old-space-size=384');
    assert.equal(helper.max_memory_restart,'768M');
    assert(helper.kill_timeout >= 125000,'existing tool requests have time to finish');
  }
});

async function helper(t, name, extra = {}) {
  const reservation = http.createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const env = {...process.env, TELEGRAM_BOT_TOKEN:'synthetic-test-token',TELEGRAM_CHAT_ID:'fixture',TELEGRAM_MESSAGE_FILE_THREAD_ID:'1',
    TELEGRAM_MCP_HOST:'127.0.0.1',IMAGE_MCP_HOST:'127.0.0.1',[name === 'telegram' ? 'TELEGRAM_MCP_PORT' : 'IMAGE_MCP_PORT']:String(port), ...extra};
  const entry=path.join(root,`apps/${name}-mcp/dist/index.js`);
  const child = spawn(process.execPath, ['--expose-gc','--max-old-space-size=128','--input-type=module','-e',`await import(${JSON.stringify(entry)}); process.on('message',()=>{global.gc();process.send(process.memoryUsage());});`], {cwd:root,env,stdio:['ignore','pipe','pipe','ipc']});
  let logs = ''; child.stdout.on('data',data=>{logs=(logs+data).slice(-10000)});child.stderr.on('data',data=>{logs=(logs+data).slice(-10000)});
  const closed = once(child,'close');
  t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');const kill=setTimeout(()=>child.kill('SIGKILL'),3000).unref();await closed;clearTimeout(kill);}});
  const origin='http://127.0.0.1:'+port;
  let ready=false;
  for(let n=0;n<100;n++){
    if(child.exitCode!==null)throw Error('MCP fixture exited: '+logs);
    try{const r=await fetch(origin+'/health',{signal:AbortSignal.timeout(500)});if(r.ok){ready=true;break;}}catch{}
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert(ready,'MCP fixture is ready: '+logs);
  let id=0;
  const rpc=async(method,params={})=>{
    const r=await fetch(origin+'/mcp',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-03-26'},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params}),signal:AbortSignal.timeout(10000)}).catch(error=>{throw Error(error.message+'; helper: '+logs.slice(-3000));});
    assert.equal(r.status,200,await r.clone().text());const text=await r.text();
    const payload=r.headers.get('content-type').includes('text/event-stream')?JSON.parse(text.split('\n').find(line=>line.startsWith('data: ')).slice(6)):JSON.parse(text);
    assert.equal(payload.error,undefined,JSON.stringify(payload.error));return payload.result;
  };
  return {child,closed,origin,rpc,health:async()=>await (await fetch(origin+'/health')).json(),collect:()=>new Promise(resolve=>{child.once('message',resolve);child.send('collect');})};
}

for(const name of ['telegram','image'])test(`${name} MCP releases 1000 stateless requests within its memory budget`,async t=>{
  const h=await helper(t,name);
  await h.rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'memory-test',version:'1'}});
  const before=await h.health();
  for(let batch=0;batch<100;batch++){await Promise.all(Array.from({length:10},()=>h.rpc('tools/list')));if(batch%10===9){const sample=await h.collect();t.diagnostic(JSON.stringify({batch,heapMb:Math.round(sample.heapUsed/1024/1024)}));}}
  await h.collect();
  const after=await h.health();
  assert.equal(after.mcpRequests.active,0);
  assert.equal(after.mcpRequests.completed,1001);
  assert(after.memory.heapUsed-before.memory.heapUsed<64*1024*1024,'completed requests do not retain growing heaps');
  assert(after.memory.rss<192*1024*1024,'helper stays small with repeated discovery');
  t.diagnostic(JSON.stringify({requests:after.mcpRequests.completed,rssMb:Math.round(after.memory.rss/1024/1024),heapMb:Math.round(after.memory.heapUsed/1024/1024)}));
});

test('image MCP drains an active tool response before exiting on SIGTERM',async t=>{
  let release,started;
  const releasePromise=new Promise(resolve=>release=resolve),startedPromise=new Promise(resolve=>started=resolve);
  const api=http.createServer(async(req,res)=>{
    for await(const _chunk of req){}
    res.setHeader('content-type','application/json');
    if(req.url==='/api/auth/login'){res.end(JSON.stringify({ok:true,data:{token:'fixture-only',expiresAt:Date.now()+60000}}));return;}
    assert.equal(req.url,'/api/session-images');started();await releasePromise;
    res.end(JSON.stringify({ok:true,data:{sessionId:'fixture-session',attachment:{id:'fixture-image',name:'pixel.png',mimeType:'image/png',size:68,width:1,height:1}}}));
  });
  api.listen(0,'127.0.0.1');await once(api,'listening');
  t.after(async()=>{release();api.closeAllConnections();await new Promise(resolve=>api.close(resolve));});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-drain-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const source=path.join(dir,'pixel.png');fs.writeFileSync(source,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4AAAAABJRU5ErkJggg==','base64'));
  const h=await helper(t,'image',{LUMA_IMAGE_API_BASE:'http://127.0.0.1:'+api.address().port,LUMA_IMAGE_PASSWORD:'fixture-only'});
  const result=h.rpc('tools/call',{name:'show_image',arguments:{session_id:'fixture-session',source}});
  await startedPromise;assert.equal((await h.health()).mcpRequests.active,1);
  h.child.kill('SIGTERM');await new Promise(resolve=>setTimeout(resolve,100));assert.equal(h.child.exitCode,null,'active work is not killed');
  release();const payload=await result;assert.notEqual(payload.isError,true);const [code]=await h.closed;assert.equal(code,0);
});
