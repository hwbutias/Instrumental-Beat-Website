'use strict';
const crypto = require('node:crypto');
const config = require('../config');

/** Security headers. Stripe Checkout is a full-page redirect, so no third-party scripts are needed. */
function headers(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; " +
      "form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
  );
  if (config.isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
}

/** In production, force HTTPS (expects a TLS-terminating proxy that sets X-Forwarded-Proto). */
function forceHttps(req, res, next) {
  if (!config.isProd || req.secure || req.path === '/healthz') return next();
  return res.redirect(308, `https://${req.headers.host}${req.originalUrl}`);
}

/** CSRF: the token is an HMAC of the visitor id, so it needs no server-side storage. */
function csrfToken(visitorId) {
  return crypto.createHmac('sha256', config.sessionSecret).update(`csrf:${visitorId}`).digest('base64url');
}

function csrf(req, res, next) {
  res.locals.csrfToken = csrfToken(req.visitorId);
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  // Multipart bodies are not parsed yet at this point, so upload forms carry the token
  // in their action URL (?_csrf=...). Every other form sends it as a hidden field.
  const sent = req.is('multipart/form-data')
    ? req.query._csrf
    : (req.body && req.body._csrf) || req.headers['x-csrf-token'];
  const expected = Buffer.from(res.locals.csrfToken);
  const actual = Buffer.from(String(sent || ''));
  if (expected.length === actual.length && crypto.timingSafeEqual(expected, actual)) return next();
  const err = new Error('Your session expired or the form was tampered with. Please go back, refresh the page and try again.');
  err.status = 403;
  return next(err);
}

module.exports = { headers, forceHttps, csrf, csrfToken };
