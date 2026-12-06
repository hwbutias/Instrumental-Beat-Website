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
  return o;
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
async function fulfill(orderId, paymentRef) {
  const result = db.tx((d) => {
    const order = byId(orderId);
    if (!order) throw new Error(`Order ${orderId} not found`);
    if (order.status === 'paid') return { order, alreadyPaid: true };
    if (!['pending', 'failed', 'canceled'].includes(order.status)) return { order, alreadyPaid: true };

    const beat = d.prepare('SELECT * FROM beats WHERE id = ?').get(order.beat_id);
    const notes = [];
    d.prepare("UPDATE orders SET status = 'paid', paid_at = datetime('now'), payment_ref = COALESCE(?, payment_ref) WHERE id = ?")
      .run(paymentRef || null, order.id);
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
  const ls = links(order.id);
  const orderUrl = `${config.baseUrl}/orders/${order.access_token}`;
  const fileLines = ls.map((l) => `- ${l.label}: ${l.url}`).join('\n');
  const text = [
    `Hi ${order.name},`,
    '',
    `Thanks for licensing "${order.beat_title}" from ${settings.producer_name}.`,
    '',
    `Order: ${order.number}`,
    `License: ${order.license_name}`,
    `Total paid: ${formatMoney(order.price_cents, order.currency)}`,
    '',
    'Your downloads:',
    fileLines || '- Your files are being prepared. We will email you as soon as they are ready.',
    '',
    `Links expire after ${config.downloadLinkDays} days and allow ${config.downloadMaxCount} downloads each.`,
    `View your order and license terms any time: ${orderUrl}`,
    '',
    `Questions? Reply to this email or write to ${settings.contact_email}.`,
  ].join('\n');
  try {
    await mail.send({ to: order.email, subject: `Your license for "${order.beat_title}" (${order.number})`, text, replyTo: settings.contact_email });
    db.get().prepare("UPDATE orders SET delivery_status = 'sent', delivered_at = datetime('now') WHERE id = ?").run(order.id);
  } catch (e) {
    console.error('[orders] confirmation email failed', e);
    db.get().prepare("UPDATE orders SET delivery_status = 'failed' WHERE id = ?").run(order.id);
  }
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
  markStatus, sendConfirmation, regenerateLinks, revokeLink,
};
