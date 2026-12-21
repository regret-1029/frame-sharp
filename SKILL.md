# frame-sharp skill

Audit still frames for sharpness: Laplacian-variance + Sobel scores per
frame, soft frames flagged relative to the set median, sharpest take
per shot picked automatically. Zero dependencies (Node 18+); PPM/PGM
parsed natively, PNG/JPEG/etc. via `--ffmpeg`.

## When to use
- "Some shots in this cut look soft / low-res — which ones?"
- Choosing between takes or re-rolls of the same shot (`shot01-v1` vs
  `shot01-v2`): `--pick-best` groups by filename prefix and picks the
  sharpest.
- Pre-delivery / CI gate on a folder of stills (`--check`).
- Feeding structured sharpness evidence to a script or another agent
  (`--json`).

## Commands
```sh
node bin/frame-sharp.js ./stills                              # PPM/PGM, recursive, Markdown
node bin/frame-sharp.js --ffmpeg --pick-best ./takes          # PNG/JPEG takes, best per shot
node bin/frame-sharp.js --ffmpeg --check ./stills             # exit 1 if any frame soft
node bin/frame-sharp.js --json --threshold 0.7 ./stills       # stricter soft threshold
ffmpeg -i frame.png frame.ppm && node bin/frame-sharp.js frame.ppm  # manual conversion route
```

Notes: soft = sharpness < `--threshold` (default 0.5) × median of the
set; `--abs-threshold <n>` adds an absolute floor. Judge by the
`vs median` ratio, not raw scores — smooth subjects (fog, skin) score
low even when focused, grain scores high even when soft, and scores
scale with resolution. Compare like with like (same shot/scene).
Take grouping strips `-v2`/`_take3`/` (2)`/`-b` suffixes but keeps
frame numbers (`frame-001` ≠ `frame-002`). Exit 1 = `--check` found
soft frames, exit 2 = usage/IO error (unreadable files listed as ⚠
rows). It never modifies files — report the soft list / best takes and
let the user decide what to re-render.
