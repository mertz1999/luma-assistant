import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExtensionService, cachedPluginRoots, parsePlugins, parseApps } from "../src/extensions.js";
import { NativeRpc } from "../src/native-rpc.js";
import { codexInput, normalizeNativeItem, runCodexApp } from "../src/codex-app-run.js";
import { NativeRequests, nativeRequests } from "../src/native-requests.js";
import { handleClaudeControl } from "../src/claude-control.js";

test("CLI plugin catalogs accept both providers and preserve disabled installations", () => {
  const codex = parsePlugins({ installed: [{ pluginId: "x@test", name: "x", installed: true, enabled: false, marketplaceName: "test" }], available: [{ pluginId: "y@test", installed: false }] }, "codex");
  assert.equal(codex.length, 2); assert.equal(codex[0].id, "x@test"); assert.equal(codex[0].enabled, false); assert.equal(codex[1].installed, false);
  assert.equal(parsePlugins([{ id: "z@test", enabled: true, scope: "project" }], "claude")[0].scope, "project");
});

test("only the enabled installed version contributes cached plugin skill roots", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "luma-plugin-test-"));
  try {
    const directory = path.join(root, "plugins/cache/test/x/1.0");
    fs.mkdirSync(path.join(directory, ".codex-plugin"), { recursive: true }); fs.mkdirSync(path.join(directory, "skills"));
    fs.writeFileSync(path.join(directory, ".codex-plugin/plugin.json"), JSON.stringify({ skills: "./skills" }));
    const plugin = { pluginId: "x@test", name: "x", marketplaceName: "test", version: "1.0", enabled: true, installed: true, source: { source: "remote" } };
    assert.equal(cachedPluginRoots({ installed: [plugin] }, root).length, 1);
    const snapshot = { marketplaces: [{ name: "test", plugins: [{ ...plugin,
      pluginId: undefined, marketplaceName: undefined, id: "x@test", source: { type: "remote" },
    }] }] };
    assert.equal(cachedPluginRoots(snapshot, root)[0]?.pluginId, "x@test");
    for (const overrides of [{ enabled: false }, { installed: false }, { version: "2.0" }, { name: "../x" }]) assert.deepEqual(cachedPluginRoots({ installed: [{ ...plugin, ...overrides }] }, root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("app availability distinguishes connected, disabled, and pending connections", () => {
  const apps = parseApps([{ name: "pending", status: "pending" }, { name: "ready", status: "connected" }, { name: "off", status: "disabled" }], "claude");
  assert.deepEqual(apps.map(a => [a.enabled, a.callable]), [[true, false], [true, true], [false, false]]);
  assert.equal(parseApps({ data: [{ id: "app", name: "App", isAccessible: false, isEnabled: true }] }, "codex")[0].callable, false);
  const configured = parseApps([{ name: "on-demand", status: "configured" }], "codex")[0];
  assert.equal(configured.enabled, true); assert.equal(configured.callable, undefined);
});

test("native input preserves skill paths, app identity, and attachments", () => {
  const selections: any[] = [{ name: "test:skill", path: "/test/SKILL.md" }, { name: "App", path: "app://app-id" }];
  const input = codexInput("Do it", selections, ["/image.png"]);
  assert.equal(input[1].type, "skill"); assert.equal(input[1].path, "/test/SKILL.md");
  assert.deepEqual(input[2], { type: "mention", name: "App", path: "app://app-id" });
  assert.equal(input[3].type, "localImage"); assert.equal(input[0].text, "Do it");
  assert.equal(normalizeNativeItem({ type: "commandExecution", id: "1", status: "inProgress", aggregatedOutput: "ok", exitCode: 0 })?.aggregated_output, "ok");
});

test("requests can be answered once and are removed when their run stops", () => {
  const requests = new NativeRequests(); let received: unknown;
  requests.add("run", "Question", "", [], (accept, answers) => { received = [accept, answers]; });
  const id = requests.list()[0].id;
  assert.equal(requests.answer(id, true, { answer: ["yes"] }), true);
  assert.deepEqual(received, [true, { answer: ["yes"] }]); assert.equal(requests.answer(id, true, {}), false);
  requests.add("run", "Question", "", [], () => {}); requests.removeRun("run"); assert.deepEqual(requests.list(), []);
});

test("Claude questions return SDK permission envelopes with user answers", () => {
  let response: any;
  handleClaudeControl("test-run", { request_id: "req", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] } } }, value => { response = value; });
  const pending = nativeRequests.list().find(r => r.runId === "test-run")!;
  nativeRequests.answer(pending.id, true, { "Which?": ["A"] });
  assert.equal(response.response.request_id, "req"); assert.equal(response.response.response.updatedInput.answers["Which?"], "A");
});

