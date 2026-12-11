'use strict';
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const multer = require('multer');
const config = require('../config');
const db = require('../db');
const auth = require('../lib/auth');
const audio = require('../lib/audio');
const catalog = require('../lib/catalog');
const orders = require('../lib/orders');
const events = require('../lib/events');
const artgen = require('../lib/artgen');
const { str, slugify, parseTags, intOrNull, parseMoney, isEmail, token, KEYS } = require('../lib/util');

const router = express.Router();

router.use((req, res, next) => {
  res.locals.meta.noindex = true;
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  res.locals.adminSection = req.path.split('/')[1] || 'dashboard';
  res.locals.flash = req.query.saved ? 'Changes saved.' : null;
  next();
});

/* ---------- Sign in ---------- */

router.get('/login', (req, res) => {
  if (req.admin) return res.redirect('/admin');
  res.locals.meta.title = `Admin sign in | ${config.siteName}`;
  res.render('admin/login', { error: null, email: '', next: str(req.query.next, 300) });
});

router.post('/login', (req, res) => {
  const ip = req.ip;
  const email = str(req.body.email, 254);
  const nextUrl = str(req.body.next, 300);
  res.locals.meta.title = `Admin sign in | ${config.siteName}`;
  if (auth.loginRateLimited(ip)) {
    res.status(429);
    return res.render('admin/login', { error: 'Too many sign-in attempts. Wait 15 minutes and try again.', email, next: nextUrl });
  }
  const admin = db.get().prepare('SELECT * FROM admins WHERE email = ?').get(email);
  if (!admin || !auth.verifyPassword(String(req.body.password || ''), admin.password_hash)) {
    auth.recordLoginFailure(ip);
    res.status(401);
    return res.render('admin/login', { error: 'That email and password combination is not correct.', email, next: nextUrl });
  }
  auth.clearLoginFailures(ip);
  auth.startSession(res, admin.id);
  const safeNext = nextUrl.startsWith('/admin') && !nextUrl.startsWith('//') ? nextUrl : '/admin';
  res.redirect(303, safeNext);
});

router.post('/logout', (req, res) => {
  auth.endSession(res);
  res.redirect(303, '/admin/login');
});

router.use(auth.requireAdmin);

/* ---------- Helpers ---------- */

const upload = multer({
  dest: config.paths.tmp,
  limits: { fileSize: 1024 * 1024 * 1024, files: 3, fields: 200 },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowed = { audio: ['.wav', '.mp3', '.aif', '.aiff', '.flac'], artwork: ['.jpg', '.jpeg', '.png', '.webp'], stems: ['.zip'] }[file.fieldname];
    if (!allowed) return cb(Object.assign(new Error(`Unexpected upload field "${file.fieldname}".`), { status: 400 }));
    if (!allowed.includes(ext)) return cb(Object.assign(new Error(`${file.originalname}: expected ${allowed.join(', ')}.`), { status: 400 }));
    cb(null, true);
  },
}).fields([{ name: 'audio', maxCount: 1 }, { name: 'artwork', maxCount: 1 }, { name: 'stems', maxCount: 1 }]);

function cleanupUploads(req) {
  for (const list of Object.values(req.files || {})) for (const f of list) fs.rm(f.path, { force: true }, () => {});
}

function logChange(adminEmail, entityType, entityId, field, oldValue, newValue) {
  if (String(oldValue ?? '') === String(newValue ?? '')) return;
  db.get().prepare('INSERT INTO change_log (entity_type, entity_id, field, old_value, new_value, admin_email) VALUES (?, ?, ?, ?, ?, ?)')
    .run(entityType, entityId, field, oldValue === null || oldValue === undefined ? null : String(oldValue), newValue === null || newValue === undefined ? null : String(newValue), adminEmail);
}

function uniqueSlug(base, exceptId = 0) {
  let slug = slugify(base);
  const exists = db.get().prepare('SELECT 1 FROM beats WHERE slug = ? AND id != ?');
  for (let i = 2; exists.get(slug, exceptId); i++) slug = `${slugify(base)}-${i}`;
  return slug;
}

