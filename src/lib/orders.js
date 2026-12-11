'use strict';
const db = require('../db');
const config = require('../config');
const mail = require('./mail');
const { token, sqlNow, formatMoney, FILE_LABELS } = require('./util');

const FILE_COLUMNS = { mp3: 'master_mp3', wav: 'master_wav', stems: 'stems_zip' };

/** Files a tier promises that this beat cannot deliver yet. */
function missingFiles(beat, tier) {
  return tier.fileList.filter((kind) => !beat[FILE_COLUMNS[kind]]);
}

function orderNumber() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (const b of require('node:crypto').randomBytes(8)) s += alphabet[b % alphabet.length];
  return `NB-${s.slice(0, 4)}-${s.slice(4)}`;
}

function create({ beat, tier, email, name, artistName, country, provider, mobile = false }) {
  const snapshot = {
    name: tier.name,
    summary: tier.summary,
    files: tier.fileList,
    copies_limit: tier.copies_limit,
    streams_limit: tier.streams_limit,
    music_videos: tier.music_videos,
    radio: !!tier.radio,
    live_performances: !!tier.live_performances,
    rights: tier.rightsList,
    restrictions: tier.restrictionsList,
    exclusive: !!tier.exclusive,
  };
  const d = db.get();
  const info = d
    .prepare(`INSERT INTO orders (number, access_token, email, name, artist_name, country, beat_id, license_id,
              beat_title, license_name, license_snapshot, price_cents, currency, payment_provider, mobile)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(orderNumber(), token(24), email, name, artistName, country, beat.id, tier.id, beat.title, tier.name,
      JSON.stringify(snapshot), tier.effective_price, config.currency, provider, mobile ? 1 : 0);
  return byId(info.lastInsertRowid);
}

function hydrate(o) {
  if (!o) return o;
  try { o.license = JSON.parse(o.license_snapshot); } catch { o.license = {}; }
  o.paidTotal = o.total_cents ?? o.price_cents + (o.tax_cents || 0);
  o.statusLabel = { pending: 'Awaiting payment', paid: 'Paid', failed: 'Payment failed', canceled: 'Canceled', refunded: 'Refunded' }[o.status] || o.status;
  return o;
}

/** Plain-language lines describing a license snapshot (used on the order page and in email). */
function licenseLines(L) {
  const n = (v) => Number(v).toLocaleString('en-US');
  const lines = [
    `${L.copies_limit === null || L.copies_limit === undefined ? 'Unlimited' : n(L.copies_limit)} copies / sales`,
    `${L.streams_limit === null || L.streams_limit === undefined ? 'Unlimited' : n(L.streams_limit)} audio streams`,
    L.music_videos === null || L.music_videos === undefined ? 'Unlimited music videos' : L.music_videos === 0 ? 'No monetized music videos' : `${L.music_videos} monetized music video${L.music_videos === 1 ? '' : 's'}`,
    L.radio ? 'Radio broadcasting rights' : 'No radio broadcasting',
    L.live_performances ? 'For-profit live performances' : 'No for-profit live performances',
    ...(L.rights || []),
    ...(L.exclusive ? ['Exclusive: the beat is no longer sold to others'] : []),
  ];
  return { rights: lines, restrictions: L.restrictions || [] };
}

function byId(id) {
  return hydrate(db.get().prepare('SELECT * FROM orders WHERE id = ?').get(id));
}

function byToken(t) {
  if (typeof t !== 'string' || t.length < 20) return null;
  return hydrate(db.get().prepare('SELECT * FROM orders WHERE access_token = ?').get(t));
}

function byPaymentRef(ref) {
  return hydrate(db.get().prepare('SELECT * FROM orders WHERE payment_ref = ?').get(ref));
}

function setPaymentRef(orderId, ref) {
  db.get().prepare('UPDATE orders SET payment_ref = ? WHERE id = ?').run(ref, orderId);
}

function links(orderId) {
  return db.get().prepare('SELECT * FROM download_links WHERE order_id = ? ORDER BY id').all(orderId).map((l) => ({
    ...l,
    label: FILE_LABELS[l.file_kind] || l.file_kind,
    url: `${config.baseUrl}/download/${l.token}`,
    expired: l.expires_at < sqlNow(),
    exhausted: l.download_count >= l.max_downloads,
  }));
}

function createLinks(d, order, beat) {
  const expires = sqlNow(config.downloadLinkDays * 24 * 60 * 60 * 1000);
  const ins = d.prepare('INSERT INTO download_links (order_id, token, file_kind, expires_at, max_downloads) VALUES (?, ?, ?, ?, ?)');
  const missing = [];
  for (const kind of order.license.files || []) {
    if (!beat[FILE_COLUMNS[kind]]) { missing.push(kind); continue; }
    ins.run(order.id, token(32), kind, expires, config.downloadMaxCount);
  }
  return missing;
}

/**
 * Mark an order paid and create its download links. Idempotent: safe to call from
 * both the webhook and the success redirect.
 */
async function fulfill(orderId, paymentRef, amounts = {}) {
  const result = db.tx((d) => {
    const order = byId(orderId);
    if (!order) throw new Error(`Order ${orderId} not found`);
    if (order.status === 'paid') return { order, alreadyPaid: true };
    if (!['pending', 'failed', 'canceled'].includes(order.status)) return { order, alreadyPaid: true };

    const beat = d.prepare('SELECT * FROM beats WHERE id = ?').get(order.beat_id);
    const notes = [];
    const tax = Number.isInteger(amounts.taxCents) ? amounts.taxCents : 0;
    const total = Number.isInteger(amounts.totalCents) ? amounts.totalCents : order.price_cents + tax;
    d.prepare("UPDATE orders SET status = 'paid', paid_at = datetime('now'), payment_ref = COALESCE(?, payment_ref), tax_cents = ?, total_cents = ? WHERE id = ?")
      .run(paymentRef || null, tax, total, order.id);
    const missing = createLinks(d, order, beat);
    if (missing.length) notes.push(`Files missing at fulfilment: ${missing.join(', ')}. Upload them and regenerate links.`);
    d.prepare('UPDATE beats SET sales = sales + 1 WHERE id = ?').run(beat.id);

    if (order.license.exclusive) {
      if (beat.status === 'sold') {
        notes.push('CONFLICT: this beat was already sold exclusively. Contact the buyer and refund.');
      } else {
        d.prepare("UPDATE beats SET status = 'sold', updated_at = datetime('now') WHERE id = ?").run(beat.id);
        d.prepare("INSERT INTO change_log (entity_type, entity_id, field, old_value, new_value, admin_email) VALUES ('beat', ?, 'status', ?, 'sold', 'system')")
          .run(beat.id, beat.status);
      }
    }
    if (notes.length) {
      d.prepare("UPDATE orders SET admin_note = TRIM(admin_note || char(10) || ?) WHERE id = ?").run(notes.join('\n'), order.id);
    }
    return { order: byId(order.id), alreadyPaid: false };
  });

  if (!result.alreadyPaid) await sendConfirmation(result.order);
  return result.order;
}

function markStatus(orderId, status) {
  db.get().prepare("UPDATE orders SET status = ? WHERE id = ? AND status = 'pending'").run(status, orderId);
}

async function sendConfirmation(order) {
  const settings = db.settings();
  const ls = links(order.id).filter((l) => !l.revoked);
  const beat = db.get().prepare('SELECT producer FROM beats WHERE id = ?').get(order.beat_id);
  const orderUrl = `${config.baseUrl}/orders/${order.access_token}`;
  const { rights, restrictions } = licenseLines(order.license);
  const fmt = (c) => formatMoney(c, order.currency);
  const fileLabels = (order.license.files || []).map((f) => FILE_LABELS[f] || f);
  const expires = ls[0] ? new Date(ls[0].expires_at.replace(' ', 'T') + 'Z').toUTCString().slice(5, 16) : null;
  const text = [
    `Hi ${order.name},`,
    '',
    `Thanks for licensing "${order.beat_title}" from ${settings.producer_name}. Here is your receipt.`,
    '',
    'ORDER SUMMARY',
    `Order number:   ${order.number}`,
    `Purchase date:  ${order.paid_at ? order.paid_at.slice(0, 16) + ' UTC' : ''}`,
    `Payment status: ${order.statusLabel}`,
    `Beat:           ${order.beat_title}${beat ? ` by ${beat.producer}` : ''}`,
    `License:        ${order.license_name}`,
    `Licensee:       ${order.name}${order.artist_name ? ` (p/k/a ${order.artist_name})` : ''}`,
    `Files included: ${fileLabels.join(', ')}`,
    `Price:          ${fmt(order.price_cents)}`,
    `Taxes & fees:   ${fmt(order.tax_cents || 0)}`,
    `Total paid:     ${fmt(order.paidTotal)}`,
    '',
    'YOUR RIGHTS',
    ...rights.map((r) => `+ ${r}`),
    ...restrictions.map((r) => `- ${r}`),
    '',
    'DOWNLOADS',
    ...(ls.length ? ls.map((l) => `${l.label}:\n  ${l.url}`) : ['Your files are being prepared. We will email you as soon as they are ready.']),
    '',
    expires
      ? `Each link works for ${config.downloadMaxCount} downloads and expires on ${expires}. Save your files somewhere safe.`
      : '',
    `Your order page (receipt, license and downloads): ${orderUrl}`,
    `Lost this email? Request your links again at ${config.baseUrl}/orders/find`,
    '',
    `Questions? Reply to this email or write to ${settings.contact_email}.`,
  ].join('\n');
  try {
    await mail.send({ to: order.email, subject: `Receipt and downloads: "${order.beat_title}" (${order.number})`, text, replyTo: settings.contact_email });
    db.get().prepare("UPDATE orders SET delivery_status = 'sent', delivered_at = datetime('now') WHERE id = ?").run(order.id);
  } catch (e) {
    console.error('[orders] confirmation email failed', e);
    db.get().prepare("UPDATE orders SET delivery_status = 'failed' WHERE id = ?").run(order.id);
  }
}

/** Email a buyer the links to all their paid orders. Silent when there are none. */
async function sendOrderLinks(email) {
  const list = db.get().prepare("SELECT * FROM orders WHERE email = ? AND status = 'paid' ORDER BY id DESC LIMIT 50").all(email);
  if (!list.length) return 0;
  const settings = db.settings();
  const text = [
    'Hi,',
    '',
    `Someone (hopefully you) asked for the order links for this email address at ${config.siteName}.`,
    '',
    ...list.map((o) => `${o.number}: "${o.beat_title}", ${o.license_name}, ${o.paid_at.slice(0, 10)}\n  ${config.baseUrl}/orders/${o.access_token}`),
    '',
    'Each page shows your receipt, license terms and download links.',
    `If you didn't ask for this, you can ignore this email. Questions: ${settings.contact_email}`,
  ].join('\n');
  await mail.send({ to: email, subject: `Your ${config.siteName} orders`, text, replyTo: settings.contact_email });
  return list.length;
}

/** Admin: revoke every existing link and issue fresh ones. */
function regenerateLinks(orderId) {
  return db.tx((d) => {
    const order = byId(orderId);
    if (!order || order.status !== 'paid') throw new Error('Only paid orders have downloads.');
    d.prepare('UPDATE download_links SET revoked = 1 WHERE order_id = ?').run(orderId);
    const beat = d.prepare('SELECT * FROM beats WHERE id = ?').get(order.beat_id);
    return createLinks(d, order, beat);
  });
}

function revokeLink(linkId) {
  db.get().prepare('UPDATE download_links SET revoked = 1 WHERE id = ?').run(linkId);
}

module.exports = {
  FILE_COLUMNS, missingFiles, create, byId, byToken, byPaymentRef, setPaymentRef, links, fulfill,
  markStatus, sendConfirmation, sendOrderLinks, licenseLines, regenerateLinks, revokeLink,
};
