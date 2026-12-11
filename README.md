# Instrumental Beat Website

A beat store where artists discover, preview and license instrumental beats, built from the
*Instrumental Beat Website PRD v1.0* (single producer, online checkout, automatic delivery).

Node.js + Express with server-rendered pages (indexable by search engines), SQLite (built into
Node 22), ffmpeg for audio and artwork processing, and Stripe Checkout for payments.

## Quick start

Requirements: **Node.js 22.13+** and **ffmpeg / ffprobe** on the PATH.

```bash
npm install
cp .env.example .env        # then set ADMIN_EMAIL / ADMIN_PASSWORD
npm run seed                # 4 license tiers + 14 demo beats (audio & artwork are synthesised)
npm start                   # http://localhost:3000
```

Admin: <http://localhost:3000/admin> with the `ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env`
(the account is created on first start). `npm run seed -- --reset` wipes `data/` and reseeds.

Without `STRIPE_SECRET_KEY`, checkout uses a clearly-labelled **demo payment page** where you can
simulate success, failure or cancellation. The app refuses to start in production without Stripe.
Without SMTP settings, emails are written to `data/outbox/*.eml` instead of sent.

```bash
npm test                    # end-to-end tests (node:test), uses a temporary data dir
```

## What's included (mapped to the PRD)

| PRD area | Implementation |
|---|---|
| **Catalog & discovery** | `/beats`: search (title, producer, tags), filters for genre, mood, BPM range and key, sorting (newest, popular, price ↑/↓), pagination plus "Load more". Cards show artwork, title, producer, BPM, key, tags and starting price. |
| **Audio player** | One global player bar: only one preview at a time, progress/seek, elapsed time, volume, "Preview" label. Links and GET forms load in place, so **playback continues while browsing**. Waveform on beat pages. |
| **Preview protection** | Masters live in `data/private/` and are never served statically. Previews are generated on upload: 128 kbps MP3 with an audible tag every 15 s. Drop your own voice tag at `data/private/producer-tag.wav` (or `.mp3`) to replace the default chime. |
| **Beat detail & licensing** | Tier comparison with prices, files, usage limits, rights and **restrictions shown before checkout**. Exclusive tiers explain what happens after the sale. Tiers whose files are missing show as unavailable. |
| **Purchase details** | Before payment: beat, producer, license, included formats, rights and limits, price, taxes and fees, and total. After payment: an order summary with order number, purchase date, payment status, beat and license details, files, and download links, plus a print/save option. The confirmation email carries the same details. Download expiry and limits are spelled out. Buyers without an account can have their secure order links emailed again at `/orders/find`. |
| **AI cover art** | Admin → beat → **Generate cover art with AI**. Enter a prompt and pick one of 8 styles and an aspect ratio (square for covers; 3:2 and 2:3 for download). Each run makes several private variations; you can refine, regenerate or retry. Limit, cost and usage rights are shown before generating. Progress, failure and content-policy states are shown. Nothing goes public until you confirm a cover. The uploaded artwork is kept and can be restored. |
| **Checkout & delivery** | Collects email, legal name, artist name and country, plus acceptance of the terms; shows license and total. Stripe Checkout (cards never touch the server), confirmed by both webhook and success redirect (idempotent). Confirmation page and email carry download links. **No files are released unless payment is confirmed.** |
| **Secure downloads** | Random per-file tokens that expire (default 30 days) and are limited (default 10 downloads). The admin can revoke or reissue them, and a refund revokes them. |
| **Exclusive sales** | Paying for an exclusive tier sets the beat to `sold`. A setting picks between "keep page, marked Sold" and "remove page". Earlier licensees keep their rights, and a second exclusive sale of the same beat is flagged to the admin. |
| **Administration** | Sign-in with scrypt hashing, rate limiting and signed cookies. Beats: create, edit, publish, unpublish, archive; upload audio, artwork and stems; per-beat license availability and price overrides. License tiers: name, price, files, limits, rights, restrictions. Orders: payment and delivery status, resend email, reissue/revoke links, mark refunded, notes. Messages inbox. Settings: profile, bio, contact email, exclusive behaviour, password. |
| **Change history** | Every license, price, status and order action is written to a change log (`/admin/changes`). Orders store a snapshot of the license terms at purchase, so later edits never alter past licenses. |
| **Success measures** | Dashboard (7/30/90 days): preview starts per catalog visitor, catalog→detail, detail→checkout and purchase-details→payment rates, purchases, revenue, abandonment, download-link use, search/filter use, mobile purchase completion, AI runs started/completed and share saved as covers. |
| **Pages** | Home, catalog, beat detail, checkout, confirmation & downloads, about/producer, contact, license terms & FAQ, privacy, terms, admin sign-in, admin catalog/orders. |
| **Non-functional** | Responsive layout, skip link, visible focus states, labelled controls, live-region announcements, keyboard support (Space toggles playback), reduced-motion support. CSP and security headers, CSRF on every form, HTTPS redirect and HSTS in production. `robots.txt` and `sitemap.xml`. Checkout, order, download and admin pages are `noindex`. Artwork is compressed to 800×800 WebP. |

