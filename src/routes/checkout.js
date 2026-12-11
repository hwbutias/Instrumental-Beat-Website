'use strict';
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const config = require('../config');
const db = require('../db');
const catalog = require('../lib/catalog');
const orders = require('../lib/orders');
const payments = require('../lib/payments');
const events = require('../lib/events');
const { str, isEmail, sqlNow, slugify } = require('../lib/util');

const router = express.Router();

function noindex(req, res, next) {
  res.locals.meta.noindex = true;
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  next();
}

/** Resolve the beat + license for a checkout, or explain why it can't be bought. */
function resolvePurchase(beatSlug, licenseId) {
  const beat = catalog.bySlug(String(beatSlug || ''));
  if (!beat || beat.status !== 'published') return { error: 'This beat is no longer available for licensing.' };
  const tier = catalog.licensesForBeat(beat.id).find((t) => t.id === Number(licenseId));
  if (!tier) return { beat, error: 'That license is not available for this beat. Please choose another.' };
  if (orders.missingFiles(beat, tier).length) return { beat, error: 'This license is temporarily unavailable while files are being prepared.' };
  return { beat, tier };
}

const isMobile = (req) => /Mobi|Android|iPhone|iPad/i.test(req.headers['user-agent'] || '');

router.get('/checkout', noindex, (req, res) => {
  const { beat, tier, error } = resolvePurchase(req.query.beat, req.query.license);
  res.locals.meta.title = `Checkout | ${config.siteName}`;
  if (error) {
    res.status(beat ? 409 : 404);
    return res.render('error', { status: res.statusCode, heading: 'Unavailable', message: error, back: beat ? `/beats/${beat.slug}` : '/beats' });
  }
  events.track('checkout_view', { beatId: beat.id, visitor: req.visitorId });
  res.render('checkout', { beat, tier, values: {}, errors: {}, canceled: req.query.canceled === '1' });
});

router.post('/checkout', noindex, async (req, res, next) => {
  try {
    const { beat, tier, error } = resolvePurchase(req.body.beat, req.body.license);
    res.locals.meta.title = `Checkout | ${config.siteName}`;
    if (error) {
      res.status(409);
      return res.render('error', { status: 409, heading: 'Unavailable', message: error, back: beat ? `/beats/${beat.slug}` : '/beats' });
    }
    const values = {
      email: str(req.body.email, 254).toLowerCase(),
      name: str(req.body.name, 120),
      artist_name: str(req.body.artist_name, 120),
      country: str(req.body.country, 80),
      agree: req.body.agree === 'yes',
    };
    const errors = {};
    if (!isEmail(values.email)) errors.email = 'Enter a valid email address. Your files and license are sent here.';
    if (!values.name) errors.name = 'Enter your full legal name. It appears on your license.';
    if (!values.country) errors.country = 'Enter your country.';
    if (!values.agree) errors.agree = 'You need to accept the license terms to continue.';
    if (Object.keys(errors).length) {
      res.status(422);
      return res.render('checkout', { beat, tier, values, errors, canceled: false });
    }
    const order = orders.create({
      beat, tier, email: values.email, name: values.name, artistName: values.artist_name, country: values.country,
      provider: payments.provider, mobile: isMobile(req),
    });
    events.track('checkout_start', { beatId: beat.id, visitor: req.visitorId, meta: { order: order.number } });
    const url = await payments.startCheckout(order, beat);
    res.redirect(303, url);
  } catch (e) { next(e); }
});

// Development-only stand-in for the payment provider.
router.get('/checkout/demo/:token', noindex, (req, res, next) => {
  if (payments.provider !== 'demo') return next();
  const order = orders.byToken(req.params.token);
  if (!order) return next();
  res.locals.meta.title = `Demo payment | ${config.siteName}`;
  res.render('demo-payment', { order });
});

router.post('/checkout/demo/:token', noindex, async (req, res, next) => {
  try {
    if (payments.provider !== 'demo') return next();
    const order = orders.byToken(req.params.token);
    if (!order) return next();
    if (req.body.outcome === 'succeed') await orders.fulfill(order.id, `demo_${Date.now()}`);
    else if (req.body.outcome === 'fail') orders.markStatus(order.id, 'failed');
    else orders.markStatus(order.id, 'canceled');
    res.redirect(303, `/orders/${order.access_token}`);
  } catch (e) { next(e); }
});

