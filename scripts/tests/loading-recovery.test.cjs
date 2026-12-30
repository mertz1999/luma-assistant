const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const root = path.resolve(__dirname, '../..');

test('compressed chat reads, lightweight run status, live SSE and restart history', { timeout: 45000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-loading-'));
  const cli = path.join(directory, 'fixture-cli.cjs');
  fs.writeFileSync(cli, `#!/usr/bin/env node
if(!process.argv.includes('app-server')){console.log('{}');process.exit(0);}
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(m.id===undefined)return;
 let result={data:[],apps:[],marketplaces:[],nextCursor:null};
 if(m.method==='thread/start')result={thread:{id:'loading-fixture-thread'}};
 if(m.method==='turn/start')result={turn:{id:'loading-fixture-turn'}};
 send({id:m.id,result});
 if(m.method==='turn/start')setImmediate(()=>{
  process.stderr.write('Fixture diagnostic for on-demand logs\\n');
  send({method:'item/completed',params:{threadId:'loading-fixture-thread',turnId:'loading-fixture-turn',item:{id:'tool',type:'commandExecution',command:'fixture test',status:'completed',aggregatedOutput:'Detailed tool history. '.repeat(5000),exitCode:0}}});
  send({method:'item/completed',params:{threadId:'loading-fixture-thread',turnId:'loading-fixture-turn',item:{id:'reply',type:'agentMessage',text:'Your history is preserved.'}}});
  send({method:'turn/completed',params:{threadId:'loading-fixture-thread',turn:{id:'loading-fixture-turn',status:'completed'}}});
 });
});
`, { mode: 0o700 });
  fs.mkdirSync(path.join(directory, 'codex'));
  fs.writeFileSync(path.join(directory, 'config.yaml'), `default_workspace: ${directory}\nrepos: {}\n`);
  let child, origin, token;
  async function stop() {
    if (child && child.exitCode === null) { const closed = once(child, 'close'); child.kill('SIGTERM'); await closed; }
  }
  t.after(async () => { await stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  async function start() {
    token = undefined;
    child = spawn(process.execPath, [path.join(root, 'apps/server/dist/index.js')], {
      cwd: root, env: { ...process.env, LUMA_ROOT_DIR: directory, LUMA_DATA_DIR: path.join(directory, 'data'),
        CODEX_HOME: path.join(directory, 'codex'), CURSOR_CONFIG_DIR: path.join(directory, 'cursor'),
        CLAUDE_CONFIG_DIR: path.join(directory, 'claude'), CODEX_PATH: cli, CLAUDE_CODE_EXECUTABLE: cli,
        CURSOR_PATH: cli, HOST: '127.0.0.1', API_PORT: '0', PASSWORD: 'fixture-only',
        JWT_SECRET: 'fixture-signing-secret', LUMA_DESKTOP: '0', RUN_MEMORY_RESERVE_MB: '0', MAX_CONCURRENT_RUNS: '4' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', value => { output = (output + value).slice(-15000); });
    child.stderr.on('data', value => { output = (output + value).slice(-15000); });
    origin = undefined;
    for (let i = 0; i < 100; i++) {
      const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { origin = match[1]; break; }
      if (child.exitCode !== null) throw Error(output);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(origin, output);
    token = (await api('/api/auth/login', 'POST', { password: 'fixture-only' })).token;
  }
  const headers = () => ({ 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) });
  async function api(route, method = 'GET', body) {
    const response = await fetch(origin + route, { method, headers: headers(),
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200, route);
    const result = await response.json(); assert.equal(result.ok, true); return result.data;
  }
  await start();
  await api('/api/messages/send', 'POST', { clientMessageId: 'fixture-message', text: 'Keep this conversation.',
    workspace: directory, runner: 'codex', model: 'fixture', reasoningEffort: 'low',
    sandbox: 'workspace-write', approvalPolicy: 'never', planMode: false, askMode: false, attachments: [], skills: [], agents: [] });
  let run;
  for (let i = 0; i < 100; i++) {
    run = (await api('/api/runs')).runs[0];
    if (run?.status === 'completed') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(run?.status, 'completed');
  const full = await api('/api/runs/' + run.id);
  const summary = await api('/api/runs/' + run.id + '?events=none');
  const diagnostics = await api('/api/runs/' + run.id + '?events=stderr');
  assert(full.run.events.length > 0);
  assert.deepEqual(summary.run.events, []);
  assert.deepEqual(summary.run.config, full.run.config);
  assert(JSON.stringify(summary).length < JSON.stringify(full).length / 5);
  assert(diagnostics.run.events.length > 0);
  assert(diagnostics.run.events.every(event => event.source === 'stderr'));
  const route = '/api/sessions/' + encodeURIComponent(run.sessionId) + '/messages';
  const response = await fetch(origin + route, { headers: { ...headers(), 'Accept-Encoding': 'gzip' } });
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  assert.match(response.headers.get('vary'), /Accept-Encoding/i);
  const messages = (await response.json()).data.messages;
  assert(messages.some(message => message.text === 'Keep this conversation.'));
  assert(messages.some(message => message.text === 'Your history is preserved.'));
  const streamController = new AbortController();
  const stream = await fetch(origin + '/api/events?token=' + encodeURIComponent(token), {
    headers: { 'Accept-Encoding': 'gzip' }, signal: streamController.signal,
  });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('content-encoding'), null, 'SSE must never be compressed/buffered');
  assert.match(new TextDecoder().decode((await stream.body.getReader().read()).value), /heartbeat/);
  streamController.abort();
  assert.equal((await api('/api/health')).memoryGuard.version, 1);
  assert.equal((await api('/api/health')).capacity.maxConcurrentRuns, 4);
  await stop();
  await start();
  assert.deepEqual((await api(route)).messages.map(message => [message.id, message.text]), messages.map(message => [message.id, message.text]));
  assert.equal((await api('/api/runs/' + run.id + '?events=none')).run.status, 'completed');
});