function beatFormValues(body) {
  return {
    title: str(body.title, 120),
    producer: str(body.producer, 120),
    description: str(body.description, 2000),
    genre: str(body.genre, 50),
    mood: str(body.mood, 50),
    bpm: intOrNull(body.bpm),
    musical_key: KEYS.includes(body.musical_key) ? body.musical_key : '',
    tags: parseTags(body.tags).join(','),
    featured: body.featured === '1' ? 1 : 0,
  };
}

function validateBeat(v) {
  const errors = {};
  if (!v.title) errors.title = 'Enter a title.';
  if (!v.producer) errors.producer = 'Enter the producer name.';
  if (!v.genre) errors.genre = 'Enter a genre.';
  if (v.bpm !== null && (v.bpm < 40 || v.bpm > 250)) errors.bpm = 'BPM should be between 40 and 250.';
  return errors;
}

/** Per-beat license availability and price overrides from the form. */
function licenseFormValues(body, tiers) {
  return tiers.map((t) => {
    const raw = str(body[`price_${t.id}`], 20);
    return {
      license_id: t.id,
      enabled: body[`lic_${t.id}`] === '1' ? 1 : 0,
      price_cents: raw === '' ? null : parseMoney(raw),
      priceInvalid: raw !== '' && parseMoney(raw) === null,
    };
  });
}

async function processUploads(req, beat) {
  const changes = {};
  const files = req.files || {};
  if (files.audio) {
    const f = files.audio[0];
    const ext = path.extname(f.originalname).toLowerCase();
    if (ext === '.mp3') {
      changes.master_mp3 = await audio.storeMaster(f.path, 'mp3');
      changes.master_wav = null;
    } else {
      changes.master_wav = await audio.storeMaster(f.path, 'wav');
      changes.master_mp3 = await audio.storeMaster(f.path, 'mp3');
    }
    const masterForPreview = path.join(config.paths.private, changes.master_wav || changes.master_mp3);
    const preview = await audio.createPreview(masterForPreview);
    changes.preview_file = preview.file;
    changes.preview_duration = preview.duration;
    changes.waveform = JSON.stringify(preview.waveform);
  }
  if (files.artwork) {
    changes.artwork = await audio.processArtwork(files.artwork[0].path);
    changes.artwork_source = 'upload';
    changes.artwork_original = null; // a fresh upload supersedes any kept original
  }
  if (files.stems) {
    const name = `stems-${token(12)}.zip`;
    fs.copyFileSync(files.stems[0].path, path.join(config.paths.private, name));
    changes.stems_zip = name;
  }
  // Remove replaced files.
  if (beat) {
    for (const [col, dir] of [['master_mp3', config.paths.private], ['master_wav', config.paths.private], ['preview_file', config.paths.media], ['artwork', config.paths.media], ['artwork_original', config.paths.media], ['stems_zip', config.paths.private]]) {
      if (col in changes && beat[col] && beat[col] !== changes[col]) audio.removeFile(dir, beat[col]);
    }
  }
  return changes;
}

function saveBeatLicenses(beatId, licenseValues, adminEmail, tiersById) {
  const d = db.get();
  const current = Object.fromEntries(d.prepare('SELECT * FROM beat_licenses WHERE beat_id = ?').all(beatId).map((r) => [r.license_id, r]));
  const upsert = d.prepare(`INSERT INTO beat_licenses (beat_id, license_id, enabled, price_cents) VALUES (?, ?, ?, ?)
    ON CONFLICT(beat_id, license_id) DO UPDATE SET enabled = excluded.enabled, price_cents = excluded.price_cents`);
  for (const lv of licenseValues) {
    const before = current[lv.license_id];
    const name = tiersById[lv.license_id].name;
    logChange(adminEmail, 'beat', beatId, `license "${name}" offered`, before ? (before.enabled ? 'yes' : 'no') : 'no', lv.enabled ? 'yes' : 'no');
    logChange(adminEmail, 'beat', beatId, `license "${name}" price override`, before ? before.price_cents : null, lv.price_cents);
    upsert.run(beatId, lv.license_id, lv.enabled, lv.price_cents);
  }
}

