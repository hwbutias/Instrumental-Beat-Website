'use strict';
/**
 * Seed the store with default license tiers and a demo catalog.
 * Audio and artwork are synthesised with ffmpeg, so no media files ship in the repo.
 *
 *   npm run seed            # add tiers/beats only if none exist
 *   npm run seed -- --reset # wipe data/ first (DELETES orders and uploads)
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const reset = process.argv.includes('--reset');
const config = require('../src/config');
if (reset) {
  for (const p of [config.paths.db, `${config.paths.db}-wal`, `${config.paths.db}-shm`]) fs.rmSync(p, { force: true });
  for (const dir of [config.paths.media, config.paths.private, config.paths.tmp, config.paths.outbox]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
}

const db = require('../src/db');
const auth = require('../src/lib/auth');
const audio = require('../src/lib/audio');
const { slugify, token } = require('../src/lib/util');

const TIERS = [
  {
    name: 'Basic Lease', summary: 'Tagless MP3 for demos, mixtapes and first releases.', price_cents: 2999, files: ['mp3'],
    copies_limit: 2500, streams_limit: 100000, music_videos: 1, radio: 0, live_performances: 1, exclusive: 0, sort_order: 1,
    rights_text: 'Release on streaming platforms\nUse in one song',
    restrictions_text: 'Non-exclusive: the beat may be licensed to other artists\nNo Content ID registration\nNo resale or re-licensing of the instrumental',
  },
  {
    name: 'Premium Lease', summary: 'Studio-quality WAV for serious releases.', price_cents: 5999, files: ['mp3', 'wav'],
    copies_limit: 10000, streams_limit: 500000, music_videos: 2, radio: 1, live_performances: 1, exclusive: 0, sort_order: 2,
    rights_text: 'Release on streaming platforms\nUse in one song\nRadio play on up to 2 stations',
    restrictions_text: 'Non-exclusive: the beat may be licensed to other artists\nNo Content ID registration\nNo resale or re-licensing of the instrumental',
  },
  {
    name: 'Trackout Lease', summary: 'Individual stems so your engineer can mix it your way.', price_cents: 12999, files: ['mp3', 'wav', 'stems'],
    copies_limit: 50000, streams_limit: 2000000, music_videos: null, radio: 1, live_performances: 1, exclusive: 0, sort_order: 3,
    rights_text: 'Release on streaming platforms\nUse in one song\nUnlimited radio stations',
    restrictions_text: 'Non-exclusive: the beat may be licensed to other artists\nNo resale or re-licensing of the instrumental',
  },
  {
    name: 'Exclusive Rights', summary: 'Sole rights going forward. The beat comes off sale.', price_cents: 49999, files: ['mp3', 'wav', 'stems'],
    copies_limit: null, streams_limit: null, music_videos: null, radio: 1, live_performances: 1, exclusive: 1, sort_order: 4,
    rights_text: 'Unlimited commercial use in one song\nContent ID registration allowed\nBeat removed from sale after purchase',
    restrictions_text: 'Artists who licensed the beat before your purchase keep their existing rights\nProducer keeps composition copyright and credit',
  },
];

// Note frequencies for chord roots.
const N = { C: 130.81, 'C#': 138.59, D: 146.83, 'D#': 155.56, E: 164.81, F: 174.61, 'F#': 185.0, G: 196.0, 'G#': 207.65, A: 220.0, 'A#': 233.08, B: 246.94 };

const BEATS = [
  { title: 'Midnight Ledger', genre: 'Trap', mood: 'Dark', bpm: 140, key: 'C# minor', tags: 'dark, 808, piano', colors: ['0x1b1030', '0xff5f6d'], featured: 1, hats: 4 },
  { title: 'Velvet Static', genre: 'R&B', mood: 'Smooth', bpm: 92, key: 'F major', tags: 'smooth, keys, late night', colors: ['0x12203a', '0xd38cff'], featured: 1, hats: 2 },
  { title: 'Harbor Lights', genre: 'Lo-fi', mood: 'Chill', bpm: 78, key: 'A minor', tags: 'chill, study, vinyl', colors: ['0x0f2a2a', '0x6fe3c1'], featured: 0, hats: 2 },
  { title: 'Gold Coast Run', genre: 'Afrobeats', mood: 'Uplifting', bpm: 108, key: 'G major', tags: 'afro, summer, guitar', colors: ['0x2b1a05', '0xffc04d'], featured: 1, hats: 3 },
  { title: 'Concrete Psalms', genre: 'Drill', mood: 'Aggressive', bpm: 142, key: 'F# minor', tags: 'drill, sliding 808, choir', colors: ['0x0b0b12', '0x7d8cff'], featured: 0, hats: 3 },
  { title: 'Paper Planes at Dawn', genre: 'Pop', mood: 'Uplifting', bpm: 118, key: 'D major', tags: 'pop, bright, synth', colors: ['0x2a1030', '0xffa3c4'], featured: 0, hats: 2 },
  { title: 'Slow Burn', genre: 'R&B', mood: 'Romantic', bpm: 70, key: 'D# minor', tags: 'slow jam, guitar, soulful', colors: ['0x2a0d12', '0xff8a50'], featured: 1, hats: 2 },
  { title: 'Northside Cipher', genre: 'Boom Bap', mood: 'Gritty', bpm: 90, key: 'E minor', tags: 'boom bap, dusty, sample-free', colors: ['0x1f1a12', '0xd9b38c'], featured: 0, hats: 2 },
  { title: 'Neon Rain', genre: 'Trap', mood: 'Melancholic', bpm: 150, key: 'B minor', tags: 'emotional, guitar, melodic', colors: ['0x0b1430', '0x45c3ff'], featured: 0, hats: 4 },
  { title: 'Rooftop Season', genre: 'Afrobeats', mood: 'Chill', bpm: 102, key: 'A# major', tags: 'amapiano, log drum, sunset', colors: ['0x1a2310', '0xb6ff6b'], featured: 0, hats: 3 },
  { title: 'Cold Open', genre: 'Drill', mood: 'Dark', bpm: 144, key: 'G minor', tags: 'drill, strings, cinematic', colors: ['0x101010', '0xff4d4d'], featured: 0, hats: 3 },
  { title: 'Sunday Service', genre: 'Gospel', mood: 'Uplifting', bpm: 84, key: 'C major', tags: 'organ, choir, soulful', colors: ['0x261a32', '0xffe08a'], featured: 0, hats: 2 },
  { title: 'Glass Hallway', genre: 'Lo-fi', mood: 'Melancholic', bpm: 74, key: 'E minor', tags: 'rain, piano, nostalgic', colors: ['0x14182a', '0x9fb4ff'], featured: 0, hats: 2 },
  { title: 'Overtime', genre: 'Pop', mood: 'Energetic', bpm: 124, key: 'F major', tags: 'dance, upbeat, synth', colors: ['0x2a1408', '0xff6ad5'], featured: 0, hats: 4 },
];

function synthExpr(beat) {
  const b = (60 / beat.bpm).toFixed(5);
  const [noteName, quality] = beat.key.split(' ');
  const root = N[noteName];
  const third = quality === 'minor' ? 1.1892 : 1.2599;
  const f = (x) => x.toFixed(2);
  // Two-chord progression switching every 2 bars: i/I and VI/IV.
  const r1 = root, r2 = root * (quality === 'minor' ? 0.7937 : 0.7491);
  const chord = (r) => `sin(2*PI*${f(r)}*t)+sin(2*PI*${f(r * third)}*t)+sin(2*PI*${f(r * 1.4983)}*t)`;
  const prog = `if(lt(mod(t,8*${b}),4*${b}),${chord(r1)},${chord(r2)})`;
  const bassF = `if(lt(mod(t,8*${b}),4*${b}),${f(r1 / 2)},${f(r2 / 2)})`;
  const kick = `0.75*sin(2*PI*(42+120*exp(-30*mod(t,${b})))*mod(t,${b}))*exp(-6*mod(t,${b}))`;
  const snare = `0.22*(random(0)*2-1)*exp(-16*mod(t+${b},2*${b}))+0.12*sin(2*PI*190*t)*exp(-20*mod(t+${b},2*${b}))`;
  const hats = `0.05*(random(1)*2-1)*exp(-90*mod(t,${b}/${beat.hats}))`;
  const pad = `0.055*(${prog})*(0.7+0.3*sin(2*PI*0.125*t))`;
  const bass = `0.28*sin(2*PI*${bassF}*t)*exp(-2.5*mod(t,2*${b}))`;
  return `${kick}+${snare}+${hats}+${pad}+${bass}`;
}

/** Minimal store-only ZIP writer (enough for demo stems). */
function writeZip(outPath, files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0, 8); cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x21, 14); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(outPath, Buffer.concat([...chunks, centralBuf, end]));
}

