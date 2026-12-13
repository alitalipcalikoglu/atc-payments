// PM2 process file for this service. CommonJS on purpose: PM2 loads config files with require().
//   pm2 start ecosystem.config.cjs
//   pm2 save && pm2 startup     # persist across reboots
// Environment comes from ./.env via Node's --env-file, so secrets never sit in this file.
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'atc-payments',
      cwd: __dirname,
      script: 'src/index.js',
      node_args: ['--disable-warning=ExperimentalWarning', `--env-file=${path.join(__dirname, '.env')}`],
      exec_mode: 'fork',
      instances: 1,             // one process per SQLite file
      autorestart: true,
      exp_backoff_restart_delay: 200,
      max_restarts: 20,
      max_memory_restart: '300M',
      wait_ready: true,         // process.send('ready') after listen()
      listen_timeout: 10000,
      // SIGTERM: timers stop → HTTP drains → outbox delivery finishes → audit drain → close. Must exceed the service's own
      // force-exit (Config.forceExitMs = reconciliation budget 25 000 + 2 × STRIPE_TIMEOUT_MS + WEBHOOK_OUT_TIMEOUT_MS
      // + AUDIT_DRAIN_MS + 5000 margin = 25 000 + 40 000 + 10 000 + 5 000 + 5 000 = 85 000 ms with the default .env).
      kill_timeout: 90000,
      merge_logs: true,
      env: { NODE_ENV: 'production' },
    },
  ],
};