## Configuration

All settings are environment variables; see [`.env.example`](.env.example).

| Variable | Purpose |
|---|---|
| `BASE_URL` | Public URL, used for email links, Stripe redirects and the sitemap |
| `SESSION_SECRET` | Required in production |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | First admin account (password ≥ 12 chars in production) |
| `SITE_NAME`, `CURRENCY` | Branding and the Stripe currency (`usd`, `eur`, `ghs`, …) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Payments |
| `SMTP_*`, `MAIL_FROM`, `CONTACT_TO` | Email |
| `DOWNLOAD_LINK_DAYS`, `DOWNLOAD_MAX_COUNT` | Download-link policy |
| `STRIPE_AUTOMATIC_TAX` | Let Stripe add sales tax/VAT at payment (enable Stripe Tax in your dashboard first) |
| `OPENAI_API_KEY`, `AI_IMAGE_PROVIDER` | Real AI cover art via the OpenAI Images API. Without a key, a free built-in demo generator makes abstract placeholder art (not AI) |
| `AI_IMAGE_MODEL`, `AI_IMAGE_QUALITY`, `AI_VARIATIONS`, `AI_DAILY_LIMIT`, `AI_COST_PER_IMAGE_CENTS` | Model, images per run (max 4), runs per 24 h, and the cost shown to the admin |
| `DATA_DIR` | Database and uploaded files (back this up) |

### Stripe setup

1. Set `STRIPE_SECRET_KEY`.
2. Add a webhook endpoint `https://YOUR_DOMAIN/webhooks/stripe` for `checkout.session.completed`,
   `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` and
   `checkout.session.expired`, then set `STRIPE_WEBHOOK_SECRET`.
   Locally: `stripe listen --forward-to localhost:3000/webhooks/stripe`.

### Deploying on Render

The repo includes a `Dockerfile` (Node 22 + ffmpeg) and a `render.yaml` blueprint with a 5 GB
persistent disk at `/var/data`.

1. In Render: **New → Blueprint**, pick this repository and branch.
2. Fill in the prompted values: `ADMIN_EMAIL`, `ADMIN_PASSWORD` (12+ characters), and Stripe and SMTP
   if you have them.
3. No Stripe yet? Set `ALLOW_DEMO_PAYMENTS=true` to preview the site. A banner tells visitors that
   payments are simulated. Turn it off once Stripe is set.
4. `SEED_DEMO=true` fills an empty store with demo beats on first boot (takes about a minute). Set
   it to `false` once you add your own catalog.
5. Add the Stripe webhook at `https://YOUR-SERVICE.onrender.com/webhooks/stripe` (see above).

Persistent disks need a paid instance (Starter). Vercel and other serverless hosts are not
suitable: the database and uploads need a persistent disk, and previews need ffmpeg.

Elsewhere: run with `NODE_ENV=production` behind a TLS-terminating proxy that sets
`X-Forwarded-Proto`, keep `DATA_DIR` on persistent storage, and install ffmpeg.

## Project layout

```
src/
  app.js, server.js, config.js, db.js
  lib/      auth, security (headers/CSRF), audio (ffmpeg), catalog, orders, payments, mail, events
  routes/   public.js, checkout.js, admin.js
views/      EJS templates (public pages, partials/, admin/)
public/     CSS, client JS (player + in-place navigation), favicon
scripts/seed.js
test/app.test.js
```

## Decisions still open (PRD §10)

The build makes these configurable but does not settle them:

- **License terms**: the seeded tiers, the Privacy and Terms pages, and the FAQ are templates.
  Have them reviewed for the markets you serve, then edit the tiers in Admin → Licenses.
- **Exclusive sales**: switch between "show as sold" and "unlist" in Admin → Settings.
- **File delivery**: each tier picks MP3, WAV and/or stems.
- **Payments & taxes**: one currency via `CURRENCY`. Turn on Stripe Tax or extra payment methods
  in the Stripe dashboard if needed.
- **AI image generation**: pick the provider (an OpenAI adapter is included; others plug into
  `src/lib/artgen.js`), the limits and the price per image to show, and review the usage-rights text
  on the generator page against your provider's terms.
- **Buyer order access**: built as secure links (the order page, the receipt email, and `/orders/find`
  to re-send them). No buyer accounts.
- **Brand**: site name via `SITE_NAME`; producer name, tagline and bio in Admin → Settings.