/* ---------- Dashboard ---------- */

router.get('/', (req, res) => {
  const d = db.get();
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  res.locals.meta.title = `Dashboard | Admin`;
  res.render('admin/dashboard', {
    days,
    metrics: events.metrics(days),
    counts: d.prepare("SELECT status, COUNT(*) AS n FROM beats GROUP BY status").all(),
    recentOrders: d.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 8').all(),
    topBeats: d.prepare("SELECT id, title, plays, sales, status FROM beats ORDER BY plays DESC LIMIT 5").all(),
    unread: d.prepare('SELECT COUNT(*) AS n FROM messages WHERE handled = 0').get().n,
    attention: d.prepare("SELECT * FROM orders WHERE status = 'paid' AND (delivery_status != 'sent' OR admin_note != '') ORDER BY id DESC LIMIT 10").all(),
  });
});

/* ---------- Beats ---------- */

router.get('/beats', (req, res) => {
  const status = ['draft', 'published', 'unpublished', 'archived', 'sold'].includes(req.query.status) ? req.query.status : '';
  const q = str(req.query.q, 100);
  const where = [];
  const params = [];
  if (status) { where.push('status = ?'); params.push(status); } else where.push("status != 'archived'");
  if (q) { where.push('(title LIKE ? OR producer LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  const beats = db.get().prepare(`SELECT * FROM beats WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC`).all(...params);
  res.locals.meta.title = 'Beats | Admin';
  res.render('admin/beats', { beats, status, q });
});

function renderBeatForm(res, { beat, values, licenseValues, errors, status = 200 }) {
  const tiers = catalog.allTiers();
  res.status(status);
  res.locals.meta.title = `${beat ? 'Edit ' + beat.title : 'New beat'} | Admin`;
  const history = beat ? db.get().prepare("SELECT * FROM change_log WHERE entity_type = 'beat' AND entity_id = ? ORDER BY id DESC LIMIT 30").all(beat.id) : [];
  res.render('admin/beat-form', { beat, values, licenseValues, tiers, errors, keys: KEYS, history, facets: catalog.facets() });
}

router.get('/beats/new', (req, res) => {
  const tiers = catalog.allTiers();
  renderBeatForm(res, {
    beat: null,
    values: { producer: res.locals.settings.producer_name, featured: 0 },
    licenseValues: tiers.map((t) => ({ license_id: t.id, enabled: t.active ? 1 : 0, price_cents: null })),
    errors: {},
  });
});

router.post('/beats', upload, async (req, res, next) => {
  try {
    const tiers = catalog.allTiers();
    const values = beatFormValues(req.body);
    const licenseValues = licenseFormValues(req.body, tiers);
    const errors = validateBeat(values);
    if (licenseValues.some((l) => l.priceInvalid)) errors.licenses = 'Prices must be numbers like 29.99.';
    if (Object.keys(errors).length) return renderBeatForm(res, { beat: null, values, licenseValues, errors, status: 422 });

    let changes;
    try { changes = await processUploads(req, null); } catch (e) {
      errors.upload = `Could not process the upload: ${e.message.split('\n')[0]}`;
      return renderBeatForm(res, { beat: null, values, licenseValues, errors, status: 422 });
    }
    const all = { ...values, ...changes, slug: uniqueSlug(values.title) };
    const cols = Object.keys(all);
    const info = db.get().prepare(`INSERT INTO beats (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => all[c]));
    const id = Number(info.lastInsertRowid);
    logChange(req.admin.email, 'beat', id, 'created', null, values.title);
    saveBeatLicenses(id, licenseValues, req.admin.email, Object.fromEntries(tiers.map((t) => [t.id, t])));
    res.redirect(303, `/admin/beats/${id}?saved=1`);
  } catch (e) { next(e); } finally { cleanupUploads(req); }
});

router.get('/beats/:id', (req, res, next) => {
  const beat = catalog.byId(Number(req.params.id));
  if (!beat) return next();
  const tiers = catalog.allTiers();
  const current = Object.fromEntries(db.get().prepare('SELECT * FROM beat_licenses WHERE beat_id = ?').all(beat.id).map((r) => [r.license_id, r]));
  renderBeatForm(res, {
    beat,
    values: beat,
    licenseValues: tiers.map((t) => ({ license_id: t.id, enabled: current[t.id] ? current[t.id].enabled : 0, price_cents: current[t.id] ? current[t.id].price_cents : null })),
    errors: {},
  });
});

router.post('/beats/:id', upload, async (req, res, next) => {
  try {
    const beat = catalog.byId(Number(req.params.id));
    if (!beat) return next();
    const tiers = catalog.allTiers();
    const values = beatFormValues(req.body);
    const licenseValues = licenseFormValues(req.body, tiers);
    const errors = validateBeat(values);
    if (licenseValues.some((l) => l.priceInvalid)) errors.licenses = 'Prices must be numbers like 29.99.';
    if (Object.keys(errors).length) return renderBeatForm(res, { beat, values: { ...beat, ...values }, licenseValues, errors, status: 422 });

    let changes;
    try { changes = await processUploads(req, beat); } catch (e) {
      errors.upload = `Could not process the upload: ${e.message.split('\n')[0]}`;
      return renderBeatForm(res, { beat, values: { ...beat, ...values }, licenseValues, errors, status: 422 });
    }
    if (req.body.remove_stems === '1' && !changes.stems_zip && beat.stems_zip) {
      audio.removeFile(config.paths.private, beat.stems_zip);
      changes.stems_zip = null;
    }
    const all = { ...values, ...changes };
    for (const field of ['title', 'bpm', 'musical_key', 'genre', 'mood']) logChange(req.admin.email, 'beat', beat.id, field, beat[field], all[field]);
    if (changes.master_wav !== undefined || changes.master_mp3 !== undefined) logChange(req.admin.email, 'beat', beat.id, 'audio', 'previous file', 'new upload');
    if ('stems_zip' in changes) logChange(req.admin.email, 'beat', beat.id, 'stems', beat.stems_zip ? 'present' : 'none', changes.stems_zip ? 'new upload' : 'removed');
    const cols = Object.keys(all);
    db.get().prepare(`UPDATE beats SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...cols.map((c) => all[c]), beat.id);
    saveBeatLicenses(beat.id, licenseValues, req.admin.email, Object.fromEntries(tiers.map((t) => [t.id, t])));
    res.redirect(303, `/admin/beats/${beat.id}?saved=1`);
  } catch (e) { next(e); } finally { cleanupUploads(req); }
});

router.post('/beats/:id/status', (req, res, next) => {
  const beat = catalog.byId(Number(req.params.id));
  if (!beat) return next();
  const action = req.body.action;
  const target = { publish: 'published', unpublish: 'unpublished', archive: 'archived', restore: 'unpublished' }[action];
  if (!target) return next(Object.assign(new Error('Unknown action.'), { status: 400 }));
  if (target === 'published') {
    const problems = [];
    if (!beat.preview_file) problems.push('upload audio so a preview can be generated');
    if (!catalog.licensesForBeat(beat.id).length) problems.push('offer at least one active license');
    if (beat.status === 'sold') problems.push('this beat was sold exclusively; it cannot be republished');
    if (problems.length) {
      return renderBeatForm(res, {
        beat, values: beat,
        licenseValues: catalog.allTiers().map((t) => {
          const r = db.get().prepare('SELECT * FROM beat_licenses WHERE beat_id = ? AND license_id = ?').get(beat.id, t.id);
          return { license_id: t.id, enabled: r ? r.enabled : 0, price_cents: r ? r.price_cents : null };
        }),
        errors: { status: `Can't publish yet: ${problems.join('; ')}.` }, status: 422,
      });
    }
  }
  db.get().prepare(`UPDATE beats SET status = ?, updated_at = datetime('now'), published_at = CASE WHEN ? = 'published' THEN COALESCE(published_at, datetime('now')) ELSE published_at END WHERE id = ?`)
    .run(target, target, beat.id);
  logChange(req.admin.email, 'beat', beat.id, 'status', beat.status, target);
  res.redirect(303, `/admin/beats/${beat.id}?saved=1`);
});

/* ---------- AI cover art ---------- */

function loadBeat(req, res, next) {
  const beat = catalog.byId(Number(req.params.id));
  if (!beat) return next('route');
  req.beat = beat;
  next();
}

function renderArt(req, res, { values = {}, errors = {}, status = 200 } = {}) {
  const beat = req.beat;
  const generations = artgen.forBeat(beat.id);
  const latest = generations[0];
  res.status(status);
  res.locals.meta.title = `Cover art: ${beat.title} | Admin`;
  res.render('admin/art', {
    beat,
    generations,
    pending: generations.some((g) => g.status === 'queued' || g.status === 'running'),
    values: {
      prompt: values.prompt ?? latest?.prompt ?? `${beat.mood} ${beat.genre.toLowerCase()} cover for a beat called "${beat.title}"`,
      style: values.style ?? latest?.style ?? 'abstract',
      aspect: values.aspect ?? latest?.aspect ?? 'square',
    },
    errors,
    styles: artgen.STYLES,
    aspects: artgen.ASPECTS,
    maxPrompt: artgen.MAX_PROMPT,
    usage: artgen.usage(),
    done: req.query.done,
  });
}

router.get('/beats/:id/art', loadBeat, (req, res) => {
  const refine = req.query.refine ? artgen.byId(Number(req.query.refine)) : null;
  renderArt(req, res, { values: refine && refine.beat_id === req.beat.id ? refine : {} });
});

router.post('/beats/:id/art', loadBeat, (req, res) => {
  const values = { prompt: str(req.body.prompt, artgen.MAX_PROMPT + 50), style: str(req.body.style, 30), aspect: str(req.body.aspect, 30) };
  const errors = artgen.validate(values);
  if (Object.keys(errors).length) return renderArt(req, res, { values, errors, status: 422 });
  artgen.start({ beatId: req.beat.id, ...values, adminEmail: req.admin.email, visitor: req.visitorId });
  res.redirect(303, `/admin/beats/${req.beat.id}/art#results`);
});

router.post('/beats/:id/art/:gen/retry', loadBeat, (req, res, next) => {
  const g = artgen.byId(Number(req.params.gen));
  if (!g || g.beat_id !== req.beat.id) return next();
  const values = { prompt: g.prompt, style: g.style, aspect: g.aspect };
  const errors = artgen.validate(values);
  if (Object.keys(errors).length) return renderArt(req, res, { values, errors, status: 422 });
  artgen.start({ beatId: req.beat.id, ...values, adminEmail: req.admin.email, visitor: req.visitorId });
  res.redirect(303, `/admin/beats/${req.beat.id}/art#results`);
});

// Live status for the progress indicator.
router.get('/beats/:id/art/:gen/status', loadBeat, (req, res, next) => {
  const g = artgen.byId(Number(req.params.gen));
  if (!g || g.beat_id !== req.beat.id) return next();
  res.json({ status: g.status, error: g.error, images: g.imageList.length });
});

// Admin-only image delivery: generated art is never public until confirmed.
router.get('/beats/:id/art/:gen/image/:index', loadBeat, (req, res, next) => {
  const g = artgen.byId(Number(req.params.gen));
  if (!g || g.beat_id !== req.beat.id) return next();
  const file = artgen.imagePath(g, Number(req.params.index));
  if (!file || !fs.existsSync(file)) return next();
  if (req.query.download === '1') {
    return res.download(file, `${slugify(req.beat.title)}-cover-${g.id}-${Number(req.params.index) + 1}.webp`);
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(file);
});

// Step 1 of saving: show the current cover next to the chosen image.
router.get('/beats/:id/art/:gen/use/:index', loadBeat, (req, res, next) => {
  const g = artgen.byId(Number(req.params.gen));
  const index = Number(req.params.index);
  if (!g || g.beat_id !== req.beat.id || g.status !== 'done' || !g.imageList[index]) return next();
  res.locals.meta.title = `Confirm cover: ${req.beat.title} | Admin`;
  res.render('admin/art-confirm', { beat: req.beat, g, index });
});

// Step 2: the admin confirms, and only now does the image become public.
router.post('/beats/:id/art/:gen/use/:index', loadBeat, async (req, res, next) => {
  try {
    const g = artgen.byId(Number(req.params.gen));
    const index = Number(req.params.index);
    if (!g || g.beat_id !== req.beat.id || g.status !== 'done') return next();
    if (req.body.confirm !== 'yes') return res.redirect(303, `/admin/beats/${req.beat.id}/art/${g.id}/use/${index}`);
    await artgen.saveAsCover(g, index, req.beat, req.admin.email, req.visitorId);
    res.redirect(303, `/admin/beats/${req.beat.id}/art?done=saved`);
  } catch (e) { next(e); }
});

router.post('/beats/:id/art/restore', loadBeat, (req, res) => {
  artgen.restoreOriginal(req.beat, req.admin.email);
  res.redirect(303, `/admin/beats/${req.beat.id}/art?done=restored`);
});

/* ---------- License tiers ---------- */

const FILE_KINDS = ['mp3', 'wav', 'stems'];

function tierFormValues(body) {
  const files = FILE_KINDS.filter((k) => body[`file_${k}`] === '1');
  return {
    name: str(body.name, 60),
    summary: str(body.summary, 200),
    price_cents: parseMoney(body.price),
    files: JSON.stringify(files),
    copies_limit: intOrNull(body.copies_limit),
    streams_limit: intOrNull(body.streams_limit),
    music_videos: intOrNull(body.music_videos),
    radio: body.radio === '1' ? 1 : 0,
    live_performances: body.live_performances === '1' ? 1 : 0,
    rights_text: str(body.rights_text, 3000),
    restrictions_text: str(body.restrictions_text, 3000),
    exclusive: body.exclusive === '1' ? 1 : 0,
    sort_order: intOrNull(body.sort_order) || 0,
    active: body.active === '1' ? 1 : 0,
  };
}

function validateTier(v) {
  const errors = {};
  if (!v.name) errors.name = 'Enter a license name.';
  if (v.price_cents === null) errors.price = 'Enter a price like 29.99.';
  if (v.files === '[]') errors.files = 'Choose at least one file the buyer receives.';
  for (const f of ['copies_limit', 'streams_limit', 'music_videos']) if (v[f] !== null && v[f] < 0) errors[f] = 'Use a positive number, or leave blank for unlimited.';
  return errors;
}

router.get('/licenses', (req, res) => {
  res.locals.meta.title = 'Licenses | Admin';
  const usage = Object.fromEntries(db.get().prepare("SELECT license_id, COUNT(*) AS n FROM beat_licenses WHERE enabled = 1 GROUP BY license_id").all().map((r) => [r.license_id, r.n]));
  res.render('admin/licenses', { tiers: catalog.allTiers(), usage });
});

function renderTierForm(res, { tier, values, errors, status = 200 }) {
  res.status(status);
  res.locals.meta.title = `${tier ? 'Edit ' + tier.name : 'New license'} | Admin`;
  const history = tier ? db.get().prepare("SELECT * FROM change_log WHERE entity_type = 'license' AND entity_id = ? ORDER BY id DESC LIMIT 30").all(tier.id) : [];
  let fileList = [];
  try { fileList = JSON.parse(values.files || '[]'); } catch { /* keep empty */ }
  res.render('admin/license-form', { tier, values: { ...values, fileList }, errors, history });
}

router.get('/licenses/new', (req, res) => {
  renderTierForm(res, { tier: null, values: { files: '["mp3"]', active: 1, live_performances: 1, sort_order: 0 }, errors: {} });
});

router.post('/licenses', (req, res) => {
  const v = tierFormValues(req.body);
  const errors = validateTier(v);
  if (Object.keys(errors).length) return renderTierForm(res, { tier: null, values: { ...v, price_input: req.body.price }, errors, status: 422 });
  const cols = Object.keys(v);
  const info = db.get().prepare(`INSERT INTO license_tiers (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => v[c]));
  logChange(req.admin.email, 'license', Number(info.lastInsertRowid), 'created', null, v.name);
  logChange(req.admin.email, 'license', Number(info.lastInsertRowid), 'price_cents', null, v.price_cents);
  res.redirect(303, '/admin/licenses?saved=1');
});

router.get('/licenses/:id', (req, res, next) => {
  const tier = db.get().prepare('SELECT * FROM license_tiers WHERE id = ?').get(Number(req.params.id));
  if (!tier) return next();
  renderTierForm(res, { tier, values: tier, errors: {} });
});

router.post('/licenses/:id', (req, res, next) => {
  const tier = db.get().prepare('SELECT * FROM license_tiers WHERE id = ?').get(Number(req.params.id));
  if (!tier) return next();
  const v = tierFormValues(req.body);
  const errors = validateTier(v);
  if (Object.keys(errors).length) return renderTierForm(res, { tier, values: { ...v, price_input: req.body.price }, errors, status: 422 });
  for (const [k, val] of Object.entries(v)) logChange(req.admin.email, 'license', tier.id, k, tier[k], val);
  const cols = Object.keys(v);
  db.get().prepare(`UPDATE license_tiers SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...cols.map((c) => v[c]), tier.id);
  res.redirect(303, `/admin/licenses/${tier.id}?saved=1`);
});

/* ---------- Orders ---------- */

router.get('/orders', (req, res) => {
  const status = ['pending', 'paid', 'failed', 'canceled', 'refunded'].includes(req.query.status) ? req.query.status : '';
  const q = str(req.query.q, 100);
  const where = ['1 = 1'];
  const params = [];
  if (status) { where.push('status = ?'); params.push(status); }
  if (q) { where.push('(number LIKE ? OR email LIKE ? OR name LIKE ? OR beat_title LIKE ?)'); params.push(...Array(4).fill(`%${q}%`)); }
  const list = db.get().prepare(`SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 200`).all(...params);
  res.locals.meta.title = 'Orders | Admin';
  res.render('admin/orders', { orders: list, status, q });
});

router.get('/orders/:id', (req, res, next) => {
  const order = orders.byId(Number(req.params.id));
  if (!order) return next();
  res.locals.meta.title = `Order ${order.number} | Admin`;
  res.locals.flash = { saved: 'Changes saved.', regenerated: 'New download links issued; old links revoked.', resent: 'Confirmation email sent again.', refunded: 'Order marked refunded and links revoked.' }[req.query.done] || res.locals.flash;
  res.render('admin/order', { order, links: orders.links(order.id), beat: catalog.byId(order.beat_id) });
});

router.post('/orders/:id/:action', async (req, res, next) => {
  try {
    const order = orders.byId(Number(req.params.id));
    if (!order) return next();
    const done = (k) => res.redirect(303, `/admin/orders/${order.id}?done=${k}`);
    switch (req.params.action) {
      case 'regenerate': {
        const missing = orders.regenerateLinks(order.id);
        logChange(req.admin.email, 'order', order.id, 'download links', 'revoked', missing.length ? `reissued (missing: ${missing.join(', ')})` : 'reissued');
        return done('regenerated');
      }
      case 'resend':
        await orders.sendConfirmation(orders.byId(order.id));
        logChange(req.admin.email, 'order', order.id, 'confirmation email', null, 'resent');
        return done('resent');
      case 'revoke-link':
        orders.revokeLink(Number(req.body.link_id));
        logChange(req.admin.email, 'order', order.id, 'download link', String(req.body.link_id), 'revoked');
        return done('saved');
      case 'refund':
        if (order.status !== 'paid') throw Object.assign(new Error('Only paid orders can be marked refunded.'), { status: 400 });
        db.get().prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").run(order.id);
        db.get().prepare('UPDATE download_links SET revoked = 1 WHERE order_id = ?').run(order.id);
        logChange(req.admin.email, 'order', order.id, 'status', 'paid', 'refunded');
        return done('refunded');
      case 'note':
        db.get().prepare('UPDATE orders SET admin_note = ? WHERE id = ?').run(str(req.body.admin_note, 2000), order.id);
        return done('saved');
      default:
        return next();
    }
  } catch (e) { next(e); }
});

/* ---------- Change log, messages, settings ---------- */

router.get('/changes', (req, res) => {
  const type = ['beat', 'license', 'order', 'settings'].includes(req.query.type) ? req.query.type : '';
  const rows = db.get().prepare(`SELECT * FROM change_log ${type ? 'WHERE entity_type = ?' : ''} ORDER BY id DESC LIMIT 300`).all(...(type ? [type] : []));
  res.locals.meta.title = 'Change log | Admin';
  res.render('admin/changes', { rows, type });
});

router.get('/messages', (req, res) => {
  res.locals.meta.title = 'Messages | Admin';
  res.render('admin/messages', { messages: db.get().prepare('SELECT * FROM messages ORDER BY handled ASC, id DESC LIMIT 200').all() });
});

router.post('/messages/:id/handled', (req, res) => {
  db.get().prepare('UPDATE messages SET handled = 1 - handled WHERE id = ?').run(Number(req.params.id));
  res.redirect(303, '/admin/messages');
});

router.get('/settings', (req, res) => {
  res.locals.meta.title = 'Settings | Admin';
  res.render('admin/settings', { errors: {}, passwordMessage: req.query.password === '1' ? 'Password changed.' : null });
});

router.post('/settings', (req, res) => {
  const errors = {};
  const next = {
    producer_name: str(req.body.producer_name, 100),
    tagline: str(req.body.tagline, 200),
    producer_bio: str(req.body.producer_bio, 5000),
    contact_email: str(req.body.contact_email, 254),
    exclusive_after_sale: req.body.exclusive_after_sale === 'unlist' ? 'unlist' : 'show_sold',
  };
  if (!next.producer_name) errors.producer_name = 'Enter a producer name.';
  if (!isEmail(next.contact_email)) errors.contact_email = 'Enter a valid email address.';
  if (Object.keys(errors).length) {
    res.status(422);
    res.locals.settings = { ...res.locals.settings, ...next };
    res.locals.meta.title = 'Settings | Admin';
    return res.render('admin/settings', { errors, passwordMessage: null });
  }
  const current = db.settings();
  for (const [k, v] of Object.entries(next)) {
    if (k !== 'producer_bio') logChange(req.admin.email, 'settings', 0, k, current[k], v);
    db.setSetting(k, v);
  }
  res.redirect(303, '/admin/settings?saved=1');
});

router.post('/settings/password', (req, res) => {
  const admin = db.get().prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
  const errors = {};
  if (!auth.verifyPassword(String(req.body.current || ''), admin.password_hash)) errors.current = 'Your current password is not correct.';
  const pw = String(req.body.password || '');
  if (pw.length < 12) errors.password = 'Use at least 12 characters.';
  else if (pw !== String(req.body.confirm || '')) errors.confirm = 'The two new passwords do not match.';
  if (Object.keys(errors).length) {
    res.status(422);
    res.locals.meta.title = 'Settings | Admin';
    return res.render('admin/settings', { errors, passwordMessage: null });
  }
  db.get().prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(auth.hashPassword(pw), admin.id);
  logChange(req.admin.email, 'settings', 0, 'admin password', null, 'changed');
  res.redirect(303, '/admin/settings?password=1');
});

module.exports = router;
