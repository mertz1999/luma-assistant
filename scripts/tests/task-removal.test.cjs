const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const root = path.resolve(__dirname, '../..');

test('removed endpoints are unavailable while project chats and memory still work', {timeout:30000}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-without-tasks-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const log = path.join(dir,'runner-calls.jsonl');
  const cli = path.join(dir,'fixture-cli.cjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs=require('node:fs');
if(!process.argv.includes('app-server')){console.log('{}');process.exit(0);}
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:process.argv.slice(2),taskToken:!!process.env.LUMA_TASKS_TOKEN})+'\\n',{mode:0o600});
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(m.id===undefined)return;
 let result={data:[],apps:[],marketplaces:[],nextCursor:null};
 if(m.method==='thread/start')result={thread:{id:'fixture-thread'}};
 if(m.method==='turn/start')result={turn:{id:'fixture-turn'}};
 send({id:m.id,result});
 if(m.method==='turn/start')setImmediate(()=>{
  send({method:'item/completed',params:{threadId:'fixture-thread',turnId:'fixture-turn',item:{id:'reply',type:'agentMessage',text:'Normal chat works.'}}});
  send({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:'fixture-turn',status:'completed'}}});
 });
});
`,{mode:0o700});
  fs.mkdirSync(path.join(dir,'codex'));
  fs.writeFileSync(path.join(dir,'config.yaml'),`default_workspace: ${dir}\nrepos: {}\n`);
  const child = spawn(process.execPath,[path.join(root,'apps/server/dist/index.js')],{
    cwd:root,env:{...process.env,LUMA_ROOT_DIR:dir,LUMA_DATA_DIR:path.join(dir,'data'),CODEX_HOME:path.join(dir,'codex'),
      CURSOR_CONFIG_DIR:path.join(dir,'cursor'),CLAUDE_CONFIG_DIR:path.join(dir,'claude'),CODEX_PATH:cli,
      CLAUDE_CODE_EXECUTABLE:cli,CURSOR_PATH:cli,HOST:'127.0.0.1',API_PORT:'0',PASSWORD:'fixture-only',
      JWT_SECRET:'fixture-signing-secret',LUMA_DESKTOP:'0',RUN_MEMORY_RESERVE_MB:'0',LUMA_TASKS_TOKEN:'legacy-token'},
    stdio:['ignore','pipe','pipe'],
  });
  let output='';child.stdout.on('data',data=>{output=(output+data).slice(-15000)});child.stderr.on('data',data=>{output=(output+data).slice(-15000)});
  t.after(async()=>{if(child.exitCode===null){const closed=once(child,'close');child.kill('SIGTERM');await closed;}});
  let origin;
  for(let i=0;i<100;i++){
    const match=output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
    if(match){origin=match[1];break;}
    if(child.exitCode!==null)throw Error('Fixture failed: '+output);
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(origin,'backend is ready: '+output);
  let token;
  const api=async(route,method='GET',body)=>{
    const response=await fetch(origin+route,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(5000)});
    assert.equal(response.status,200,route);const value=await response.json();assert.equal(value.ok,true);return value.data;
  };
  token=(await api('/api/auth/login','POST',{password:'fixture-only'})).token;
  const {project}=await api('/api/projects','POST',{name:'Fixture',instructions:'Keep project memory',allowAgentMemory:true});
  for(const route of ['/api/orchestrator/config','/api/notifications','/api/sync/status','/api/projects/'+project.id+'/tasks','/api/projects/'+project.id+'/backlog']){
    const response=await fetch(origin+route,{headers:{authorization:'Bearer '+token}});
    assert.equal(response.status,404,route+' is removed');
  }
  assert.equal((await fetch(origin+'/api/mcp/tasks',{method:'POST',headers:{authorization:'Bearer '+token}})).status,404);
  assert.equal((await fetch(origin+'/api/projects/'+project.id+'/tasks',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({title:'Retired'})})).status,404);
  await api('/api/messages/send','POST',{clientMessageId:'fixture-message',text:'Normal chat works.',projectId:project.id,
    workspace:dir,runner:'codex',model:'fixture',reasoningEffort:'low',sandbox:'workspace-write',approvalPolicy:'never',planMode:false,askMode:false,attachments:[],skills:[],agents:[]});
  let run;
  for(let i=0;i<100;i++){
    run=(await api('/api/runs')).runs[0];
    if(run?.status==='completed')break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(run?.status,'completed');
  const calls=fs.readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert(calls.some(call=>call.args.some(arg=>arg.includes('luma-memory'))),'project memory MCP remains connected');
  assert(calls.every(call=>!call.args.some(arg=>arg.includes('luma-tasks'))&&!call.taskToken),'removed task tools and credentials are not issued');
  assert.equal((await api('/api/health')).capacity.activeRuns,0);
  assert.equal((await api('/api/projects')).projects.length,1);
});
