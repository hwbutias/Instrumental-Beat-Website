'use strict';
const express = require('express');
const config = require('../config');
const db = require('../db');
const catalog = require('../lib/catalog');
const events = require('../lib/events');
const mail = require('../lib/mail');
const orders = require('../lib/orders');
const { str, isEmail } = require('../lib/util');

const router = express.Router();

router.get('/', (req, res) => {
  res.locals.meta.title = `${config.siteName} | Instrumental beats for artists`;
  res.render('home', {
    featured: catalog.featured(4),
    latest: catalog.newest(8),
    tiers: catalog.allTiers({ activeOnly: true }),
    facets: catalog.facets(),
  });
});

router.get('/beats', (req, res) => {
  const filters = catalog.parseFilters(req.query);
  const result = catalog.search(filters);
  const partial = req.query.partial === '1';
  if (!partial) {
    events.track('catalog_view', { visitor: req.visitorId });
    if (filters.q) events.track('search', { visitor: req.visitorId, meta: { q: filters.q } });
    if (filters.genre || filters.mood || filters.key || filters.bpmMin || filters.bpmMax) {
      events.track('filter', { visitor: req.visitorId, meta: { genre: filters.genre, mood: filters.mood, key: filters.key, bpmMin: filters.bpmMin, bpmMax: filters.bpmMax } });
    }
  }
  const qs = (overrides) => {
    const p = new URLSearchParams();
    const merged = { q: filters.q, genre: filters.genre, mood: filters.mood, key: filters.key, bpm_min: filters.bpmMin ?? '', bpm_max: filters.bpmMax ?? '', sort: filters.sort === 'newest' ? '' : filters.sort, page: '', ...overrides };
    for (const [k, v] of Object.entries(merged)) if (v !== '' && v !== null && v !== undefined) p.set(k, v);
    const s = p.toString();
    return s ? `?${s}` : '';
  };
  if (partial) return res.render('partials/beat-grid-items', { beats: result.beats, layout: false });

  res.locals.meta.title = filters.q ? `Search: ${filters.q} | ${config.siteName}` : `Beat catalog | ${config.siteName}`;
  res.locals.meta.description = `Browse and preview instrumental beats. Filter by genre, mood, tempo and key, then license instantly.`;
  // Filtered/paged variants point search engines at the main catalog page.
  res.locals.meta.canonical = filters.page > 1 ? `${config.baseUrl}/beats?page=${filters.page}` : `${config.baseUrl}/beats`;
  res.render('catalog', { filters, result, facets: catalog.facets(), qs });
});

router.get('/beats/:slug', (req, res, next) => {
  const settings = res.locals.settings;
  const beat = catalog.bySlug(req.params.slug);
  if (!catalog.isPublic(beat, settings)) return next();
  events.track('detail_view', { beatId: beat.id, visitor: req.visitorId });
  const tiers = catalog.licensesForBeat(beat.id).map((t) => ({ ...t, missing: orders.missingFiles(beat, t) }));
  res.locals.meta.title = `${beat.title} by ${beat.producer} | ${beat.bpm ? beat.bpm + ' BPM ' : ''}${beat.genre} beat`;
  res.locals.meta.description = (beat.description || `${beat.mood} ${beat.genre} instrumental by ${beat.producer}.`).slice(0, 160);
  res.locals.meta.image = beat.artwork ? `${config.baseUrl}/media/${beat.artwork}` : null;
  res.render('beat', {
    beat,
    tiers,
    related: catalog.related(beat, 4),
    selected: Number(req.query.license) || (tiers[0] && tiers[0].id),
  });
});

router.get('/about', (req, res) => {
  res.locals.meta.title = `About ${res.locals.settings.producer_name} | ${config.siteName}`;
  const stats = db.get().prepare("SELECT COUNT(*) AS beats FROM beats WHERE status = 'published'").get();
  res.render('about', { stats, latest: catalog.newest(4) });
});

router.get('/contact', (req, res) => {
  res.locals.meta.title = `Contact | ${config.siteName}`;
  res.render('contact', { values: {}, errors: {}, sent: req.query.sent === '1' });
});

router.post('/contact', async (req, res, next) => {
  try {
    const values = { name: str(req.body.name, 100), email: str(req.body.email, 254), subject: str(req.body.subject, 150), body: str(req.body.body, 5000), website: str(req.body.website, 100) };
    const errors = {};
    if (!values.name) errors.name = 'Enter your name.';
    if (!isEmail(values.email)) errors.email = 'Enter a valid email address, like name@example.com.';
    if (values.body.length < 10) errors.body = 'Write a message of at least 10 characters.';
    if (Object.keys(errors).length) {
      res.status(422);
      res.locals.meta.title = `Contact | ${config.siteName}`;
      return res.render('contact', { values, errors, sent: false });
    }
    // Honeypot: bots fill the hidden "website" field. Pretend success.
    if (!values.website) {
      db.get().prepare('INSERT INTO messages (name, email, subject, body) VALUES (?, ?, ?, ?)').run(values.name, values.email, values.subject, values.body);
      const to = res.locals.settings.contact_email;
      if (to) {
        mail.send({ to, replyTo: values.email, subject: `[Contact] ${values.subject || 'New message'} from ${values.name}`, text: `${values.name} <${values.email}>\n\n${values.body}` })
          .catch((e) => console.error('[contact] email failed', e.message));
      }
    }
    res.redirect(303, '/contact?sent=1');
  } catch (e) { next(e); }
});

router.get('/licenses', (req, res) => {
  res.locals.meta.title = `License terms & FAQ | ${config.siteName}`;
  res.locals.meta.description = 'Compare beat license tiers, what each includes, and answers to common questions.';
  res.render('licenses', { tiers: catalog.allTiers({ activeOnly: true }) });
});

router.get('/privacy', (req, res) => {
  res.locals.meta.title = `Privacy policy | ${config.siteName}`;
  res.render('privacy');
});

router.get('/terms', (req, res) => {
  res.locals.meta.title = `Terms of service | ${config.siteName}`;
  res.render('terms');
});

router.post('/api/events', (req, res) => {
  const type = str(req.body.type, 40);
  const beatId = Number(req.body.beat_id) || null;
  if (type === 'preview_start' && beatId) {
    const ok = db.get().prepare("UPDATE beats SET plays = plays + 1 WHERE id = ? AND status IN ('published','sold')").run(beatId);
    if (ok.changes) events.track('preview_start', { beatId, visitor: req.visitorId });
  }
  res.status(204).end();
});

router.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

router.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(
    ['User-agent: *', 'Disallow: /admin', 'Disallow: /checkout', 'Disallow: /orders/', 'Disallow: /download/', 'Disallow: /api/', '', `Sitemap: ${config.baseUrl}/sitemap.xml`, ''].join('\n')
  );
});

router.get('/sitemap.xml', (req, res) => {
  const settings = res.locals.settings;
  const statuses = settings.exclusive_after_sale === 'unlist' ? "('published')" : "('published','sold')";
  const beats = db.get().prepare(`SELECT slug, updated_at FROM beats WHERE status IN ${statuses} ORDER BY id`).all();
  const pages = ['/', '/beats', '/about', '/contact', '/licenses', '/privacy', '/terms'];
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const urls = [
    ...pages.map((p) => `<url><loc>${esc(config.baseUrl + p)}</loc></url>`),
    ...beats.map((b) => `<url><loc>${esc(`${config.baseUrl}/beats/${b.slug}`)}</loc><lastmod>${b.updated_at.slice(0, 10)}</lastmod></url>`),
  ];
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`);
});

module.exports = router;
