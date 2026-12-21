'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseNetpbm, sharpnessMetrics, measureImage, median, analyze, groupKey, pickBest } = require('../lib/sharp.js');

const BIN = path.join(__dirname, '..', 'bin', 'frame-sharp.js');
const W = 64, H = 64;

/** Synthetic frames: 1px checkerboard (very sharp) and a box-blurred copy. */
function checker() {
  const gray = new Float64Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) gray[y * W + x] = ((x >> 2) + (y >> 2)) % 2 ? 255 : 0; // 4px blocks (1px checker cancels Sobel)
  return gray;
}
function boxBlur(gray, passes = 3) {
  let cur = gray;
  for (let p = 0; p < passes; p++) {
    const next = new Float64Array(cur.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let sum = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && xx < W && yy >= 0 && yy < H) { sum += cur[yy * W + xx]; n++; }
      }
      next[y * W + x] = sum / n;
    }
    cur = next;
  }
  return cur;
}
function toP6(gray) {
  const body = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) { const v = Math.round(gray[i]); body.set([v, v, v], i * 3); }
  return Buffer.concat([Buffer.from(`P6\n# synthetic\n${W} ${H}\n255\n`), body]);
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'frame-sharp-test-')); }
function runCli(args, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

test('parses P6 binary colour with comment header', () => {
  const img = parseNetpbm(toP6(checker()));
  assert.equal(img.width, W); assert.equal(img.height, H); assert.equal(img.channels, 3);
  assert.ok(img.gray[0] === 0 && img.gray[4] > 250);
});

test('parses P3 ASCII colour', () => {
  const img = parseNetpbm(Buffer.from('P3\n2 1\n255\n255 0 0  0 0 255\n'));
  assert.equal(img.width, 2);
  assert.ok(Math.abs(img.gray[0] - 0.299 * 255) < 0.01);
  assert.ok(Math.abs(img.gray[1] - 0.114 * 255) < 0.01);
});

test('parses P2 ASCII gray and scales maxval', () => {
  const img = parseNetpbm(Buffer.from('P2 # comment\n2 2\n100\n0 50 100 25\n'));
  assert.deepEqual([...img.gray].map(Math.round), [0, 127, 255, 64]);
});

test('parses P5 binary gray, 16-bit big-endian', () => {
  const body = Buffer.alloc(4); body.writeUInt16BE(65535, 0); body.writeUInt16BE(32768, 2);
  const img = parseNetpbm(Buffer.concat([Buffer.from('P5\n2 1\n65535\n'), body]));
  assert.ok(Math.abs(img.gray[0] - 255) < 0.01);
  assert.ok(Math.abs(img.gray[1] - 127.5) < 0.1);
});

test('rejects truncated and non-Netpbm input with a helpful message', () => {
  assert.throws(() => parseNetpbm(Buffer.from('P6\n4 4\n255\nabc')), /truncated/);
  assert.throws(() => parseNetpbm(Buffer.from('\x89PNG....')), /--ffmpeg/);
});

test('sharp checkerboard beats its blurred copy on both metrics', () => {
  const sharp = sharpnessMetrics({ width: W, height: H, gray: checker() });
  const soft = sharpnessMetrics({ width: W, height: H, gray: boxBlur(checker()) });
  assert.ok(sharp.laplacianVariance > soft.laplacianVariance * 10,
    `laplacian ${sharp.laplacianVariance} vs ${soft.laplacianVariance}`);
  assert.ok(sharp.sobelEnergy > soft.sobelEnergy);
});

test('flat frame and tiny frame score zero', () => {
  const flat = sharpnessMetrics({ width: W, height: H, gray: new Float64Array(W * H).fill(128) });
  assert.equal(flat.laplacianVariance, 0); assert.equal(flat.sobelEnergy, 0);
  assert.equal(sharpnessMetrics({ width: 2, height: 2, gray: new Float64Array(4) }).laplacianVariance, 0);
});

test('median handles odd/even counts', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), 0);
});

test('analyze flags frames below threshold x median, honours abs threshold', () => {
  const frames = [
    { file: 'a.ppm', sharpness: 1000 }, { file: 'b.ppm', sharpness: 900 },
    { file: 'c.ppm', sharpness: 100 },
  ];
  const { median: med } = analyze(frames, { threshold: 0.5 });
  assert.equal(med, 900);
  assert.deepEqual(frames.map((f) => f.soft), [false, false, true]);
  assert.ok(Math.abs(frames[2].ratioToMedian - 0.11) < 0.01);
  const single = [{ file: 'x.ppm', sharpness: 5 }];
  analyze(single, { absThreshold: 10 });
  assert.equal(single[0].soft, true);
});

