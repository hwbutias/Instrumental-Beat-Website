'use strict';
/**
 * AI cover-art generation.
 *
 * Generated images are written to data/private/generated and are only visible to
 * signed-in admins. Nothing is public until the admin confirms an image as a cover,
 * at which point it is copied into /media like an uploaded artwork.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');
const audio = require('./audio');
const events = require('./events');
const { token } = require('./util');

const STYLES = {
  photographic: { label: 'Photographic', hint: 'cinematic photograph, shallow depth of field, dramatic lighting' },
  illustration: { label: 'Illustration', hint: 'bold editorial illustration, clean shapes, rich color' },
  abstract: { label: 'Abstract', hint: 'abstract art, flowing gradients and textures, no text' },
  render3d: { label: '3D render', hint: 'glossy 3D render, studio lighting, octane style' },
  anime: { label: 'Anime', hint: 'anime key visual, vibrant, detailed background' },
  vintage: { label: 'Vintage vinyl', hint: '1970s vinyl record sleeve, film grain, faded print' },
  neon: { label: 'Neon / synthwave', hint: 'neon synthwave, night city glow, magenta and cyan' },
  minimal: { label: 'Minimal', hint: 'minimalist graphic design, flat color, lots of negative space' },
};

const ASPECTS = {
  square: { label: 'Square 1:1', note: 'Cover art', openai: '1024x1024', demo: [800, 800], cover: true },
  landscape: { label: 'Landscape 3:2', note: 'Banners, YouTube', openai: '1536x1024', demo: [1200, 800], cover: false },
  portrait: { label: 'Portrait 2:3', note: 'Stories, posters', openai: '1024x1536', demo: [800, 1200], cover: false },
};

const MAX_PROMPT = 600;

class PolicyError extends Error {}

function buildPrompt(prompt, style) {
  return `${prompt.trim()}. Style: ${STYLES[style].hint}. Album cover artwork for an instrumental music release. Do not include any text, letters, logos or watermarks.`;
}

/* ---------------- Providers ---------------- */

// A deliberately small list so the demo can show the content-policy state.
const DEMO_BLOCKLIST = /\b(gore|nude|naked|nsfw|blood|beheading|swastika)\b/i;

