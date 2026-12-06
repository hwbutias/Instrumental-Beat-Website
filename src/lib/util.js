'use strict';
const crypto = require('node:crypto');
const config = require('../config');

const ZERO_DECIMAL = new Set(['jpy', 'krw', 'vnd', 'clp', 'xof', 'xaf', 'ugx', 'rwf']);

function formatMoney(cents, currency = config.currency) {
  const cur = currency.toUpperCase();
  const amount = ZERO_DECIMAL.has(currency.toLowerCase()) ? cents : cents / 100;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${cur}`;
  }
}

/** Parse "29.99" (or "29") into integer minor units. Returns null if invalid. */
function parseMoney(input, currency = config.currency) {
  if (input === undefined || input === null) return null;
  const s = String(input).trim().replace(/[^0-9.]/g, '');
  if (!/^\d+(\.\d{0,2})?$/.test(s)) return null;
  const n = Number(s);
  return ZERO_DECIMAL.has(currency) ? Math.round(n) : Math.round(n * 100);
}

function moneyInput(cents, currency = config.currency) {
  if (cents === null || cents === undefined) return '';
  return ZERO_DECIMAL.has(currency) ? String(cents) : (cents / 100).toFixed(2);
}

function slugify(s) {
  return String(s)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'beat';
}

function token(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function formatDuration(sec) {
  if (!sec && sec !== 0) return '';
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function parseTags(s) {
  return String(s || '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .filter((t, i, a) => a.indexOf(t) === i)
    .slice(0, 12);
}

function isEmail(s) {
  return typeof s === 'string' && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

function str(v, max = 500) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function intOrNull(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function formatDate(sqlDate) {
  if (!sqlDate) return '';
  const d = new Date(sqlDate.replace(' ', 'T') + (sqlDate.includes('Z') ? '' : 'Z'));
  return d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';
}

function formatDay(sqlDate) {
  if (!sqlDate) return '';
  const d = new Date(sqlDate.replace(' ', 'T') + 'Z');
  return d.toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
}

function sqlNow(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').slice(0, 19);
}

const KEYS = [
  'C major', 'C minor', 'C# major', 'C# minor', 'D major', 'D minor', 'D# major', 'D# minor',
  'E major', 'E minor', 'F major', 'F minor', 'F# major', 'F# minor', 'G major', 'G minor',
  'G# major', 'G# minor', 'A major', 'A minor', 'A# major', 'A# minor', 'B major', 'B minor',
];

const FILE_LABELS = {
  mp3: 'MP3 (320 kbps, untagged)',
  wav: 'WAV (24-bit, untagged)',
  stems: 'Track stems (ZIP)',
};

module.exports = {
  formatMoney, parseMoney, moneyInput, slugify, token, formatDuration, parseTags, isEmail,
  str, intOrNull, formatDate, formatDay, sqlNow, KEYS, FILE_LABELS,
};