test('groupKey strips take/version suffixes but keeps frame numbers', () => {
  assert.equal(groupKey('shots/shot01-v2.ppm'), 'shot01');
  assert.equal(groupKey('tea_take3.ppm'), 'tea');
  assert.equal(groupKey('hero (2).ppm'), 'hero');
  assert.equal(groupKey('frame-001.ppm'), 'frame-001');
});

test('pickBest chooses the sharpest take per shot', () => {
  const groups = pickBest([
    { file: 'shot01-v1.ppm', sharpness: 100 }, { file: 'shot01-v2.ppm', sharpness: 500 },
    { file: 'shot02-v1.ppm', sharpness: 300 },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].best, 'shot01-v2.ppm');
  assert.equal(groups[1].best, 'shot02-v1.ppm');
});

test('CLI: Markdown table, soft flag, --check exit 1', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'sharp-a.ppm'), toP6(checker()));
  fs.writeFileSync(path.join(dir, 'sharp-b.ppm'), toP6(checker()));
  fs.writeFileSync(path.join(dir, 'soft.ppm'), toP6(boxBlur(checker(), 6)));
  const res = runCli(['--check', dir]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /\| Frame \|/);
  assert.match(res.stdout, /soft\.ppm.*⚠ soft/);
  assert.match(res.stdout, /1 soft/);
});

test('CLI: --json shape and --threshold controls soft flagging', () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.ppm'), b = path.join(dir, 'b.ppm');
  fs.writeFileSync(a, toP6(checker()));
  fs.writeFileSync(b, toP6(boxBlur(checker(), 2)));
  const strict = JSON.parse(runCli(['--json', '--threshold', '0.99', a, b]).stdout);
  assert.equal(strict.summary.frames, 2);
  assert.ok(strict.frames[0].sharpness <= strict.frames[1].sharpness); // softest first
  assert.ok('ratioToMedian' in strict.frames[0] && 'sobelEnergy' in strict.frames[0]);
  const lax = JSON.parse(runCli(['--json', '--threshold', '0', a, b]).stdout);
  assert.equal(lax.summary.soft, 0);
});

test('CLI: --pick-best / --group-by-prefix report best take', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'shot01-v1.ppm'), toP6(boxBlur(checker(), 4)));
  fs.writeFileSync(path.join(dir, 'shot01-v2.ppm'), toP6(checker()));
  for (const flag of ['--pick-best', '--group-by-prefix']) {
    const res = runCli([flag, dir]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Best take per shot/);
    assert.match(res.stdout, /shot01-v2\.ppm/);
  }
});

test('CLI: PNG without --ffmpeg errors with conversion hint; missing ffmpeg named', () => {
  const dir = tmpDir();
  const png = path.join(dir, 'x.png');
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const noFlag = runCli([png]);
  assert.equal(noFlag.status, 2);
  assert.match(noFlag.stdout, /--ffmpeg/);
  const noFfmpeg = runCli(['--ffmpeg', png], { FRAME_SHARP_FFMPEG: '/nonexistent/ffmpeg' });
  assert.equal(noFfmpeg.status, 2);
  assert.match(noFfmpeg.stdout, /ffmpeg not found/);
});

test('CLI: --ffmpeg measures a real PNG (skipped without ffmpeg)', (t) => {
  if (spawnSync('ffmpeg', ['-version']).error) return t.skip('ffmpeg not installed');
  const dir = tmpDir();
  const ppm = path.join(dir, 'sharp.ppm'), png = path.join(dir, 'sharp.png');
  fs.writeFileSync(ppm, toP6(checker()));
  assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', ppm, png]).status, 0);
  const res = runCli(['--ffmpeg', '--json', png]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.frames[0].width, W);
  assert.ok(data.frames[0].sharpness > 0);
});

test('CLI: usage errors exit 2, --help exits 0', () => {
  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(['--bogus']).status, 2);
  assert.equal(runCli(['/nonexistent/nope.ppm']).status, 2);
  const help = runCli(['--help']);
  assert.equal(help.status, 0); assert.match(help.stdout, /frame-sharp/);
});