test("metadata discovery is single-flight, paginated, scoped, and sends no user turn", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luma-native-test-"));
  const log = path.join(temp, "calls"); const cli = path.join(temp, "cli.cjs");
  fs.writeFileSync(cli, `const fs=require('fs');const a=process.argv.slice(2);const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
if(a[0]==='plugin'){send({installed:[{pluginId:'x@test',name:'x',enabled:true,installed:true}]});process.exit(0);}
require('readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);fs.appendFileSync(${JSON.stringify(log)},m.method+'\\n');
if(!m.id)return;let result={};if(m.method==='skills/list')result={data:[{skills:[{name:'skill',path:'/test/SKILL.md',enabled:true,scope:'user'}]}]};
if(m.method==='plugin/installed')result={marketplaces:[{name:'test',plugins:[{id:'x@test',name:'x',enabled:true,installed:true}]}]};
if(m.method==='app/installed')result={apps:[{id:'a',runtimeName:'A',enabled:true,callable:true}]};
if(m.method==='app/list')result=m.params.cursor?{data:[{id:'b',name:'B',isEnabled:true,isAccessible:false}]}:{data:[{id:'a',name:'A',isEnabled:true,isAccessible:true}],nextCursor:'next'};
if(m.method==='mcpServerStatus/list')result={data:[]};send({id:m.id,result});});`);
  try {
    const service = new ExtensionService({ host: "cloud", cacheFile: path.join(temp, "cache.json"), profile: () => temp, command: (_r, workspace, args) => ({ executable: process.execPath, args: [cli, ...args], cwd: workspace, env: process.env }) });
    const first = service.get("codex", temp); assert.equal(first instanceof Promise, true);
    const [a, b] = await Promise.all([first, service.get("codex", temp)]);
    assert.equal(a, b); assert.equal(a.apps.length, 1); assert.equal(a.skills.length, 1); assert.equal(a.plugins[0].id, "x@test");
    const calls = fs.readFileSync(log, "utf8");
    assert.equal(calls.includes("thread/start"), false);
    assert.equal(calls.includes("app/list"), false);
    assert.equal((await service.get("codex", temp)).updatedAt, a.updatedAt);
    assert.deepEqual(a.errors, []);
    assert.equal((await service.get("codex", temp, true)).apps.length, 2);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test("an unreachable Codex app directory preserves installed extensions during refresh", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luma-offline-extensions-"));
  const cli = path.join(temp, "cli.cjs");
  fs.writeFileSync(cli, `if(process.argv[2]==='mcp'){
    console.log(JSON.stringify([{name:'configured-tool',enabled:true,auth_status:'unsupported'}]));
    process.exit(0);
  }
  require('readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line);
    if(!id)return;
    if(method==='app/list'||method==='app/installed'&&params.forceRefresh||method==='mcpServerStatus/list'){
      console.log(JSON.stringify({id,error:{message:'Remote catalog unavailable'}}));return;
    }
    const results={
      'plugin/installed':{marketplaces:[{name:'test',plugins:[{id:'x@test',name:'x',installed:true,enabled:true}]}]},
      'app/installed':{apps:[{id:'a',runtimeName:'A',enabled:true,callable:true}]},
      'skills/list':{data:[{skills:[{name:'skill',path:'/test/SKILL.md',enabled:true}]}]},
    };
    console.log(JSON.stringify({id,result:results[method]||{}}));
  });`);
  try {
    const service = new ExtensionService({ host: "desktop", cacheFile: path.join(temp, "cache.json"), profile: () => temp,
      command: (_runner, workspace, args) => ({ executable: process.execPath, args: [cli, ...args], cwd: workspace, env: process.env }),
    });
    const catalog = await service.get("codex", temp, true);
    assert.deepEqual(catalog.skills.map(item => item.name), ["skill"]);
    assert.deepEqual(catalog.plugins.map(item => item.id), ["x@test"]);
    assert.deepEqual(catalog.apps.map(item => item.name), ["configured-tool", "A"]);
    assert.deepEqual(catalog.errors, []);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test("Codex App Server resumes the same chat and completes through native events", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luma-native-run-")); const cli = path.join(temp, "cli.cjs");
  fs.writeFileSync(cli, `const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');require('readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.id)return;let result={};if(m.method==='thread/resume'){if(m.params.threadId!=='same-chat')process.exit(4);result={thread:{id:'same-chat'}};}if(m.method==='turn/start')result={turn:{id:'same-turn'}};send({id:m.id,result});if(m.method==='turn/start')setTimeout(()=>{send({method:'item/completed',params:{threadId:'same-chat',turnId:'same-turn',item:{type:'agentMessage',id:'answer',text:'Done'}}});send({method:'turn/completed',params:{threadId:'same-chat',turn:{id:'same-turn',status:'completed'}}});},10);});`);
  const rpc = new NativeRpc({ executable: process.execPath, args: [cli], cwd: temp, env: process.env }); const events: any[] = [];
  try {
    const closed = new Promise(resolve => rpc.child.once("close", resolve));
    await runCodexApp(rpc, "test-run", { workspace: temp, model: "test", sessionId: "same-chat", approvalPolicy: "never", sandbox: "read-only", reasoningEffort: "medium" } as any, "Hi", [], [], e => events.push(e));
    await closed;
    assert.equal(events[0].thread_id, "same-chat"); assert.equal(events[1].item.type, "agent_message"); assert.equal(events.at(-1).type, "turn.completed");
  } finally { rpc.close(); fs.rmSync(temp, { recursive: true, force: true }); }
});

test("native transport closes after a CLI exits even when a background child retains its pipes", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "luma-native-drain-")); const cli = path.join(temp, "cli.cjs");
  fs.writeFileSync(cli, `require('readline').createInterface({input:process.stdin}).once('line',line=>{const m=JSON.parse(line);const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:['ignore',1,2]});c.unref();process.stdout.write(JSON.stringify({id:m.id,result:{pid:c.pid}})+'\\n',()=>process.exit(0));});`);
  const rpc = new NativeRpc({ executable: process.execPath, args: [cli], cwd: temp, env: process.env }); let pid: number | undefined;
  try {
    const closed = new Promise<void>(resolve => rpc.child.once("close", () => resolve()));
    const result = await rpc.request("initialize"); pid = result.pid;
    let timeout: NodeJS.Timeout;
    try { await Promise.race([closed, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Inherited pipes prevented closure")), 3000); })]); }
    finally { clearTimeout(timeout!); }
    assert.equal(rpc.child.exitCode, 0);
  } finally { if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} } rpc.close(); fs.rmSync(temp, { recursive: true, force: true }); }
});
