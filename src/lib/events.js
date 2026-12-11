'use strict';
const db = require('../db');

const TYPES = new Set([
  'catalog_view', 'search', 'filter', 'preview_start', 'detail_view', 'checkout_view',
  'checkout_start', 'download', 'ai_generation_start', 'ai_generation_complete', 'ai_cover_saved',
]);

function track(type, { beatId = null, visitor = null, meta = null } = {}) {
  if (!TYPES.has(type)) return;
  try {
    db.get().prepare('INSERT INTO events (type, beat_id, visitor, meta) VALUES (?, ?, ?, ?)')
      .run(type, beatId, visitor, meta ? JSON.stringify(meta) : null);
  } catch (e) {
    console.error('[events] failed to record', type, e.message);
  }
}

/** Success measures from the PRD over the last `days` days. */
function metrics(days = 30) {
  const d = db.get();
  const since = `-${Number(days)} days`;
  const count = (type) => d.prepare("SELECT COUNT(*) AS n FROM events WHERE type = ? AND created_at >= datetime('now', ?)").get(type, since).n;
  const visitors = (type) => d.prepare("SELECT COUNT(DISTINCT visitor) AS n FROM events WHERE type = ? AND created_at >= datetime('now', ?)").get(type, since).n;
  const orderStats = d.prepare(`SELECT
      COUNT(*) AS created,
      SUM(status = 'paid') AS paid,
      SUM(CASE WHEN status = 'paid' THEN price_cents ELSE 0 END) AS revenue,
      SUM(status IN ('pending','canceled','failed')) AS abandoned,
      SUM(mobile = 1) AS mobile_created,
      SUM(mobile = 1 AND status = 'paid') AS mobile_paid
    FROM orders WHERE created_at >= datetime('now', ?)`).get(since);
  const linkStats = d.prepare(`SELECT COUNT(*) AS links, SUM(download_count > 0) AS used
    FROM download_links dl JOIN orders o ON o.id = dl.order_id
    WHERE o.paid_at >= datetime('now', ?) AND dl.revoked = 0`).get(since);

  const catalogVisits = visitors('catalog_view');
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
  return {
    days,
    catalogVisits,
    previewStarts: count('preview_start'),
    previewsPerCatalogVisit: catalogVisits ? Math.round((count('preview_start') / catalogVisits) * 100) / 100 : null,
    catalogToDetail: pct(visitors('detail_view'), catalogVisits),
    detailToCheckout: pct(visitors('checkout_start'), visitors('detail_view')),
    purchaseDetailToCheckout: pct(visitors('checkout_start'), visitors('checkout_view')),
    aiStarts: count('ai_generation_start'),
    aiCompleted: count('ai_generation_complete'),
    aiSavedShare: pct(count('ai_cover_saved'), count('ai_generation_complete')),
    ordersCreated: orderStats.created || 0,
    purchases: orderStats.paid || 0,
    revenue: orderStats.revenue || 0,
    abandonment: pct(orderStats.abandoned || 0, orderStats.created || 0),
    deliveryRate: pct(linkStats.used || 0, linkStats.links || 0),
    searches: count('search'),
    filterUses: count('filter'),
    mobileCompletion: pct(orderStats.mobile_paid || 0, orderStats.mobile_created || 0),
  };
}

module.exports = { track, metrics, TYPES };
