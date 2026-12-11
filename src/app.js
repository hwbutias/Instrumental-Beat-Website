'use strict';
const path = require('node:path');
const express = require('express');
const config = require('./config');
const db = require('./db');
const auth = require('./lib/auth');
const security = require('./lib/security');
const util = require('./lib/util');
const payments = require('./lib/payments');

function createApp() {
  db.get();
  auth.ensureAdmin();

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(security.forceHttps);
  app.use(security.headers);

  // Static assets. Previews and artwork are public; masters/stems live in data/private and are never served here.
  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: config.isProd ? '7d' : 0 }));
  app.use('/media', express.static(config.paths.media, { maxAge: '30d', immutable: true, index: false, dotfiles: 'deny' }));

  // Stripe needs the raw body to verify signatures, so this sits before the body parsers.
  app.post('/webhooks/stripe', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    try {
      await payments.handleWebhook(req.body, req.headers['stripe-signature']);
      res.json({ received: true });
    } catch (e) {
      console.error('[stripe webhook]', e.message);
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Webhook handler failed' });
    }
  });

  app.use(express.urlencoded({ extended: false, limit: '200kb' }));
  app.use(express.json({ limit: '20kb' }));
  app.use(auth.sessionMiddleware);
  app.use(security.csrf);

  app.use((req, res, next) => {
    const settings = db.settings();
    res.locals.settings = settings;
    res.locals.siteName = config.siteName;
    res.locals.baseUrl = config.baseUrl;
    res.locals.path = req.path;
    res.locals.u = util;
    res.locals.money = (c) => util.formatMoney(c);
    res.locals.meta = { title: config.siteName, description: settings.tagline, canonical: config.baseUrl + req.path, noindex: false };
    res.locals.currency = config.currency.toUpperCase();
    res.locals.demoPayments = payments.provider === 'demo';
    res.locals.downloadMax = config.downloadMaxCount;
    res.locals.downloadDays = config.downloadLinkDays;
    res.locals.automaticTax = payments.provider === 'stripe' && config.stripeAutomaticTax;
    next();
  });

  app.use(require('./routes/public'));
  app.use(require('./routes/checkout'));
  app.use('/admin', require('./routes/admin'));

  app.use((req, res) => {
    res.status(404);
    res.locals.meta.title = `Page not found | ${config.siteName}`;
    res.locals.meta.noindex = true;
    res.render('error', { status: 404, heading: 'Page not found', message: "That page doesn't exist or has moved." });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
    if (status >= 500) console.error(err);
    res.status(status);
    if (!res.locals.meta) res.locals.meta = { title: config.siteName, noindex: true };
    res.locals.meta.noindex = true;
    res.locals.settings ||= db.settings();
    res.locals.siteName ||= config.siteName;
    res.locals.u ||= util;
    res.locals.path ||= req.path;
    res.locals.csrfToken ||= '';
    const message = status >= 500 && config.isProd ? 'Something went wrong on our side. Please try again in a moment.' : err.message;
    res.render('error', { status, heading: status === 403 ? 'Request blocked' : status === 413 ? 'File too large' : 'Something went wrong', message });
  });

  return app;
}

module.exports = { createApp };
