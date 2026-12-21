'use strict';
/**
 * frame-sharp core: PPM/PGM parsing + sharpness metrics. Zero dependencies.
 *
 * Supported input: Netpbm P2/P3 (ASCII) and P5/P6 (binary), 8- or 16-bit
 * samples, `#` comments anywhere whitespace is allowed in the header.
 * Other formats (PNG/JPEG/...) are handled by the CLI via --ffmpeg, which
 * converts them to a temporary PPM first — decoding them here would need
 * a dependency, which is exactly what this tool avoids.
 */

const fs = require('node:fs');
const path = require('node:path');

const MAGIC = { P2: 1, P3: 3, P5: 1, P6: 3 }; // magic -> channels

/**
 * Parse a PPM/PGM buffer into { width, height, maxval, channels, gray }
 * where gray is a Float64Array of luminance values scaled to 0..255
 * (BT.601 weights for colour input).
 */
function parseNetpbm(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  let pos = 0;

  const skipSpaceAndComments = () => {
    for (;;) {
      while (pos < buf.length && buf[pos] <= 0x20) pos++;
      if (buf[pos] === 0x23) { // '#'
        while (pos < buf.length && buf[pos] !== 0x0a) pos++;
      } else return;
    }
  };
  const nextToken = () => {
    skipSpaceAndComments();
    const start = pos;
    while (pos < buf.length && buf[pos] > 0x20 && buf[pos] !== 0x23) pos++;
    if (start === pos) throw new Error('unexpected end of Netpbm header');
    return buf.toString('ascii', start, pos);
  };

  const magic = nextToken();
  const channels = MAGIC[magic];
  if (!channels) {
    throw new Error(`not a PPM/PGM file (magic "${magic}"); expected P2/P3/P5/P6 — for PNG/JPEG use --ffmpeg`);
  }
  const width = Number(nextToken());
  const height = Number(nextToken());
  const maxval = Number(nextToken());
  if (!Number.isInteger(width) || width <= 0) throw new Error(`bad width "${width}"`);
  if (!Number.isInteger(height) || height <= 0) throw new Error(`bad height "${height}"`);
  if (!Number.isInteger(maxval) || maxval < 1 || maxval > 65535) {
    throw new Error(`bad maxval "${maxval}" (expected 1..65535)`);
  }

  const count = width * height * channels;
  const scale = 255 / maxval;
  const gray = new Float64Array(width * height);
  const put = (pixel, r, g, b) => {
    gray[pixel] = channels === 1 ? r * scale : (0.299 * r + 0.587 * g + 0.114 * b) * scale;
  };

  if (magic === 'P2' || magic === 'P3') {
    // ASCII samples.
    let pixel = 0;
    let vals = [];
    for (let i = 0; i < count; i++) {
      let tok;
      try { tok = nextToken(); } catch { throw new Error(`truncated ASCII data: expected ${count} samples, got ${i}`); }
      const v = Number(tok);
      if (!Number.isFinite(v) || v < 0 || v > maxval) throw new Error(`bad sample "${tok}" at index ${i}`);
      vals.push(v);
      if (vals.length === channels) { put(pixel++, vals[0], vals[1], vals[2]); vals = []; }
    }
  } else {
    // Binary: exactly one whitespace byte separates header from raster.
    if (pos >= buf.length || buf[pos] > 0x20) throw new Error('missing whitespace before binary raster');
    pos++; // the single separator (per spec; comments must precede it)
    const bytesPerSample = maxval > 255 ? 2 : 1;
    const need = count * bytesPerSample;
    if (buf.length - pos < need) {
      throw new Error(`truncated binary data: expected ${need} bytes, got ${buf.length - pos}`);
    }
    let pixel = 0;
    for (let i = 0; i < count; i += channels) {
      const read = (j) => bytesPerSample === 1
        ? buf[pos + (i + j)]
        : buf.readUInt16BE(pos + (i + j) * 2); // Netpbm 16-bit is big-endian
      put(pixel++, read(0), channels > 1 ? read(1) : 0, channels > 1 ? read(2) : 0);
    }
  }
  return { width, height, maxval, channels, gray };
}

/**
 * Sharpness metrics over interior pixels (1px border excluded):
 *  - laplacianVariance: population variance of the 4-neighbour Laplacian
 *    response. This is the headline `sharpness` score — the classic
 *    focus measure; blur collapses it fast.
 *  - sobelEnergy: mean squared Sobel gradient magnitude (kernels
 *    normalised by 4), a second opinion that is less noise-sensitive.
 * Both are 0 for images smaller than 3x3 or perfectly flat frames.
 */
