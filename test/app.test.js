'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatstore-test-'));
Object.assign(process.env, {
  SKIP_DOTENV: '1', NODE_ENV: 'test', DATA_DIR: dataDir, SESSION_SECRET: 'test-secret',
  ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'correct-horse-battery', STRIPE_SECRET_KEY: '', QUIET_MAIL: '1',
  BASE_URL: 'http://localhost', CONTACT_TO: 'owner@test.local',
});

const { createApp } = require('../src/app');
const db = require('../src/db');

let server;
let base;

/** Minimal browser: keeps cookies, doesn't follow redirects. */
function client() {
  const jar = new Map();
  async function req(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + url, { ...opts, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }
  async function csrf(url = '/contact') {
    const html = await (await req(url)).text();
    return html.match(/name="csrf-token" content="([^"]+)"/)[1];
  }
  async function post(url, fields, token) {
    const body = new URLSearchParams({ _csrf: token, ...fields });
    return req(url, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  }
  return { req, csrf, post };
}

let admin;
let adminToken;
let beatId;
let tierIds;

before(async () => {
  const app = createApp();
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;

  admin = client();
  adminToken = await admin.csrf('/admin/login');
  const login = await admin.post('/admin/login', { email: 'admin@test.local', password: 'correct-horse-battery', next: '/admin' }, adminToken);
  assert.equal(login.status, 303);

  // Two tiers: a basic MP3 lease and an exclusive.
  for (const [name, price, extra] of [['Basic', '19.99', { file_mp3: '1' }], ['Exclusive', '300', { file_mp3: '1', file_wav: '1', exclusive: '1' }]]) {
    const r = await admin.post('/admin/licenses', { name, price, active: '1', live_performances: '1', copies_limit: '1000', restrictions_text: 'No Content ID', ...extra }, adminToken);
    assert.equal(r.status, 303);
  }
  tierIds = db.get().prepare('SELECT id FROM license_tiers ORDER BY id').all().map((r) => r.id);
});

after(() => {
  server?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('admin pages require sign-in', async () => {
  const anon = client();
  const res = await anon.req('/admin/beats');
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/admin\/login/);
});

test('wrong password is rejected', async () => {
  const c = client();
  const t = await c.csrf('/admin/login');
  const res = await c.post('/admin/login', { email: 'admin@test.local', password: 'nope' }, t);
  assert.equal(res.status, 401);
});

test('POST without a CSRF token is blocked', async () => {
  const res = await admin.req('/admin/licenses', { method: 'POST', body: new URLSearchParams({ name: 'X', price: '1', file_mp3: '1' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.status, 403);
});

test('admin uploads a beat; a tagged preview is generated and masters stay private', async () => {
  const wav = path.join(dataDir, 'in.wav');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=220:d=6', wav]);
  const form = new FormData();
  for (const [k, v] of Object.entries({ title: 'Test Beat', producer: 'Tester', genre: 'Trap', mood: 'Dark', bpm: '140', musical_key: 'A minor', tags: 'dark, 808', [`lic_${tierIds[0]}`]: '1', [`lic_${tierIds[1]}`]: '1', [`price_${tierIds[0]}`]: '24.99' })) form.append(k, v);
  form.append('audio', new Blob([fs.readFileSync(wav)], { type: 'audio/wav' }), 'in.wav');

  const noToken = await admin.req('/admin/beats', { method: 'POST', body: form });
  assert.equal(noToken.status, 403, 'multipart upload without token is blocked');

  const res = await admin.req(`/admin/beats?_csrf=${encodeURIComponent(adminToken)}`, { method: 'POST', body: form });
  assert.equal(res.status, 303, await res.text());
  const beat = db.get().prepare("SELECT * FROM beats WHERE title = 'Test Beat'").get();
  beatId = beat.id;
  assert.equal(beat.status, 'draft');
  assert.ok(beat.preview_file && beat.master_wav && beat.master_mp3);
  assert.ok(fs.existsSync(path.join(dataDir, 'private', beat.master_wav)));
  assert.equal((await admin.req(`/media/${beat.master_wav}`)).status, 404, 'masters are not served publicly');
  const preview = await admin.req(`/media/${beat.preview_file}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'audio/mpeg');

  // Price override is recorded in the change log.
  const log = db.get().prepare("SELECT * FROM change_log WHERE entity_type = 'beat' AND entity_id = ? AND field LIKE '%price%' AND new_value = '2499'").get(beatId);
  assert.ok(log);
});

test('draft beats are hidden until published', async () => {
  const anon = client();
  assert.equal((await anon.req('/beats/test-beat')).status, 404);
  const r = await admin.post(`/admin/beats/${beatId}/status`, { action: 'publish' }, adminToken);
  assert.equal(r.status, 303);
  const page = await anon.req('/beats/test-beat');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /\$24\.99/);
  assert.match(html, /Preview/);
});

test('catalog search, filters and sorting', async () => {
  const anon = client();
  assert.match(await (await anon.req('/beats?q=test')).text(), /Test Beat/);
  assert.match(await (await anon.req('/beats?genre=trap&bpm_min=130&bpm_max=150&key=A+minor')).text(), /Test Beat/);
  assert.doesNotMatch(await (await anon.req('/beats?bpm_max=100')).text(), /Test Beat/);
  assert.match(await (await anon.req('/beats?q=%25')).text(), /No beats match/);
  const partial = await (await anon.req('/beats?partial=1&sort=price_asc')).text();
  assert.match(partial, /^<li>/);
});

test('checkout validates input, and unpaid orders release no downloads', async () => {
  const buyer = client();
  const t = await buyer.csrf('/beats/test-beat');
  const summary = await (await buyer.req(`/checkout?beat=test-beat&license=${tierIds[0]}`)).text();
  for (const re of [/Producer<\/dt><dd>Tester/, /Files included<\/dt><dd>MP3/, /Taxes &amp; fees<\/dt><dd>\$0\.00/, /Rights &amp; limits/, /No Content ID/, /1,000 copies/]) assert.match(summary, re);
  const bad = await buyer.post('/checkout', { beat: 'test-beat', license: String(tierIds[0]), email: 'nope' }, t);
  assert.equal(bad.status, 422);
  const ok = await buyer.post('/checkout', { beat: 'test-beat', license: String(tierIds[0]), email: 'Fan@Example.com', name: 'Ada Artist', country: 'Ghana', agree: 'yes' }, t);
  assert.equal(ok.status, 303);
  const demoUrl = ok.headers.get('location');
  assert.match(demoUrl, /^\/checkout\/demo\//);
  const accessToken = demoUrl.split('/').pop();

  const order = db.get().prepare('SELECT * FROM orders WHERE access_token = ?').get(accessToken);
  assert.equal(order.price_cents, 2499);
  assert.equal(order.status, 'pending');
  assert.equal(order.email, 'fan@example.com');
  const pending = await (await buyer.req(`/orders/${accessToken}`)).text();
  assert.match(pending, /Waiting for payment/);
  assert.doesNotMatch(pending, /\/download\//);

  await buyer.post(demoUrl, { outcome: 'fail' }, t);
  assert.match(await (await buyer.req(`/orders/${accessToken}`)).text(), /Payment failed/);
  assert.equal(db.get().prepare('SELECT COUNT(*) AS n FROM download_links WHERE order_id = ?').get(order.id).n, 0);
});

test('paid order gets expiring, limited download links and a confirmation email', async () => {
  const buyer = client();
  const t = await buyer.csrf('/beats/test-beat');
  const ok = await buyer.post('/checkout', { beat: 'test-beat', license: String(tierIds[0]), email: 'buyer@example.com', name: 'Buyer', country: 'UK', agree: 'yes' }, t);
  const demoUrl = ok.headers.get('location');
  const accessToken = demoUrl.split('/').pop();
  await buyer.post(demoUrl, { outcome: 'succeed' }, t);
  await buyer.post(demoUrl, { outcome: 'succeed' }, t); // idempotent

  const order = db.get().prepare('SELECT * FROM orders WHERE access_token = ?').get(accessToken);
  assert.equal(order.status, 'paid');
  assert.equal(order.delivery_status, 'sent');
  const links = db.get().prepare('SELECT * FROM download_links WHERE order_id = ?').all(order.id);
  assert.deepEqual(links.map((l) => l.file_kind), ['mp3'], 'Basic tier delivers MP3 only, once');
  assert.ok(fs.readdirSync(path.join(dataDir, 'outbox')).some((f) => f.includes('Receipt')));

  const page = await (await buyer.req(`/orders/${accessToken}`)).text();
  assert.match(page, /You're licensed/);
  for (const re of [/Order summary/, new RegExp(order.number), /Payment status/, />Paid</, /Purchase date/, /Files included/, /Taxes &amp; fees/, /Total paid/, /\$24\.99/, /10 downloads/]) assert.match(page, re);
  const mailFile = fs.readdirSync(path.join(dataDir, 'outbox')).filter((f) => f.includes('Receipt')).pop();
  const mailText = fs.readFileSync(path.join(dataDir, 'outbox', mailFile), 'utf8');
  for (const re of [new RegExp(order.number), /Payment status: Paid/, /Files included: MP3/, /Total paid:\s+\$24\.99/, /\/download\//, /expires on/]) assert.match(mailText, re);
  const dl = await client().req(`/download/${links[0].token}`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /test-beat-tester-mp3\.mp3/);
  await dl.arrayBuffer();

  // Expired link
  db.get().prepare("UPDATE download_links SET expires_at = '2000-01-01 00:00:00' WHERE id = ?").run(links[0].id);
  assert.equal((await client().req(`/download/${links[0].token}`)).status, 410);

  // Admin reissues: old link revoked, new link works.
  const r = await admin.post(`/admin/orders/${order.id}/regenerate`, {}, adminToken);
  assert.equal(r.status, 303);
  assert.equal((await client().req(`/download/${links[0].token}`)).status, 410);
  const fresh = db.get().prepare('SELECT * FROM download_links WHERE order_id = ? AND revoked = 0').get(order.id);
  const res = await client().req(`/download/${fresh.token}`);
  assert.equal(res.status, 200);
  await res.arrayBuffer();

  // Refund revokes access.
  await admin.post(`/admin/orders/${order.id}/refund`, {}, adminToken);
  assert.equal((await client().req(`/download/${fresh.token}`)).status, 403);
});

test('exclusive purchase takes the beat off sale', async () => {
  const buyer = client();
  const t = await buyer.csrf('/beats/test-beat');
  const ok = await buyer.post('/checkout', { beat: 'test-beat', license: String(tierIds[1]), email: 'ex@example.com', name: 'Ex', country: 'US', agree: 'yes' }, t);
  await buyer.post(ok.headers.get('location'), { outcome: 'succeed' }, t);
  const beat = db.get().prepare('SELECT * FROM beats WHERE id = ?').get(beatId);
  assert.equal(beat.status, 'sold');
  const page = await (await client().req('/beats/test-beat')).text();
  assert.match(page, /Sold exclusively/);
  assert.doesNotMatch(await (await client().req('/beats')).text(), /Test Beat/);
  const again = await client().req(`/checkout?beat=test-beat&license=${tierIds[0]}`);
  assert.equal(again.status, 404);
});

test('contact form stores messages', async () => {
  const c = client();
  const t = await c.csrf();
  const r = await c.post('/contact', { name: 'Sam', email: 'sam@example.com', body: 'Hello, do you do custom work?' }, t);
  assert.equal(r.status, 303);
  assert.equal(db.get().prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
});

test('SEO: sitemap, robots and security headers', async () => {
  const c = client();
  const robots = await (await c.req('/robots.txt')).text();
  assert.match(robots, /Disallow: \/admin/);
  const sitemap = await (await c.req('/sitemap.xml')).text();
  assert.match(sitemap, /\/beats\/test-beat/);
  const home = await c.req('/');
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
});

test('admin dashboard shows metrics', async () => {
  const res = await admin.req('/admin');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Completed purchases/);
});

test('buyers can get their order links re-sent without revealing whether an email has orders', async () => {
  const c = client();
  const t = await c.csrf('/orders/find');
  const before = fs.readdirSync(path.join(dataDir, 'outbox')).length;
  const known = await c.post('/orders/find', { email: 'ex@example.com' }, t);
  const unknown = await c.post('/orders/find', { email: 'nobody@example.com' }, t);
  assert.equal(known.status, 303);
  assert.equal(unknown.status, 303);
  assert.equal(known.headers.get('location'), unknown.headers.get('location'));
  const after = fs.readdirSync(path.join(dataDir, 'outbox'));
  assert.equal(after.length, before + 1, 'only the address with orders gets an email');
});

describe('AI cover art', () => {
  const artgen = require('../src/lib/artgen');
  const config = require('../src/config');
  let artBeat;

  async function generate(fields) {
    const res = await admin.post(`/admin/beats/${artBeat}/art`, { prompt: 'Neon city at night, rain', style: 'neon', aspect: 'square', ...fields }, adminToken);
    if (res.status === 303) await artgen.start.lastJob;
    return res;
  }
  const latest = () => artgen.forBeat(artBeat, 1)[0];

  before(async () => {
    // A fresh beat with uploaded artwork, so we can check it is preserved.
    const png = path.join(dataDir, 'art.png');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=300x300', '-frames:v', '1', png]);
    const form = new FormData();
    for (const [k, v] of Object.entries({ title: 'Art Beat', producer: 'Tester', genre: 'Lo-fi' })) form.append(k, v);
    form.append('artwork', new Blob([fs.readFileSync(png)], { type: 'image/png' }), 'art.png');
    const res = await admin.req(`/admin/beats?_csrf=${encodeURIComponent(adminToken)}`, { method: 'POST', body: form });
    assert.equal(res.status, 303);
    artBeat = Number(res.headers.get('location').match(/beats\/(\d+)/)[1]);
  });

  test('page explains limits, fees and usage rights before generating', async () => {
    const html = await (await admin.req(`/admin/beats/${artBeat}/art`)).text();
    for (const re of [/Before you generate/, /Limit:/, /Cost:/, /Usage rights:/, /Nothing goes public automatically/]) assert.match(html, re);
  });

  test('generates private variations, then saves one only after confirmation', async () => {
    assert.equal((await generate()).status, 303);
    const g = latest();
    assert.equal(g.status, 'done');
    assert.equal(g.imageList.length, config.ai.variations);
    const imgUrl = `/admin/beats/${artBeat}/art/${g.id}/image/0`;
    assert.equal((await admin.req(imgUrl)).status, 200);
    assert.equal((await client().req(imgUrl)).status, 302, 'generated images need admin sign-in');
    assert.equal((await client().req(`/media/${g.imageList[0]}`)).status, 404, 'not public before confirmation');
    assert.match((await admin.req(`${imgUrl}?download=1`)).headers.get('content-disposition'), /attachment/);

    const original = db.get().prepare('SELECT artwork FROM beats WHERE id = ?').get(artBeat).artwork;
    // Without the explicit confirmation nothing changes.
    await admin.post(`/admin/beats/${artBeat}/art/${g.id}/use/1`, {}, adminToken);
    assert.equal(db.get().prepare('SELECT artwork FROM beats WHERE id = ?').get(artBeat).artwork, original);
    const confirmPage = await (await admin.req(`/admin/beats/${artBeat}/art/${g.id}/use/1`)).text();
    assert.match(confirmPage, /uploaded artwork is kept/);
    assert.equal((await admin.post(`/admin/beats/${artBeat}/art/${g.id}/use/1`, { confirm: 'yes' }, adminToken)).status, 303);
    const beat = db.get().prepare('SELECT * FROM beats WHERE id = ?').get(artBeat);
    assert.notEqual(beat.artwork, original);
    assert.equal(beat.artwork_source, 'generated');
    assert.equal(beat.artwork_original, original);
    assert.equal((await client().req(`/media/${beat.artwork}`)).status, 200);
    assert.equal((await client().req(`/media/${original}`)).status, 200, 'original file kept');

    // Restore the upload.
    await admin.post(`/admin/beats/${artBeat}/art/restore`, {}, adminToken);
    const restored = db.get().prepare('SELECT * FROM beats WHERE id = ?').get(artBeat);
    assert.equal(restored.artwork, original);
    assert.equal(restored.artwork_source, 'upload');
    assert.ok(db.get().prepare("SELECT 1 FROM change_log WHERE entity_id = ? AND field = 'artwork'").get(artBeat));
  });

  test('non-square images can be downloaded but not used as the cover', async () => {
    await generate({ aspect: 'landscape' });
    const g = latest();
    assert.equal(g.status, 'done');
    const res = await admin.post(`/admin/beats/${artBeat}/art/${g.id}/use/0`, { confirm: 'yes' }, adminToken);
    assert.equal(res.status, 400);
  });

  test('content-policy blocks and failures are reported with retry', async () => {
    await generate({ prompt: 'something nsfw' });
    assert.equal(latest().status, 'blocked');
    assert.match(await (await admin.req(`/admin/beats/${artBeat}/art`)).text(), /Blocked by content policy/);

    const real = artgen.providers.demo.generate;
    artgen.providers.demo.generate = async () => { throw new Error('Provider timed out'); };
    try { await generate(); } finally { artgen.providers.demo.generate = real; }
    const failed = latest();
    assert.equal(failed.status, 'failed');
    const html = await (await admin.req(`/admin/beats/${artBeat}/art`)).text();
    assert.match(html, /Generation failed/);
    assert.match(html, /Retry/);
    const retry = await admin.post(`/admin/beats/${artBeat}/art/${failed.id}/retry`, {}, adminToken);
    assert.equal(retry.status, 303);
    await artgen.start.lastJob;
    assert.equal(latest().status, 'done');
  });

  test('validation and the daily limit', async () => {
    assert.equal((await admin.post(`/admin/beats/${artBeat}/art`, { prompt: '', style: 'neon', aspect: 'square' }, adminToken)).status, 422);
    assert.equal((await admin.post(`/admin/beats/${artBeat}/art`, { prompt: 'ok prompt', style: 'nope', aspect: 'square' }, adminToken)).status, 422);
    const limit = config.ai.dailyLimit;
    config.ai.dailyLimit = 1;
    try {
      const res = await admin.post(`/admin/beats/${artBeat}/art`, { prompt: 'Neon city', style: 'neon', aspect: 'square' }, adminToken);
      assert.equal(res.status, 422);
      assert.match(await res.text(), /daily limit/);
    } finally { config.ai.dailyLimit = limit; }
  });

  test('OpenAI adapter sends the prompt and maps moderation errors', async () => {
    const realFetch = global.fetch;
    const key = config.ai.openaiApiKey;
    config.ai.openaiApiKey = 'sk-test';
    let sent;
    try {
      global.fetch = async (url, opts) => {
        sent = { url, body: JSON.parse(opts.body), auth: opts.headers.Authorization };
        return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('img').toString('base64') }, { b64_json: Buffer.from('img2').toString('base64') }] }), { status: 200 });
      };
      const imgs = await artgen.providers.openai.generate({ prompt: 'Sunset', style: 'vintage', aspect: 'portrait', n: 2 });
      assert.equal(imgs.length, 2);
      assert.equal(sent.url, 'https://api.openai.com/v1/images/generations');
      assert.equal(sent.auth, 'Bearer sk-test');
      assert.equal(sent.body.size, '1024x1536');
      assert.equal(sent.body.n, 2);
      assert.match(sent.body.prompt, /Sunset.*vinyl/);

      global.fetch = async () => new Response(JSON.stringify({ error: { code: 'moderation_blocked', message: 'Rejected by the safety system' } }), { status: 400 });
      await assert.rejects(artgen.providers.openai.generate({ prompt: 'x', style: 'neon', aspect: 'square', n: 1 }), artgen.PolicyError);
    } finally {
      global.fetch = realFetch;
      config.ai.openaiApiKey = key;
    }
  });

  test('dashboard reports AI and purchase-detail metrics', async () => {
    const html = await (await admin.req('/admin')).text();
    assert.match(html, /AI art runs started \/ completed/);
    assert.match(html, /AI runs saved as a cover/);
    assert.match(html, /Purchase details → payment/);
  });
});
