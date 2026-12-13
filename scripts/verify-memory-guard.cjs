const fs = require('node:fs');
const path = require('node:path');

// Verify the actual entrypoint and call sites, not just the presence of an
// unused module. This also runs without npm dependencies from the boot hook.
function verifyMemoryGuard(root = path.resolve(__dirname, '..')) {
  const read = name => fs.readFileSync(path.join(root, 'apps/server/dist', name), 'utf8');
  const index = read('index.js');
  const rpc = read('native-rpc.js');
  const checks = [
    [index, /import\s*\{\s*RunCapacity\s*\}\s*from\s*["']\.\/run-capacity\.js["']/, 'entrypoint imports admission guard'],
    [index, /return runCapacity\.status\(this\.activeRuns\.size\)\.canStart/, 'run admission uses memory policy'],
    [index, /runCapacity\.reserveStart\(\)/, 'startup reservations'],
    [index, /minimumMemoryReserveMb[^;]*768/, 'production reserve floor'],
    [index, /memoryGuard:\s*\{\s*version:\s*1/, 'health contract'],
    [rpc, /import\s*\{\s*makeRpcFair\s*\}\s*from\s*["']\.\/fair-rpc\.js["']/, 'RPC imports backpressure'],
    [rpc, /makeRpcFair\(this\)/, 'RPC enables backpressure'],
    [read('run-capacity.js'), /deployment-drain\.json/, 'deployment admission lease'],
    [read('run-capacity.js'), /metrics-unavailable/, 'fail closed on missing metrics'],
    [read('fair-rpc.js'), /stream\.pause\(\)/, 'stream backpressure'],
  ];
  for (const [source, pattern, label] of checks) {
    if (!pattern.test(source)) throw new Error(`Memory guard verification failed: ${label}. Refusing deployment.`);
  }
  return true;
}
module.exports = { verifyMemoryGuard };
if (require.main === module) {
  try { verifyMemoryGuard(process.argv[2]); console.log('Memory guard v1: compiled admission, reservations and streaming verified.'); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