function sharpnessMetrics({ width, height, gray }) {
  if (width < 3 || height < 3) return { laplacianVariance: 0, sobelEnergy: 0, mean: 0 };
  let n = 0, lapSum = 0, lapSq = 0, sobelSum = 0, meanSum = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const c = gray[i];
      const lap = gray[i - width] + gray[i + width] + gray[i - 1] + gray[i + 1] - 4 * c;
      const gx = (-gray[i - width - 1] - 2 * gray[i - 1] - gray[i + width - 1]
                  + gray[i - width + 1] + 2 * gray[i + 1] + gray[i + width + 1]) / 4;
      const gy = (-gray[i - width - 1] - 2 * gray[i - width] - gray[i - width + 1]
                  + gray[i + width - 1] + 2 * gray[i + width] + gray[i + width + 1]) / 4;
      lapSum += lap; lapSq += lap * lap;
      sobelSum += gx * gx + gy * gy;
      meanSum += c; n++;
    }
  }
  const lapMean = lapSum / n;
  return {
    laplacianVariance: lapSq / n - lapMean * lapMean,
    sobelEnergy: sobelSum / n,
    mean: meanSum / n,
  };
}

/** Measure one already-parsed image. */
function measureImage(img, file) {
  const m = sharpnessMetrics(img);
  return {
    file,
    width: img.width,
    height: img.height,
    sharpness: round(m.laplacianVariance),
    laplacianVariance: round(m.laplacianVariance),
    sobelEnergy: round(m.sobelEnergy),
    meanLuminance: round(m.mean),
  };
}

function round(v) { return Math.round(v * 100) / 100; }

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Add ratioToMedian + soft flags in place (and return the frames).
 * A frame is soft when sharpness < threshold * median (threshold is a
 * ratio, default 0.5), or below absThreshold when that is given.
 * With a single frame there is nothing to compare against: ratio is 1
 * and only absThreshold can flag it.
 */
function analyze(frames, { threshold = 0.5, absThreshold = null } = {}) {
  const med = median(frames.map((f) => f.sharpness));
  for (const f of frames) {
    f.ratioToMedian = med > 0 ? round(f.sharpness / med) : (f.sharpness > 0 ? Infinity : 1);
    f.soft = (frames.length > 1 && med > 0 && f.sharpness < threshold * med)
      || (absThreshold !== null && f.sharpness < absThreshold);
  }
  return { median: round(med), frames };
}

/**
 * Group key for "same shot, several takes": basename without extension,
 * with a trailing version/take/variant suffix stripped, e.g.
 *   shot01-v2 -> shot01    tea_take3 -> tea    hero (2) -> hero
 *   shot01-b  -> shot01    frame-001 -> frame-001 (kept: different frame)
 */
function groupKey(file) {
  let base = path.basename(file).replace(/\.[^.]+$/, '');
  base = base.replace(/[\s_-]*\((\d+)\)$/, '');
  base = base.replace(/[\s_-]+(v|ver|version|take|alt|copy|final|draft)[\s_-]*\d*$/i, '');
  base = base.replace(/[\s_-]+[a-d]$/i, '');
  return base || path.basename(file);
}

/** For each prefix group, pick the sharpest frame. Groups sorted by name. */
function pickBest(frames) {
  const groups = new Map();
  for (const f of frames) {
    const key = groupKey(f.file);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([group, candidates]) => {
      const sorted = [...candidates].sort((a, b) => b.sharpness - a.sharpness);
      return { group, best: sorted[0].file, sharpness: sorted[0].sharpness, candidates: sorted.map((c) => c.file) };
    });
}

/** Recursively collect files under dirs; plain files pass through. */
function collectFiles(inputs, { extensions = ['.ppm', '.pgm'], recursive = true } = {}) {
  const out = [];
  const walk = (p) => {
    const st = fs.statSync(p); // throws with a clear message for missing paths
    if (!st.isDirectory()) { out.push(p); return; }
    for (const name of fs.readdirSync(p).sort()) {
      const child = path.join(p, name);
      if (fs.statSync(child).isDirectory()) { if (recursive) walk(child); }
      else if (extensions.includes(path.extname(name).toLowerCase())) out.push(child);
    }
  };
  for (const input of inputs) walk(input);
  return out;
}

module.exports = { parseNetpbm, sharpnessMetrics, measureImage, median, analyze, groupKey, pickBest, collectFiles };