async function makeBeat(def, i, tiers) {
  const d = db.get();
  const tmpWav = path.join(config.paths.tmp, `seed-${i}.wav`);
  const duration = 48;
  await audio.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', `aevalsrc='${synthExpr(def)}':s=44100:d=${duration}`,
    '-af', 'aformat=channel_layouts=stereo,afade=t=in:d=0.5,alimiter=limit=0.9', '-c:a', 'pcm_s16le', tmpWav]);
  const masterWav = await audio.storeMaster(tmpWav, 'wav');
  const masterMp3 = await audio.storeMaster(tmpWav, 'mp3');
  const preview = await audio.createPreview(path.join(config.paths.private, masterWav));

  const artTmp = path.join(config.paths.tmp, `seed-art-${i}.png`);
  await audio.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', `gradients=s=800x800:c0=${def.colors[0]}:c1=${def.colors[1]}:c2=${def.colors[0]}:nb_colors=3:type=${['linear', 'radial', 'circular', 'spiral'][i % 4]}:seed=${i + 7}`,
    '-vf', 'vignette=PI/4', '-frames:v', '1', artTmp]);
  const artwork = await audio.processArtwork(artTmp);
  fs.rmSync(artTmp, { force: true });

  // Demo stems: the master split into "drums" and "music" placeholder files.
  const stemsName = `stems-${token(12)}.zip`;
  const wavData = fs.readFileSync(tmpWav);
  writeZip(path.join(config.paths.private, stemsName), [
    { name: `${slugify(def.title)}/full-mix.wav`, data: wavData },
    { name: `${slugify(def.title)}/README.txt`, data: Buffer.from('Demo stems generated by the seed script.\n') },
  ]);
  fs.rmSync(tmpWav, { force: true });

  const settings = db.settings();
  const daysAgo = (BEATS.length - i) * 3;
  const info = d.prepare(`INSERT INTO beats (slug, title, producer, description, genre, mood, bpm, musical_key, tags, artwork,
      preview_file, preview_duration, waveform, master_mp3, master_wav, stems_zip, status, featured, plays, created_at, updated_at, published_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, datetime('now', ?), datetime('now', ?), datetime('now', ?))`)
    .run(slugify(def.title), def.title, settings.producer_name,
      `A ${def.mood.toLowerCase()} ${def.genre.toLowerCase()} instrumental at ${def.bpm} BPM in ${def.key}, arranged with space for verses and a hook.`,
      def.genre, def.mood, def.bpm, def.key, def.tags.split(',').map((t) => t.trim()).join(','), artwork,
      preview.file, preview.duration, JSON.stringify(preview.waveform), masterMp3, masterWav, stemsName, def.featured,
      Math.floor(Math.random() * 400), `-${daysAgo} days`, `-${daysAgo} days`, `-${daysAgo} days`);
  const ins = d.prepare('INSERT INTO beat_licenses (beat_id, license_id, enabled, price_cents) VALUES (?, ?, 1, NULL)');
  for (const t of tiers) ins.run(info.lastInsertRowid, t.id);
  process.stdout.write(`  • ${def.title}\n`);
}

