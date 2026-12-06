'use strict';
const { execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const config = require('../config');
const { token } = require('./util');

const TAG_INTERVAL_SEC = 15;

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.message += `\n${String(stderr).slice(-2000)}`;
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

async function probeDuration(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]);
  const d = parseFloat(String(out));
  if (!Number.isFinite(d) || d <= 0) throw new Error('Could not read audio duration. Is this a valid audio file?');
  return d;
}

/**
 * The audible watermark mixed into every preview. A custom tag can be placed at
 * data/private/producer-tag.(wav|mp3); otherwise a short synthetic chime is generated.
 */
async function tagFile() {
  for (const ext of ['wav', 'mp3']) {
    const custom = path.join(config.paths.private, `producer-tag.${ext}`);
    if (fs.existsSync(custom)) return custom;
  }
  const generated = path.join(config.paths.private, 'generated-tag.wav');
  if (!fs.existsSync(generated)) {
    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=f=1318.5:d=0.35',
      '-f', 'lavfi', '-i', 'sine=f=1975.5:d=0.35',
      '-filter_complex', '[0:a][1:a]amix=inputs=2,volume=0.9,afade=t=in:d=0.01,afade=t=out:st=0.08:d=0.27',
      generated,
    ]);
  }
  return generated;
}

/**
 * Create a public preview from a master file: 128 kbps MP3 with the producer tag
 * repeated every 15 seconds. The master itself is never exposed publicly.
 */
async function createPreview(masterPath) {
  const duration = await probeDuration(masterPath);
  const tag = await tagFile();
  const name = `preview-${token(12)}.mp3`;
  const out = path.join(config.paths.media, name);
  const loopSamples = 44100 * TAG_INTERVAL_SEC;
  const fadeStart = Math.max(0, duration - 3);
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', masterPath, '-i', tag,
    '-filter_complex',
    `[1:a]aresample=44100,aformat=channel_layouts=stereo,adelay=4000|4000,apad=whole_len=${loopSamples},atrim=end_sample=${loopSamples},aloop=loop=-1:size=${loopSamples}[t];` +
      `[0:a]aresample=44100,aformat=channel_layouts=stereo[m];` +
      `[m][t]amix=inputs=2:duration=first:normalize=0,afade=t=out:st=${fadeStart}:d=3`,
    '-map_metadata', '-1', '-c:a', 'libmp3lame', '-b:a', '128k', out,
  ]);
  const waveform = await computeWaveform(out);
  return { file: name, duration, waveform };
}

/** 120 normalized peak values for drawing a waveform. */
async function computeWaveform(file, bars = 120) {
  const pcm = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-ac', '1', '-ar', '2000', '-f', 's16le', '-']);
  const samples = pcm.length / 2;
  if (!samples) return [];
  const per = Math.max(1, Math.floor(samples / bars));
  const peaks = [];
  for (let b = 0; b < bars; b++) {
    let peak = 0;
    for (let i = b * per; i < Math.min(samples, (b + 1) * per); i++) {
      const v = Math.abs(pcm.readInt16LE(i * 2));
      if (v > peak) peak = v;
    }
    peaks.push(peak);
  }
  const max = Math.max(...peaks, 1);
  return peaks.map((p) => Math.round((p / max) * 100) / 100);
}

/** Store an uploaded master (WAV or MP3) privately and normalise its format. */
async function storeMaster(tmpPath, kind) {
  const ext = kind === 'wav' ? 'wav' : 'mp3';
  const name = `${kind}-${token(12)}.${ext}`;
  const out = path.join(config.paths.private, name);
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', tmpPath, '-map_metadata', '-1'];
  if (kind === 'wav') args.push('-c:a', 'pcm_s24le');
  else args.push('-c:a', 'libmp3lame', '-b:a', '320k');
  await run('ffmpeg', [...args, out]);
  return name;
}

/** Resize artwork to a compressed 800x800 WebP. */
async function processArtwork(tmpPath) {
  const name = `art-${token(12)}.webp`;
  const out = path.join(config.paths.media, name);
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', tmpPath,
    '-vf', 'scale=800:800:force_original_aspect_ratio=increase,crop=800:800',
    '-frames:v', '1', '-c:v', 'libwebp', '-quality', '82', out,
  ]);
  return name;
}

function removeFile(dir, name) {
  if (!name) return;
  const p = path.join(dir, path.basename(name));
  fs.rm(p, { force: true }, () => {});
}

module.exports = { run, probeDuration, createPreview, computeWaveform, storeMaster, processArtwork, removeFile };
