'use strict';
const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');

const SESSION_COOKIE = 'sid';
const VISITOR_COOKIE = 'vid';
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, actual);
}

function sign(value) {
  const mac = crypto.createHmac('sha256', config.sessionSecret).update(value).digest('base64url');
  return `${value}.${mac}`;
}

function unsign(signed) {
  if (typeof signed !== 'string') return null;
  const i = signed.lastIndexOf('.');
  if (i < 1) return null;
  const value = signed.slice(0, i);
  const expected = Buffer.from(sign(value));
  const actual = Buffer.from(signed);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  return value;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore bad cookie */ }
  }
  return out;
}

function cookieOptions(maxAgeMs) {
  return { httpOnly: true, sameSite: 'lax', secure: config.isProd, path: '/', maxAge: maxAgeMs };
}

/** Attaches req.cookies, req.visitorId and req.admin (if signed in). */
function sessionMiddleware(req, res, next) {
  req.cookies = parseCookies(req.headers.cookie);

  let vid = unsign(req.cookies[VISITOR_COOKIE]);
  if (!vid) {
    vid = crypto.randomBytes(12).toString('base64url');
    res.cookie(VISITOR_COOKIE, sign(vid), cookieOptions(1000 * 60 * 60 * 24 * 365));
  }
  req.visitorId = vid;

  req.admin = null;
  const raw = unsign(req.cookies[SESSION_COOKIE]);
  if (raw) {
    const [adminId, expires] = raw.split(':');
    if (Number(expires) > Date.now()) {
      const admin = db.get().prepare('SELECT id, email FROM admins WHERE id = ?').get(Number(adminId));
      if (admin) req.admin = admin;
    }
  }
  res.locals.admin = req.admin;
  next();
}

function startSession(res, adminId) {
  const value = `${adminId}:${Date.now() + SESSION_TTL_MS}`;
  res.cookie(SESSION_COOKIE, sign(value), cookieOptions(SESSION_TTL_MS));
}

function endSession(res) {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

function requireAdmin(req, res, next) {
  if (req.admin) return next();
  const back = encodeURIComponent(req.originalUrl);
  return res.redirect(`/admin/login?next=${back}`);
}

/** Simple in-memory limiter for login attempts: 10 per 15 minutes per IP. */
const attempts = new Map();
function loginRateLimited(ip) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const list = (attempts.get(ip) || []).filter((t) => now - t < windowMs);
  attempts.set(ip, list);
  return list.length >= 10;
}
function recordLoginFailure(ip) {
  const list = attempts.get(ip) || [];
  list.push(Date.now());
  attempts.set(ip, list);
}
function clearLoginFailures(ip) {
  attempts.delete(ip);
}

/** Create the first admin from ADMIN_EMAIL / ADMIN_PASSWORD when none exists. */
function ensureAdmin() {
  const d = db.get();
  const count = d.prepare('SELECT COUNT(*) AS n FROM admins').get().n;
  if (count > 0) return;
  if (!config.adminEmail || !config.adminPassword) {
    console.warn('[auth] No admin account exists. Set ADMIN_EMAIL and ADMIN_PASSWORD to create one.');
    return;
  }
  if (config.isProd && config.adminPassword.length < 12) {
    throw new Error('ADMIN_PASSWORD must be at least 12 characters in production.');
  }
  d.prepare('INSERT INTO admins(email, password_hash) VALUES (?, ?)').run(config.adminEmail, hashPassword(config.adminPassword));
  console.log(`[auth] Created admin account for ${config.adminEmail}`);
}

module.exports = {
  hashPassword, verifyPassword, sign, unsign, sessionMiddleware, startSession, endSession,
  requireAdmin, loginRateLimited, recordLoginFailure, clearLoginFailures, ensureAdmin,
};
