'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile) && !process.env.SKIP_DOTENV) process.loadEnvFile(envFile);

const env = process.env;
const isProd = env.NODE_ENV === 'production';

function int(v, d) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
}

const config = {
  isProd,
  port: int(env.PORT, 3000),
  baseUrl: (env.BASE_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${int(env.PORT, 3000)}`).replace(/\/$/, ''),
  allowDemoPayments: env.ALLOW_DEMO_PAYMENTS === 'true',
  seedDemo: env.SEED_DEMO === 'true',
  sessionSecret: env.SESSION_SECRET || '',
  adminEmail: env.ADMIN_EMAIL || '',
  adminPassword: env.ADMIN_PASSWORD || '',
  siteName: env.SITE_NAME || 'Night Owl Beats',
  currency: (env.CURRENCY || 'usd').toLowerCase(),
  stripeSecretKey: env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
  smtp: {
    host: env.SMTP_HOST || '',
    port: int(env.SMTP_PORT, 587),
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
  },
  mailFrom: env.MAIL_FROM || 'no-reply@example.com',
  contactTo: env.CONTACT_TO || env.ADMIN_EMAIL || '',
  downloadLinkDays: int(env.DOWNLOAD_LINK_DAYS, 30),
  downloadMaxCount: int(env.DOWNLOAD_MAX_COUNT, 10),
  dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data')),
};

if (!config.sessionSecret) {
  if (isProd) throw new Error('SESSION_SECRET must be set in production.');
  config.sessionSecret = crypto.randomBytes(32).toString('hex');
}
if (isProd && !config.stripeSecretKey && !config.allowDemoPayments) {
  throw new Error('STRIPE_SECRET_KEY must be set in production. To preview the site with fake payments, set ALLOW_DEMO_PAYMENTS=true.');
}

config.paths = {
  db: path.join(config.dataDir, 'store.db'),
  media: path.join(config.dataDir, 'media'), // public: previews + artwork
  private: path.join(config.dataDir, 'private'), // never served directly: masters, stems
  tmp: path.join(config.dataDir, 'tmp'),
  outbox: path.join(config.dataDir, 'outbox'),
};
for (const p of Object.values(config.paths)) {
  if (p !== config.paths.db) fs.mkdirSync(p, { recursive: true });
}
fs.mkdirSync(config.dataDir, { recursive: true });

module.exports = config;
