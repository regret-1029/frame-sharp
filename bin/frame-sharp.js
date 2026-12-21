#!/usr/bin/env node
'use strict';
/**
 * frame-sharp — still-frame sharpness audit (zero dependencies, Node 18+).
 * Parses PPM/PGM (P2/P3/P5/P6) directly; PNG/JPEG/etc. go through
 * --ffmpeg, which converts each file to a temporary PPM first.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseNetpbm, measureImage, analyze, pickBest, collectFiles } = require('../lib/sharp.js');

const HELP = `frame-sharp — still-frame sharpness audit (PPM/PGM native, others via ffmpeg)

Usage:
  frame-sharp <files-or-dirs...> [options]

Options:
  --json                 JSON output instead of a Markdown table
  --threshold <ratio>    soft if sharpness < ratio x median (default 0.5)
  --abs-threshold <n>    also soft if sharpness < n (absolute Laplacian variance)
  --pick-best            group same-shot takes by filename prefix, pick sharpest
  --group-by-prefix      alias of --pick-best
  --check                exit 1 if any frame is soft (CI / pre-delivery gate)
  --ffmpeg               convert non-PPM/PGM input (PNG/JPEG/...) via ffmpeg
  --sort sharpness|name  row order (default sharpness, softest first)
  --no-recursive         do not descend into directories
  -h, --help             this help

Exit codes: 0 ok, 1 --check found soft frames, 2 usage/IO error.
Tip: no ffmpeg? Convert first:  ffmpeg -i frame.png frame.ppm
`;

function parseArgs(argv) {
  const opts = {
    inputs: [], json: false, threshold: 0.5, absThreshold: null,
    pickBest: false, check: false, ffmpeg: false, sort: 'sharpness', recursive: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const needValue = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--ffmpeg') opts.ffmpeg = true;
    else if (a === '--pick-best' || a === '--group-by-prefix') opts.pickBest = true;
    else if (a === '--no-recursive') opts.recursive = false;
    else if (a === '--threshold') {
      opts.threshold = Number(needValue());
      if (!Number.isFinite(opts.threshold) || opts.threshold < 0) throw new Error('--threshold must be a number >= 0 (a ratio of the median, e.g. 0.5)');
    } else if (a === '--abs-threshold') {
      opts.absThreshold = Number(needValue());
      if (!Number.isFinite(opts.absThreshold) || opts.absThreshold < 0) throw new Error('--abs-threshold must be a number >= 0');
    } else if (a === '--sort') {
      opts.sort = needValue();
      if (!['sharpness', 'name'].includes(opts.sort)) throw new Error('--sort must be sharpness or name');
    } else if (a.startsWith('-')) throw new Error(`unknown option ${a} (see --help)`);
    else opts.inputs.push(a);
  }
  return opts;
}

const NETPBM_EXT = ['.ppm', '.pgm'];
const FFMPEG_EXT = [...NETPBM_EXT, '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff', '.gif', '.avif'];

function ffmpegBin() { return process.env.FRAME_SHARP_FFMPEG || 'ffmpeg'; }

/** Convert one image to a temp PPM buffer via ffmpeg; clear error if absent. */
function convertWithFfmpeg(file, tmpDir) {
  const out = path.join(tmpDir, `frame-${Math.random().toString(36).slice(2)}.ppm`);
  const res = spawnSync(ffmpegBin(), ['-v', 'error', '-y', '-i', file, '-frames:v', '1', out],
    { encoding: 'utf8' });
  if (res.error && res.error.code === 'ENOENT') {
    throw new Error(`ffmpeg not found on PATH — install ffmpeg, or convert manually: ffmpeg -i "${file}" frame.ppm`);
  }
  if (res.status !== 0) throw new Error(`ffmpeg failed for ${file}: ${(res.stderr || '').trim() || `exit ${res.status}`}`);
  return fs.readFileSync(out);
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error(`frame-sharp: ${e.message}`); return 2; }
  if (opts.help) { process.stdout.write(HELP); return 0; }
  if (!opts.inputs.length) { console.error('frame-sharp: no input files (see --help)'); return 2; }

  let files;
  try {
    files = collectFiles(opts.inputs, {
      extensions: opts.ffmpeg ? FFMPEG_EXT : NETPBM_EXT,
      recursive: opts.recursive,
    });
  } catch (e) { console.error(`frame-sharp: ${e.message}`); return 2; }
  if (!files.length) { console.error('frame-sharp: no matching image files found'); return 2; }

  const frames = [];
  const errors = [];
  let tmpDir = null;
  try {
    for (const file of files) {
      try {
        let buf;
        if (NETPBM_EXT.includes(path.extname(file).toLowerCase())) {
          buf = fs.readFileSync(file);
        } else if (opts.ffmpeg) {
          if (!tmpDir) tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-sharp-'));
          buf = convertWithFfmpeg(file, tmpDir);
        } else {
          throw new Error('not PPM/PGM — re-run with --ffmpeg, or convert first: ffmpeg -i in.png out.ppm');
        }
        frames.push(measureImage(parseNetpbm(buf), file));
      } catch (e) {
        errors.push({ file, error: e.message });
      }
    }
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const { median } = analyze(frames, { threshold: opts.threshold, absThreshold: opts.absThreshold });
  const sorted = [...frames].sort(opts.sort === 'name'
    ? (a, b) => a.file.localeCompare(b.file)
    : (a, b) => a.sharpness - b.sharpness);
  const groups = opts.pickBest ? pickBest(frames) : null;
  const softCount = frames.filter((f) => f.soft).length;

  if (opts.json) {
    console.log(JSON.stringify({
      threshold: opts.threshold,
      absThreshold: opts.absThreshold,
      medianSharpness: median,
      summary: { frames: frames.length, soft: softCount, errors: errors.length },
      frames: sorted,
      ...(groups ? { groups } : {}),
      ...(errors.length ? { errors } : {}),
    }, null, 2));
  } else {
    console.log('| Frame | Size | Sharpness | Sobel | vs median | Soft? |');
    console.log('| --- | --- | ---: | ---: | ---: | --- |');
    for (const f of sorted) {
      const ratio = f.ratioToMedian === Infinity ? '∞' : `${f.ratioToMedian}×`;
      console.log(`| ${f.file} | ${f.width}×${f.height} | ${f.sharpness} | ${f.sobelEnergy} | ${ratio} | ${f.soft ? '⚠ soft' : ''} |`);
    }
    for (const e of errors) console.log(`| ${e.file} | — | — | — | — | ⚠ ${e.error} |`);
    console.log(`\n**${frames.length} frames**, median sharpness ${median}, ${softCount} soft (threshold ${opts.threshold}× median${opts.absThreshold !== null ? ` or < ${opts.absThreshold}` : ''})${errors.length ? `, ${errors.length} unreadable` : ''}.`);
    if (groups) {
      console.log('\n**Best take per shot:**');
      for (const g of groups) {
        console.log(`- ${g.group}: **${g.best}** (sharpness ${g.sharpness}${g.candidates.length > 1 ? `, beat ${g.candidates.length - 1} other take(s)` : ''})`);
      }
    }
  }

  if (errors.length && !frames.length) return 2;
  if (opts.check && softCount > 0) return 1;
  return errors.length ? 2 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main, parseArgs };
