# frame-sharp

Zero-dependency Node CLI that audits a set of still frames for sharpness:
every frame gets a **Laplacian-variance** score (plus Sobel gradient
energy as a second opinion), frames that are soft *relative to the set*
get flagged, and `--pick-best` chooses the sharpest take of each shot
automatically. Built for the "a few shots in this cut look low-res"
moment — measure it instead of squinting at thumbnails.

PPM/PGM (`P2/P3/P5/P6`, 8- or 16-bit) are parsed natively. PNG/JPEG and
friends go through `--ffmpeg`, which converts each file to a temporary
PPM first — no native image library, no npm dependencies, Node 18+.

## Why

- Generated or re-rendered shots vary in sharpness take to take; the soft
  ones are hard to spot in a contact sheet but trivial to measure.
- Absolute sharpness numbers mean little across different scenes, so the
  headline judgement is relative: each frame is compared with the
  **median of the set** (`vs median` column), and anything under
  `--threshold × median` (default `0.5×`) is flagged `⚠ soft`.
- Same-shot takes (`shot01-v1`, `shot01-v2`, `tea_take3`, …) are grouped
  by filename prefix and the sharpest is picked for you.
- Output is a Markdown table for a PR/issue, or `--json` for scripts and
  agents. `--check` turns it into a pre-delivery / CI gate.

## Install

```sh
git clone https://github.com/regret-1029/frame-sharp.git
cd frame-sharp
node bin/frame-sharp.js --help   # no npm install needed — zero dependencies
```

Or link it onto your PATH: `npm link` (then just `frame-sharp ...`).
`--ffmpeg` mode additionally needs `ffmpeg` on PATH.

## Usage

```sh
frame-sharp ./stills                              # recursive audit of PPM/PGM, Markdown
frame-sharp --ffmpeg shot01-v1.png shot01-v2.png  # PNG/JPEG via ffmpeg
frame-sharp --ffmpeg --pick-best ./takes          # sharpest take per shot
frame-sharp --ffmpeg --check ./stills             # exit 1 if any frame is soft
frame-sharp --json --threshold 0.7 ./stills > sharpness.json
ffmpeg -i frame.png frame.ppm && frame-sharp frame.ppm   # no-ffmpeg-flag route
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--threshold <ratio>` | `0.5` | soft if sharpness < ratio × median of the set |
| `--abs-threshold <n>` | off | also soft if sharpness < n (absolute Laplacian variance) |
| `--pick-best` / `--group-by-prefix` | — | group takes by filename prefix, pick sharpest |
| `--check` | — | exit 1 when any frame is soft |
| `--ffmpeg` | — | convert non-PPM/PGM input (PNG/JPEG/WebP/…) via ffmpeg |
| `--sort sharpness\|name` | `sharpness` | row order (softest first, or by name) |
| `--no-recursive` | recursive | do not descend into directories |
| `--json` | — | `{threshold, medianSharpness, summary, frames[], groups?}` |

Exit codes: `0` clean (or no `--check`), `1` `--check` found soft
frames, `2` usage/IO error (including unreadable files, which are listed
as `⚠` rows rather than aborting the run).

Take grouping strips a trailing version/take/variant suffix
(`-v2`, `_take3`, ` (2)`, `-b`, …) but keeps plain frame numbers, so
`frame-001` and `frame-002` stay separate shots.

## Example

Real output on two shots × two takes (the `v2`s are Gaussian-blurred):

```sh
$ frame-sharp --ffmpeg --pick-best shot01-v1.png shot01-v2.png shot02-v1.png shot02-v2.png
```

| Frame | Size | Sharpness | Sobel | vs median | Soft? |
| --- | --- | ---: | ---: | ---: | --- |
| shot01-v2.png | 640×360 | 3.58 | 57.82 | 0.02× | ⚠ soft |
| shot02-v2.png | 640×360 | 22.1 | 118.62 | 0.14× | ⚠ soft |
| shot02-v1.png | 640×360 | 284.92 | 280.67 | 1.86× |  |
| shot01-v1.png | 640×360 | 660.99 | 335.95 | 4.31× |  |

**4 frames**, median sharpness 153.51, 2 soft (threshold 0.5× median).

**Best take per shot:**
- shot01: **shot01-v1.png** (sharpness 660.99, beat 1 other take(s))
- shot02: **shot02-v1.png** (sharpness 284.92, beat 1 other take(s))

## Metrics

- **Sharpness = Laplacian variance**: population variance of the
  4-neighbour Laplacian response over interior pixels, on BT.601
  luminance scaled to 0–255. The classic focus measure — blur collapses
  it fast (note the ~185× drop above).
- **Sobel energy**: mean squared Sobel gradient magnitude (kernels
  normalised by 4). Less noise-sensitive; useful as a cross-check when
  Laplacian variance is inflated by grain/noise.
- **vs median**: sharpness ÷ median sharpness of the set. This is the
  number to act on; absolute scores are only comparable within similar
  content, resolution and noise levels.

## Limitations

- Native parsing is PPM/PGM only, by design (zero dependencies). Other
  formats need `--ffmpeg`, or convert first:
  `ffmpeg -i frame.png frame.ppm`.
- Sharpness is content-dependent: a smooth subject (fog, skin, a plain
  wall) scores low even when perfectly focused, and heavy film grain
  scores high even when soft. Compare like with like — same shot, same
  scene family — which is what the median ratio and `--pick-best` do.
- Scores scale with resolution and contrast; don't compare a 720p frame
  against a 4K frame directly.
- A 1px checkerboard pattern cancels the Sobel response (Nyquist); the
  Laplacian score still sees it. Real frames don't do this.
- It measures, it doesn't fix: no sharpening, no upscaling, files are
  never modified.

## Library use

```js
const { parseNetpbm, measureImage, analyze, pickBest } = require('./lib/sharp.js');
const frame = measureImage(parseNetpbm(fs.readFileSync('shot.ppm')), 'shot.ppm');
analyze([frameA, frameB], { threshold: 0.5 }); // adds ratioToMedian + soft
pickBest(frames); // [{ group, best, sharpness, candidates }]
```

## Tests

```sh
npm test   # node:test — synthetic sharp/blurred frames, P2/P3/P5/P6 parsing,
           # thresholds, JSON, pick-best, ffmpeg path (skipped without ffmpeg)
```

## License

MIT
