// Never delete PM2 apps or kill ports. An acknowledged admission lease makes
// the idle check atomic with respect to new API, outbox and scheduled starts.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const root = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(root, '.env'), quiet: true });
const dataDir = process.env.LUMA_DATA_DIR || path.join(root, 'data');
const leasePath = path.join(dataDir, 'deployment-drain.json');
const owner = randomUUID();
const releaseIndex = process.argv.indexOf('--release');
const release = releaseIndex >= 0 ? process.argv[releaseIndex + 1] : undefined;
if (releaseIndex >= 0 && (!release || !fs.existsSync(release))) throw new Error('Release archive is missing.');
const origin = `http://127.0.0.1:${process.env.API_PORT || 9001}`;
let token, leased = false, heartbeat;
const headers = () => ({ 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) });
async function api(route, method = 'GET', body) {
  const response = await fetch(origin + route, { method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`Deployment preflight ${route}: HTTP ${response.status}`);
  return result.data;
}
function command(bin, args) {
  const result = spawnSync(bin, args, { cwd: root, env: process.env, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${bin} ${args.join(' ')} failed; services were not stopped by this script.`);
}
function renew() {
  const temp = `${leasePath}.${owner}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ owner, expiresAt: Date.now() + 60 * 60_000 }), { mode: 0o600 });
  fs.renameSync(temp, leasePath);
}
async function main() {
  // A responding but unguarded server must first receive the owner live upgrade.
  // Connection refusal permits initial installation only if PM2 has no backend.
  let live = false;
  try { await fetch(origin + '/api/health', { signal: AbortSignal.timeout(3000) }); live = true; }
  catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED') throw error;
    const pm2 = require('pm2');
    const apps = await new Promise((resolve, reject) => pm2.list((error, list) => error ? reject(error) : resolve(list)));
    pm2.disconnect();
    if (apps.some(app => app.name === 'luma-assistant-server' && app.pid > 0)) throw new Error('Backend exists but is unresponsive; refusing to interrupt it.');
  }
  fs.mkdirSync(dataDir, { recursive: true });
  function acquire() {
    try {
      fs.writeFileSync(leasePath, JSON.stringify({ owner, expiresAt: Date.now() + 60 * 60_000 }), { flag: 'wx', mode: 0o600 });
      leased = true;
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('A deployment lease already exists. If expired, verify no deployment is running before removing it.');
      throw error;
    }
  }
  if (live) {
    if (process.env.PASSWORD || process.env.APP_PASSWORD) token = (await api('/api/auth/login', 'POST', { password: process.env.PASSWORD || process.env.APP_PASSWORD })).token;
    acquire();
    const health = await api('/api/health');
    if (health.capacity?.reason !== 'deployment') throw new Error('Backend did not acknowledge deployment admission guard; refusing restart.');
    if (health.capacity.activeRuns !== 0) throw new Error(`${health.capacity.activeRuns} active chat(s). Deployment deferred; tasks keep running. Retry after they finish.`);
  } else { acquire(); }
  if (process.argv.includes('--check')) {
    console.log('Deployment preflight passed; no services changed.');
    return;
  }
  heartbeat = setInterval(renew, 30_000);
  // Apply a trusted, locally built release only after admission is paused and
  // every chat is idle. Keep the old web assets until the new backend is healthy.
  if (release) command('tar', ['xzf', path.resolve(release), '--exclude=apps/web/dist', '-C', root]);
  if (!process.argv.includes('--prebuilt')) {
    command('make', ['ensure-mcps']);
    command('npm', ['run', 'build']);
  } else if (!fs.existsSync(path.join(root, 'apps/web/dist/index.html'))) {
    throw new Error('Prebuilt web release is missing.');
  }
  require('./verify-memory-guard.cjs').verifyMemoryGuard(root);
  command('npm', ['run', 'migrate']);
  if (live) {
    renew();
    const h = await api('/api/health');
    if (h.capacity?.reason !== 'deployment' || h.capacity.activeRuns !== 0) throw new Error('Admission lease lost or tasks became active; refusing restart.');
  }
  process.env.NODE_ENV = 'production';
  command(process.execPath, [path.join(root, 'node_modules/pm2/bin/pm2'), 'startOrReload', 'scripts/pm2/ecosystem.config.cjs', '--update-env']);
  let healthy = false;
  for (let i = 0; i < 40; i++) {
    try { const h = await api('/api/health'); if (h.memoryGuard?.version === 1 && h.capacity?.reserveMemoryMb >= 768 && h.capacity.reason === 'deployment') { healthy = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!healthy) throw new Error('Post-deploy health contract failed; check server logs.');
  if (release) command('tar', ['xzf', path.resolve(release), '-C', root, 'apps/web/dist']);
  command(process.execPath, [path.join(root, 'node_modules/pm2/bin/pm2'), 'save']);
  console.log('Deployment healthy. Memory guard verified; queued work can resume.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(async () => {
  clearInterval(heartbeat);
  if (leased) { try { if (JSON.parse(fs.readFileSync(leasePath, 'utf8')).owner === owner) fs.unlinkSync(leasePath); } catch {} }
  if (token) await api('/api/auth/logout', 'POST').catch(() => {});
});
