const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const {spawn}=require('node:child_process');const {once}=require('node:events');const ts=require('typescript');const assert=require('node:assert/strict');
const root=process.cwd();const dir=fs.mkdtempSync(path.join(os.tmpdir(),'luma-live-test-'));
const baseline=path.join(root,'apps/server/dist/live-test-baseline.js');
const nativeFile=path.join(root,'apps/server/dist/native-rpc.js');const nativeBackup=fs.readFileSync(nativeFile);
const nativeSource=require('node:child_process').execFileSync('git',['show','b7e4560:apps/server/src/native-rpc.ts'],{encoding:'utf8'});
fs.writeFileSync(nativeFile,ts.transpile(nativeSource,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}));
const source=require('node:child_process').execFileSync('git',['show','HEAD:apps/server/src/index.ts'],{encoding:'utf8'});
fs.writeFileSync(baseline,ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}));
fs.writeFileSync(path.join(dir,'.env'),'PASSWORD=fixture-only-password\n');
fs.writeFileSync(path.join(dir,'config.yaml'),'default_workspace: '+dir+'\nrepos: {}\n');
const fake=path.join(dir,'fake-codex.cjs');
fs.writeFileSync(fake,`#!/usr/bin/env node
const rl=require('readline').createInterface({input:process.stdin});
rl.on('line',line=>{let m;try{m=JSON.parse(line);}catch{return;}if(m.id===undefined)return;
let result={};if(m.method==='thread/start'||m.method==='thread/resume')result={thread:{id:'fixture-'+process.pid}};
if(m.method==='turn/start'){
result={turn:{id:'fixture-turn',status:'inProgress'}};
setTimeout(()=>{
process.stdout.write(JSON.stringify({method:'item/started',params:{item:{id:'fixture-agent',type:'agentMessage',text:''}}})+'\\n');
setInterval(()=>process.stdout.write(JSON.stringify({method:'item/agentMessage/delta',params:{itemId:'fixture-agent',delta:'x'}})+'\\n'),50);
},10);
}
if(m.method==='model/list')result={data:[],nextCursor:null};
process.stdout.write(JSON.stringify({id:m.id,result})+'\\n');});
rl.on('close',()=>process.exit(0));
`);fs.chmodSync(fake,0o755);
const child=spawn(process.execPath,['--inspect-port=127.0.0.1:19229',baseline],{cwd:dir,env:{...process.env,HOME:dir,LUMA_ROOT_DIR:dir,LUMA_DATA_DIR:path.join(dir,'data'),LUMA_DESKTOP:'0',PASSWORD:'fixture-only-password',HOST:'127.0.0.1',API_PORT:'0',MAX_CONCURRENT_RUNS:'1',CODEX_PATH:fake,CURSOR_PATH:'/bin/false',CLAUDE_CODE_EXECUTABLE:'/bin/false',TELEGRAM_BOT_TOKEN:'',TELEGRAM_CHAT_ID:''},stdio:['ignore','pipe','pipe']});
let output='';child.stdout.on('data',b=>output=(output+b).slice(-8192));child.stderr.on('data',b=>output=(output+b).slice(-8192));
(async()=>{try{
 let port;for(let i=0;i<100;i++){const m=output.match(/listening on http:\/\/127.0.0.1:(\d+)/);if(m){port=Number(m[1]);break;}if(child.exitCode!==null)throw Error(output);await new Promise(r=>setTimeout(r,100));}assert.ok(port,'fixture booted');
 const origin='http://127.0.0.1:'+port;
 const auth=await(await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'fixture-only-password'})})).json();
 const headers={Authorization:'Bearer '+auth.data.token,'Content-Type':'application/json'};
 for(let i=1;i<=2;i++){const r=await fetch(origin+'/api/messages/send',{method:'POST',headers,body:JSON.stringify({clientMessageId:'fixture-message-'+i,sessionId:'fixture-session-'+i,text:'Keep running',workspace:dir,runner:'codex',model:'fake',sandbox:'read-only'})});assert.equal(r.status,200);}
 await new Promise(r=>setTimeout(r,1500));
 const records=(await(await fetch(origin+'/api/runs',{headers})).json()).data.runs;const first=records.find(r=>r.status==='running');assert.ok(first,'an agent was running before live apply');
 const options=path.join(dir,'options.json');fs.writeFileSync(options,JSON.stringify({appRoot:root,dataDir:path.join(dir,'data'),envFile:path.join(dir,'.env'),pid:child.pid,apiPort:port,debugPort:19229,onlyBroadcast:true,settings:{maxConcurrentRuns:4,reserveMemoryMb:0,memoryPerRunMb:512}}));
 const apply=spawn(process.execPath,[path.join(root,'scripts/apply-capacity-live.cjs'),options],{stdio:['ignore','pipe','pipe']});let result='';apply.stdout.on('data',b=>result+=b);apply.stderr.on('data',b=>result+=b);const [code]=await once(apply,'exit');assert.equal(code,0,result);assert.ok(result.includes('rpcFairApplied'),'active RPC was retrofitted');assert.equal(child.exitCode,null,'backend was not restarted');
 const health=await(await fetch(origin+'/api/health',{headers})).json();assert.equal(health.data.capacity.activeRuns,2,'queued second chat started concurrently');
 const after=(await(await fetch(origin+'/api/runs',{headers})).json()).data.runs.find(r=>r.id===first.id);assert.equal(after.status,'running','original agent kept running');
 let closed=false;try{await fetch('http://127.0.0.1:19229/json/list');}catch{closed=true;}assert.ok(closed,'debugger closed after apply');console.log(result);console.log('PASS: live capacity applied, original agent kept running, second queued chat started, backend PID preserved, debugger closed');
}finally{child.kill('SIGTERM');if(child.exitCode===null)await once(child,'exit');fs.rmSync(dir,{recursive:true,force:true});fs.unlinkSync(baseline);fs.writeFileSync(nativeFile,nativeBackup);}})().catch(e=>{console.error(e);process.exitCode=1;});