/* Buyers without an account get their order links re-sent by email. */
const lookups = new Map();
function lookupLimited(key) {
  const now = Date.now();
  const list = (lookups.get(key) || []).filter((t) => now - t < 60 * 60 * 1000);
  list.push(now);
  lookups.set(key, list);
  return list.length > 5;
}

router.get('/orders/find', noindex, (req, res) => {
  res.locals.meta.title = `Find your order | ${config.siteName}`;
  res.render('order-find', { email: '', error: null, sent: req.query.sent === '1' });
});

router.post('/orders/find', noindex, async (req, res, next) => {
  try {
    const email = str(req.body.email, 254).toLowerCase();
    res.locals.meta.title = `Find your order | ${config.siteName}`;
    if (!isEmail(email)) {
      res.status(422);
      return res.render('order-find', { email, error: 'Enter the email address you used at checkout.', sent: false });
    }
    if (lookupLimited(req.ip) || lookupLimited(email)) {
      res.status(429);
      return res.render('order-find', { email, error: 'Too many requests. Please wait an hour and try again, or contact us.', sent: false });
    }
    // Same response whether or not orders exist, so this can't be used to probe emails.
    await orders.sendOrderLinks(email).catch((e) => console.error('[orders/find]', e.message));
    res.redirect(303, '/orders/find?sent=1');
  } catch (e) { next(e); }
});

router.get('/orders/:token', noindex, async (req, res, next) => {
  try {
    let order = orders.byToken(req.params.token);
    if (!order) return next();
    if (req.query.session_id) {
      try {
        order = await payments.confirmSession(order, String(req.query.session_id));
      } catch (e) {
        console.error('[orders] could not confirm session', e.message);
      }
    }
    const beat = catalog.byId(order.beat_id);
    res.locals.meta.title = `Order ${order.number} | ${config.siteName}`;
    res.render('order', { order, beat, links: order.status === 'paid' ? orders.links(order.id) : [], licenseLines: orders.licenseLines });
  } catch (e) { next(e); }
});

router.get('/download/:token', noindex, (req, res, next) => {
  const d = db.get();
  const link = d.prepare('SELECT * FROM download_links WHERE token = ?').get(String(req.params.token));
  const fail = (status, message) => {
    res.status(status);
    res.locals.meta.title = `Download unavailable | ${config.siteName}`;
    res.render('error', { status, heading: 'Download unavailable', message });
  };
  if (!link) return next();
  const order = orders.byId(link.order_id);
  if (!order || order.status !== 'paid') return fail(403, 'Downloads are only available for completed payments.');
  const reach = `Contact us at ${res.locals.settings.contact_email} with order ${order.number} and we will send new links.`;
  if (link.revoked) return fail(410, `This download link has been replaced or revoked. ${reach}`);
  if (link.expires_at < sqlNow()) return fail(410, `This download link has expired. ${reach}`);
  if (link.download_count >= link.max_downloads) return fail(429, `This link has reached its download limit. ${reach}`);

  const beat = d.prepare('SELECT * FROM beats WHERE id = ?').get(order.beat_id);
  const stored = beat && beat[orders.FILE_COLUMNS[link.file_kind]];
  const file = stored && path.join(config.paths.private, path.basename(stored));
  if (!file || !fs.existsSync(file)) return fail(404, `This file is missing on our side. ${reach}`);

  // Count a download once per link use, not per byte-range request.
  if (!req.headers.range) {
    d.prepare("UPDATE download_links SET download_count = download_count + 1, last_downloaded_at = datetime('now') WHERE id = ?").run(link.id);
    events.track('download', { beatId: beat.id, visitor: req.visitorId, meta: { kind: link.file_kind } });
  }
  const ext = path.extname(file);
  const niceName = `${slugify(beat.title)}-${slugify(beat.producer)}-${link.file_kind}${ext}`;
  res.setHeader('Cache-Control', 'private, no-store');
  res.download(file, niceName, { dotfiles: 'deny' });
});

module.exports = router;
