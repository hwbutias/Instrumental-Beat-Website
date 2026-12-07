'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');
const config = require('./config');
const db = require('./db');
const { createApp } = require('./app');

const app = createApp();
app.listen(config.port, () => {
  console.log(`Beat store running at ${config.baseUrl} (port ${config.port})`);
  if (!config.stripeSecretKey) console.warn('Stripe is not configured: checkout uses the DEMO payment page (no real payments).');

  // Optionally fill an empty store with the demo catalog, in the background so the
  // health check passes while ffmpeg works.
  const empty = db.get().prepare('SELECT COUNT(*) AS n FROM beats').get().n === 0;
  if (config.seedDemo && empty) {
    console.log('SEED_DEMO=true and the store is empty: generating the demo catalog in the background...');
    spawn(process.execPath, ['--no-warnings=ExperimentalWarning', path.join(__dirname, '..', 'scripts', 'seed.js')], { stdio: 'inherit' })
      .on('exit', (code) => console.log(`Demo seed finished (exit ${code}).`));
  }
});