async function main() {
  db.open();
  auth.ensureAdmin();
  const d = db.get();

  if (d.prepare('SELECT COUNT(*) AS n FROM license_tiers').get().n === 0) {
    const ins = d.prepare(`INSERT INTO license_tiers (name, summary, price_cents, files, copies_limit, streams_limit, music_videos, radio,
      live_performances, rights_text, restrictions_text, exclusive, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const t of TIERS) {
      ins.run(t.name, t.summary, t.price_cents, JSON.stringify(t.files), t.copies_limit, t.streams_limit, t.music_videos, t.radio,
        t.live_performances, t.rights_text, t.restrictions_text, t.exclusive, t.sort_order);
    }
    console.log(`Created ${TIERS.length} license tiers.`);
  }

  if (d.prepare('SELECT COUNT(*) AS n FROM beats').get().n === 0) {
    const tiers = d.prepare('SELECT id FROM license_tiers WHERE active = 1').all();
    const only = Number(process.env.SEED_BEATS) || BEATS.length;
    console.log(`Generating ${Math.min(only, BEATS.length)} demo beats (audio + artwork via ffmpeg)…`);
    for (let i = 0; i < Math.min(only, BEATS.length); i++) await makeBeat(BEATS[i], i, tiers);
  } else {
    console.log('Beats already exist; skipping demo catalog. Use --reset to start over.');
  }
  console.log('Seed complete.');
}

main().catch((e) => { console.error(e); process.exit(1); });
