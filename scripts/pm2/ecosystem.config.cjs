const path = require('node:path');
const dotenv = require('dotenv');

const root = path.resolve(__dirname, '..', '..');
require('../verify-memory-guard.cjs').verifyMemoryGuard(root);
dotenv.config({ path: path.join(root, '.env') });

const apiPort = String(process.env.API_PORT || '9001');
const webPort = String(process.env.WEB_PORT || '5175');
const telegramMcpPort = String(process.env.TELEGRAM_MCP_PORT || '9013');
const imageMcpPort = String(process.env.IMAGE_MCP_PORT || '9015');
const host = process.env.HOST || '0.0.0.0';

const apps = [
  {
    name: 'luma-assistant-server',
    cwd: root,
    // Supervise the actual backend, not an npm wrapper, so RSS limits apply.
    script: path.join(root, 'apps/server/dist/index.js'),
    interpreter: 'node',
    node_args: `--max-old-space-size=${process.env.SERVER_HEAP_MB || 1024}`,
    max_memory_restart: process.env.SERVER_MAX_MEMORY || '1536M',
    kill_timeout: 15000,
    exp_backoff_restart_delay: 1000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      API_PORT: apiPort,
      WEB_PORT: webPort,
      HOST: host,
    },
    autorestart: true,
    max_restarts: 10,
    restart_delay: 1500,
    time: true,
    out_file: path.join(root, 'data', 'logs', 'server.out.log'),
    error_file: path.join(root, 'data', 'logs', 'server.err.log'),
  },
  {
    name: 'luma-assistant-web',
    cwd: root,
    script: 'npm',
    args: `run preview -w @luma/web -- --host 0.0.0.0 --port ${webPort}`,
    env: {
      ...process.env,
      NODE_ENV: 'production',
    },
    autorestart: true,
    max_restarts: 10,
    restart_delay: 1500,
    time: true,
    out_file: path.join(root, 'data', 'logs', 'web.out.log'),
    error_file: path.join(root, 'data', 'logs', 'web.err.log'),
  },
  {
    name: 'luma-telegram-mcp',
    cwd: root,
    script: path.join(root, 'apps/telegram-mcp/dist/index.js'),
    args: [],
    interpreter: 'node',
    node_args: `--max-old-space-size=${process.env.MCP_HEAP_MB || 384}`,
    max_memory_restart: process.env.MCP_MAX_MEMORY || '768M',
    kill_timeout: 150000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      TELEGRAM_MCP_PORT: telegramMcpPort,
    },
    autorestart: true,
    max_restarts: 10,
    restart_delay: 1500,
    time: true,
    out_file: path.join(root, 'data', 'logs', 'telegram-mcp.out.log'),
    error_file: path.join(root, 'data', 'logs', 'telegram-mcp.err.log'),
  },
  {
    name: 'luma-image-mcp',
    cwd: root,
    script: path.join(root, 'apps/image-mcp/dist/index.js'),
    args: [],
    interpreter: 'node',
    node_args: `--max-old-space-size=${process.env.MCP_HEAP_MB || 384}`,
    max_memory_restart: process.env.MCP_MAX_MEMORY || '768M',
    kill_timeout: 150000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      IMAGE_MCP_PORT: imageMcpPort,
    },
    autorestart: true,
    max_restarts: 10,
    restart_delay: 1500,
    time: true,
    out_file: path.join(root, 'data', 'logs', 'image-mcp.out.log'),
    error_file: path.join(root, 'data', 'logs', 'image-mcp.err.log'),
  },
];

module.exports = { apps };
