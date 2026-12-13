const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const ts = require('typescript');
const { verifyMemoryGuard } = require('../verify-memory-guard.cjs');
const root = path.resolve(__dirname, '../..');

test('release verifier rejects removal of wired admission or stream protection', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dist = path.join(dir, 'apps/server/dist');
  fs.mkdirSync(dist, { recursive: true });
  for (const name of ['index', 'native-rpc', 'run-capacity', 'fair-rpc']) {
    const source = fs.readFileSync(path.join(root, `apps/server/src/${name}.ts`), 'utf8');
    fs.writeFileSync(path.join(dist, name + '.js'), ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }));
  }
  assert.equal(verifyMemoryGuard(dir), true);
  for (const [name, before, after] of [
    ['index', 'return runCapacity.status(this.activeRuns.size).canStart', 'return this.activeRuns.size < 4'],
    ['native-rpc', 'makeRpcFair(this)', 'void this'],
  ]) {
    const file = path.join(dist, name + '.js');
    const original = fs.readFileSync(file, 'utf8');
    assert.ok(original.includes(before));
    fs.writeFileSync(file, original.replace(before, after));
    assert.throws(() => verifyMemoryGuard(dir), /Refusing deployment/);
    fs.writeFileSync(file, original);
  }
});

test('deployment refuses to touch services while chats are active and releases its lease', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-deploy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules/dotenv'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/dotenv/index.js'), 'exports.config=()=>({});');
  fs.copyFileSync(path.join(root, 'scripts/deploy-safe.cjs'), path.join(dir, 'scripts/deploy-safe.cjs'));
  const lease = path.join(dir, 'data/deployment-drain.json');
  let acknowledged = false;
  const server = http.createServer((req, res) => {
    const draining = fs.existsSync(lease);
    acknowledged ||= draining;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, data: { capacity: { activeRuns: 2, reason: draining ? 'deployment' : null } } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const child = spawn(process.execPath, [path.join(dir, 'scripts/deploy-safe.cjs')], {
    env: { ...process.env, API_PORT: String(server.address().port), LUMA_DATA_DIR: path.join(dir, 'data'), PASSWORD: '', APP_PASSWORD: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', b => output += b);
  child.stderr.on('data', b => output += b);
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.match(output, /2 active chat\(s\).*tasks keep running/);
  assert.equal(acknowledged, true);
  assert.equal(fs.existsSync(lease), false);
  assert.equal(server.listening, true);
});