const providers = {
  demo: {
    name: 'Demo generator',
    isAi: false,
    async generate({ prompt, style, aspect, n }) {
      if (DEMO_BLOCKLIST.test(prompt)) throw new PolicyError('This prompt was blocked by the content policy.');
      const [w, h] = ASPECTS[aspect].demo;
      const hash = crypto.createHash('sha256').update(`${prompt}|${style}`).digest();
      const color = (i) => '0x' + hash.subarray(i, i + 3).toString('hex');
      const types = ['linear', 'radial', 'circular', 'spiral'];
      const out = [];
      for (let v = 0; v < n; v++) {
        const file = path.join(config.paths.tmp, `demo-${token(8)}.png`);
        const filter = style === 'minimal'
          ? `color=c=${color(v * 3)}:s=${w}x${h},drawbox=x=${w / 4}:y=${h / 4}:w=${w / 2}:h=${h / 2}:color=${color(v * 3 + 9)}:t=fill`
          : `gradients=s=${w}x${h}:c0=${color(v * 3)}:c1=${color(v * 3 + 9)}:c2=${color(v * 3 + 18)}:nb_colors=3:type=${types[(hash[v] + v) % 4]}:seed=${hash[v + 4]}`;
        const post = style === 'vintage' ? ',noise=alls=25:allf=t,eq=saturation=0.6' : style === 'neon' ? ',eq=saturation=1.8:contrast=1.2' : ',vignette=PI/5';
        await audio.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', filter + post, '-frames:v', '1', file]);
        out.push(fs.readFileSync(file));
        fs.rmSync(file, { force: true });
      }
      return out;
    },
  },

  openai: {
    name: 'OpenAI Images',
    isAi: true,
    async generate({ prompt, style, aspect, n }) {
      if (!config.ai.openaiApiKey) throw new Error('OPENAI_API_KEY is not set.');
      const res = await fetch('https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.ai.openaiApiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.ai.model, prompt: buildPrompt(prompt, style), n, size: ASPECTS[aspect].openai, quality: config.ai.quality }),
        signal: AbortSignal.timeout(180000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const code = body?.error?.code || '';
        const msg = body?.error?.message || `HTTP ${res.status}`;
        if (/moderation|content_policy|safety/i.test(code + ' ' + msg)) throw new PolicyError('The image provider declined this prompt under its content policy.');
        if (res.status === 429) throw new Error('The image provider is rate-limiting requests or your account is out of credit. Wait a minute and retry.');
        throw new Error(`The image provider returned an error: ${msg}`);
      }
      const images = (body.data || []).map((d) => d.b64_json && Buffer.from(d.b64_json, 'base64')).filter(Boolean);
      if (!images.length) throw new Error('The image provider returned no images.');
      return images;
    },
  },
};

function provider() {
  return providers[config.ai.provider] || providers.demo;
}

/* ---------------- Limits, fees, usage ---------------- */

function usage() {
  const used = db.get().prepare("SELECT COUNT(*) AS n FROM art_generations WHERE created_at >= datetime('now', '-1 day')").get().n;
  const p = provider();
  const cost = config.ai.costPerImageCents ?? (p.isAi ? 4 : 0);
  return {
    provider: p.name,
    isAi: p.isAi,
    variations: config.ai.variations,
    dailyLimit: config.ai.dailyLimit,
    used,
    remaining: Math.max(0, config.ai.dailyLimit - used),
    costPerImageCents: cost,
    costPerRunCents: cost * config.ai.variations,
  };
}

/* ---------------- Jobs ---------------- */

function hydrate(g) {
  if (!g) return g;
  try { g.imageList = JSON.parse(g.images); } catch { g.imageList = []; }
  g.styleLabel = STYLES[g.style]?.label || g.style;
  g.aspectInfo = ASPECTS[g.aspect] || ASPECTS.square;
  return g;
}

function byId(id) {
  return hydrate(db.get().prepare('SELECT * FROM art_generations WHERE id = ?').get(id));
}

function forBeat(beatId, limit = 12) {
  return db.get().prepare('SELECT * FROM art_generations WHERE beat_id = ? ORDER BY id DESC LIMIT ?').all(beatId, limit).map(hydrate);
}

function validate({ prompt, style, aspect }) {
  const errors = {};
  if (!prompt || prompt.trim().length < 3) errors.prompt = 'Describe the artwork in a few words.';
  else if (prompt.length > MAX_PROMPT) errors.prompt = `Keep the prompt under ${MAX_PROMPT} characters.`;
  if (!STYLES[style]) errors.style = 'Choose a style.';
  if (!ASPECTS[aspect]) errors.aspect = 'Choose an aspect ratio.';
  if (usage().remaining <= 0) errors.limit = `The daily limit of ${config.ai.dailyLimit} generations has been reached. Try again tomorrow.`;
  return errors;
}

/** Create a generation and run it in the background. Returns the new row. */
function start({ beatId, prompt, style, aspect, adminEmail, visitor }) {
  const p = config.ai.provider in providers ? config.ai.provider : 'demo';
  const info = db.get().prepare('INSERT INTO art_generations (beat_id, prompt, style, aspect, provider, admin_email) VALUES (?, ?, ?, ?, ?, ?)')
    .run(beatId, prompt.trim(), style, aspect, p, adminEmail);
  const id = Number(info.lastInsertRowid);
  events.track('ai_generation_start', { beatId, visitor, meta: { generation: id, style, aspect } });
  const job = run(id, visitor);
  start.lastJob = job; // exposed for tests
  return byId(id);
}

async function run(id, visitor) {
  const d = db.get();
  const g = byId(id);
  d.prepare("UPDATE art_generations SET status = 'running' WHERE id = ?").run(id);
  try {
    const images = await provider().generate({ prompt: g.prompt, style: g.style, aspect: g.aspect, n: config.ai.variations });
    const names = [];
    for (const buf of images) {
      const name = `gen-${id}-${token(10)}.webp`;
      const tmp = path.join(config.paths.tmp, `${name}.src`);
      fs.writeFileSync(tmp, buf);
      // Normalise to compressed WebP at the generated size.
      await audio.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', tmp, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '85', path.join(config.paths.generated, name)]);
      fs.rmSync(tmp, { force: true });
      names.push(name);
    }
    d.prepare("UPDATE art_generations SET status = 'done', images = ?, finished_at = datetime('now') WHERE id = ?").run(JSON.stringify(names), id);
    events.track('ai_generation_complete', { beatId: g.beat_id, visitor, meta: { generation: id, images: names.length } });
  } catch (e) {
    const blocked = e instanceof PolicyError;
    if (!blocked) console.error(`[artgen] generation ${id} failed:`, e.message);
    d.prepare("UPDATE art_generations SET status = ?, error = ?, finished_at = datetime('now') WHERE id = ?")
      .run(blocked ? 'blocked' : 'failed', e.message.slice(0, 500), id);
  }
}

function imagePath(g, index) {
  const name = g.imageList[index];
  return name ? path.join(config.paths.generated, path.basename(name)) : null;
}

/**
 * Make a generated image the beat's cover. The previously uploaded artwork is kept
 * (artwork_original) so it can be restored.
 */
async function saveAsCover(g, index, beat, adminEmail, visitor) {
  if (!g.aspectInfo.cover) throw Object.assign(new Error('Only square images can be used as cover art. Download this one instead.'), { status: 400 });
  const src = imagePath(g, index);
  if (!src || !fs.existsSync(src)) throw Object.assign(new Error('That image no longer exists.'), { status: 404 });
  const name = await audio.processArtwork(src);
  const d = db.get();
  db.tx(() => {
    const fresh = d.prepare('SELECT artwork, artwork_source, artwork_original FROM beats WHERE id = ?').get(beat.id);
    let original = fresh.artwork_original;
    if (fresh.artwork_source === 'upload' && fresh.artwork) original = fresh.artwork; // keep the upload
    else if (fresh.artwork && fresh.artwork !== original) audio.removeFile(config.paths.media, fresh.artwork); // replace a previous generated cover
    d.prepare("UPDATE beats SET artwork = ?, artwork_source = 'generated', artwork_original = ?, updated_at = datetime('now') WHERE id = ?").run(name, original, beat.id);
    d.prepare('UPDATE art_generations SET saved_index = ? WHERE id = ?').run(index, g.id);
    d.prepare("INSERT INTO change_log (entity_type, entity_id, field, old_value, new_value, admin_email) VALUES ('beat', ?, 'artwork', ?, ?, ?)")
      .run(beat.id, fresh.artwork_source === 'upload' ? (fresh.artwork ? 'uploaded artwork' : 'none') : 'generated artwork', `AI cover (generation #${g.id}, image ${index + 1})`, adminEmail);
  });
  events.track('ai_cover_saved', { beatId: beat.id, visitor, meta: { generation: g.id, index } });
}

function restoreOriginal(beat, adminEmail) {
  if (beat.artwork_source !== 'generated') return false;
  const d = db.get();
  if (beat.artwork) audio.removeFile(config.paths.media, beat.artwork);
  d.prepare("UPDATE beats SET artwork = ?, artwork_source = 'upload', artwork_original = NULL, updated_at = datetime('now') WHERE id = ?").run(beat.artwork_original, beat.id);
  d.prepare("INSERT INTO change_log (entity_type, entity_id, field, old_value, new_value, admin_email) VALUES ('beat', ?, 'artwork', 'AI cover', ?, ?)")
    .run(beat.id, beat.artwork_original ? 'restored uploaded artwork' : 'none', adminEmail);
  return true;
}

module.exports = { PolicyError, run, STYLES, ASPECTS, MAX_PROMPT, providers, provider, usage, byId, forBeat, validate, start, imagePath, saveAsCover, restoreOriginal, buildPrompt };
