'use strict';
const db = require('../db');
const { intOrNull, str } = require('./util');

const PAGE_SIZE = 12;

const START_PRICE_SQL = `(
  SELECT MIN(COALESCE(bl.price_cents, lt.price_cents))
  FROM beat_licenses bl JOIN license_tiers lt ON lt.id = bl.license_id
  WHERE bl.beat_id = b.id AND bl.enabled = 1 AND lt.active = 1
)`;

function hydrate(beat) {
  if (!beat) return beat;
  beat.tagList = beat.tags ? beat.tags.split(',').filter(Boolean) : [];
  try { beat.waveformData = beat.waveform ? JSON.parse(beat.waveform) : []; } catch { beat.waveformData = []; }
  return beat;
}

/** Parse catalog filters from a query string object. */
function parseFilters(q) {
  const sort = ['newest', 'popular', 'price_asc', 'price_desc'].includes(q.sort) ? q.sort : 'newest';
  return {
    q: str(q.q, 100),
    genre: str(q.genre, 50),
    mood: str(q.mood, 50),
    key: str(q.key, 20),
    bpmMin: intOrNull(q.bpm_min),
    bpmMax: intOrNull(q.bpm_max),
    sort,
    page: Math.max(1, intOrNull(q.page) || 1),
  };
}

function search(filters, { pageSize = PAGE_SIZE } = {}) {
  const where = ["b.status = 'published'"];
  const params = [];
  if (filters.q) {
    where.push("(b.title LIKE ? ESCAPE '\\' OR b.producer LIKE ? ESCAPE '\\' OR b.tags LIKE ? ESCAPE '\\')");
    const like = `%${filters.q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    params.push(like, like, like);
  }
  if (filters.genre) { where.push('b.genre = ? COLLATE NOCASE'); params.push(filters.genre); }
  if (filters.mood) { where.push('b.mood = ? COLLATE NOCASE'); params.push(filters.mood); }
  if (filters.key) { where.push('b.musical_key = ?'); params.push(filters.key); }
  if (filters.bpmMin !== null) { where.push('b.bpm >= ?'); params.push(filters.bpmMin); }
  if (filters.bpmMax !== null) { where.push('b.bpm <= ?'); params.push(filters.bpmMax); }

  const order = {
    newest: 'COALESCE(b.published_at, b.created_at) DESC, b.id DESC',
    popular: '(b.plays + b.sales * 25) DESC, b.id DESC',
    price_asc: 'start_price IS NULL, start_price ASC, b.id DESC',
    price_desc: 'start_price DESC, b.id DESC',
  }[filters.sort];

  const d = db.get();
  const whereSql = where.join(' AND ');
  const total = d.prepare(`SELECT COUNT(*) AS n FROM beats b WHERE ${whereSql}`).get(...params).n;
  const offset = (filters.page - 1) * pageSize;
  const beats = d
    .prepare(`SELECT b.*, ${START_PRICE_SQL} AS start_price FROM beats b WHERE ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset)
    .map(hydrate);
  return { beats, total, page: filters.page, pages: Math.max(1, Math.ceil(total / pageSize)), pageSize };
}

function facets() {
  const d = db.get();
  const col = (c) => d.prepare(`SELECT DISTINCT ${c} AS v FROM beats WHERE status = 'published' AND ${c} != '' ORDER BY ${c}`).all().map((r) => r.v);
  return { genres: col('genre'), moods: col('mood'), keys: col('musical_key') };
}

function featured(limit = 4) {
  return db.get()
    .prepare(`SELECT b.*, ${START_PRICE_SQL} AS start_price FROM beats b WHERE b.status = 'published' AND b.featured = 1 ORDER BY COALESCE(b.published_at, b.created_at) DESC LIMIT ?`)
    .all(limit).map(hydrate);
}

function newest(limit = 8) {
  return search({ ...parseFilters({}), sort: 'newest' }, { pageSize: limit }).beats;
}

function bySlug(slug) {
  return hydrate(db.get().prepare(`SELECT b.*, ${START_PRICE_SQL} AS start_price FROM beats b WHERE b.slug = ?`).get(slug));
}

function byId(id) {
  return hydrate(db.get().prepare(`SELECT b.*, ${START_PRICE_SQL} AS start_price FROM beats b WHERE b.id = ?`).get(id));
}

function hydrateTier(t) {
  if (!t) return t;
  try { t.fileList = JSON.parse(t.files); } catch { t.fileList = []; }
  t.rightsList = t.rights_text.split('\n').map((s) => s.trim()).filter(Boolean);
  t.restrictionsList = t.restrictions_text.split('\n').map((s) => s.trim()).filter(Boolean);
  return t;
}

/** License tiers offered for a beat, with the effective price. */
function licensesForBeat(beatId) {
  return db.get()
    .prepare(`SELECT lt.*, COALESCE(bl.price_cents, lt.price_cents) AS effective_price
              FROM beat_licenses bl JOIN license_tiers lt ON lt.id = bl.license_id
              WHERE bl.beat_id = ? AND bl.enabled = 1 AND lt.active = 1
              ORDER BY lt.sort_order, lt.price_cents`)
    .all(beatId).map(hydrateTier);
}

function allTiers({ activeOnly = false } = {}) {
  return db.get()
    .prepare(`SELECT * FROM license_tiers ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY sort_order, price_cents`)
    .all().map(hydrateTier);
}

function related(beat, limit = 4) {
  return db.get()
    .prepare(`SELECT b.*, ${START_PRICE_SQL} AS start_price FROM beats b
              WHERE b.status = 'published' AND b.id != ?
              ORDER BY (b.genre = ?) DESC, (b.mood = ?) DESC, ABS(COALESCE(b.bpm, 0) - ?) ASC LIMIT ?`)
    .all(beat.id, beat.genre, beat.mood, beat.bpm || 0, limit).map(hydrate);
}

/** Whether a beat page is publicly viewable. */
function isPublic(beat, settings) {
  if (!beat) return false;
  if (beat.status === 'published') return true;
  return beat.status === 'sold' && settings.exclusive_after_sale !== 'unlist';
}

module.exports = {
  PAGE_SIZE, parseFilters, search, facets, featured, newest, bySlug, byId,
  licensesForBeat, allTiers, hydrateTier, related, isPublic,
};
