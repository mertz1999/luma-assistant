const fs = require('node:fs');
const path = require('node:path');
const roots = { server: '../apps/server/dist', shared: '../packages/shared/dist' };
const target = roots[process.argv[2]];
if (!target) throw new Error('Expected a server or shared build target.');
fs.rmSync(path.resolve(__dirname, target), { recursive: true, force: true });
