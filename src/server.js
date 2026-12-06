'use strict';
const config = require('./config');
const { createApp } = require('./app');

const app = createApp();
app.listen(config.port, () => {
  console.log(`Beat store running at ${config.baseUrl} (port ${config.port})`);
  if (!config.stripeSecretKey) console.log('Stripe is not configured: checkout uses the demo payment page.');
});
