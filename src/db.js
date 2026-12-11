'use strict';
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS beats (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  producer TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  mood TEXT NOT NULL DEFAULT '',
  bpm INTEGER,
  musical_key TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  artwork TEXT,
  preview_file TEXT,
  preview_duration REAL,
  waveform TEXT,
  master_mp3 TEXT,
  master_wav TEXT,
  stems_zip TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','published','unpublished','archived','sold')),
  featured INTEGER NOT NULL DEFAULT 0,
  plays INTEGER NOT NULL DEFAULT 0,
  sales INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  published_at TEXT
);
CREATE INDEX IF NOT EXISTS beats_status ON beats(status);

CREATE TABLE IF NOT EXISTS license_tiers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  files TEXT NOT NULL DEFAULT '["mp3"]',
  copies_limit INTEGER,          -- NULL = unlimited
  streams_limit INTEGER,         -- NULL = unlimited
  music_videos INTEGER,          -- NULL = unlimited
  radio INTEGER NOT NULL DEFAULT 0,
  live_performances INTEGER NOT NULL DEFAULT 1,
  rights_text TEXT NOT NULL DEFAULT '',
  restrictions_text TEXT NOT NULL DEFAULT '',
  exclusive INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS beat_licenses (
  beat_id INTEGER NOT NULL REFERENCES beats(id) ON DELETE CASCADE,
  license_id INTEGER NOT NULL REFERENCES license_tiers(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1,
  price_cents INTEGER,           -- NULL = use the tier's default price
  PRIMARY KEY (beat_id, license_id)
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  access_token TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  artist_name TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  beat_id INTEGER NOT NULL REFERENCES beats(id),
  license_id INTEGER NOT NULL REFERENCES license_tiers(id),
  beat_title TEXT NOT NULL,
  license_name TEXT NOT NULL,
  license_snapshot TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','paid','failed','canceled','refunded')),
  payment_provider TEXT NOT NULL,
  payment_ref TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'not_sent'
    CHECK (delivery_status IN ('not_sent','sent','failed')),
  delivered_at TEXT,
  admin_note TEXT NOT NULL DEFAULT '',
  mobile INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS orders_payment_ref ON orders(payment_ref);

CREATE TABLE IF NOT EXISTS download_links (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  file_kind TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  max_downloads INTEGER NOT NULL,
  download_count INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  last_downloaded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS change_log (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  admin_email TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  handled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS art_generations (
  id INTEGER PRIMARY KEY,
  beat_id INTEGER NOT NULL REFERENCES beats(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  style TEXT NOT NULL,
  aspect TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','done','failed','blocked')),
  error TEXT,
  images TEXT NOT NULL DEFAULT '[]',   -- file names in data/private/generated
  saved_index INTEGER,                 -- which variation became the cover, if any
  admin_email TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS art_generations_beat ON art_generations(beat_id, id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  beat_id INTEGER,
  visitor TEXT,
  meta TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS events_type_time ON events(type, created_at);
`;

const DEFAULT_SETTINGS = {
  producer_name: 'Night Owl',
  tagline: 'Late-night instrumentals for artists with something to say.',
  producer_bio:
    'Night Owl is an independent producer making warm, sample-free instrumentals across trap, R&B, afrobeats, drill and lo-fi. Every beat is mixed to sit under a vocal and delivered as studio-ready files.',
  contact_email: config.contactTo || 'hello@example.com',
  exclusive_after_sale: 'show_sold', // 'show_sold' keeps the page up marked sold; 'unlist' hides it
};

let db;

/** Add columns introduced after the first release to existing databases. */
function migrate(d) {
  const has = (table, col) => d.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  if (!has('beats', 'artwork_source')) d.exec("ALTER TABLE beats ADD COLUMN artwork_source TEXT NOT NULL DEFAULT 'upload'");
  if (!has('orders', 'tax_cents')) d.exec('ALTER TABLE orders ADD COLUMN tax_cents INTEGER NOT NULL DEFAULT 0');
  if (!has('orders', 'total_cents')) d.exec('ALTER TABLE orders ADD COLUMN total_cents INTEGER');
  if (!has('beats', 'artwork_original')) d.exec('ALTER TABLE beats ADD COLUMN artwork_original TEXT');
  // Runs interrupted by a restart can never finish.
  d.exec("UPDATE art_generations SET status = 'failed', error = 'Interrupted by a server restart. Please retry.' WHERE status IN ('queued','running')");
}

function open(file = config.paths.db) {
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
  return db;
}

function get() {
  if (!db) open();
  return db;
}

/** Run fn inside a transaction. */
function tx(fn) {
  const d = get();
  d.exec('BEGIN IMMEDIATE');
  try {
    const r = fn(d);
    d.exec('COMMIT');
    return r;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

function settings() {
  const rows = get().prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

function setSetting(key, value) {
  get().prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

module.exports = { open, get, tx, settings, setSetting };
