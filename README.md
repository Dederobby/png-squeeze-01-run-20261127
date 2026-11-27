# PNG Squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Dederobby/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Dederobby/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

One program, `main.ts`, that rewrites 1280x720 RGBA screenshots as lossless
PNGs in as few bytes as possible. Node 22, stdlib only, no dependencies.

## How it works

1. **Decode** the stored PNG (inflate + unfilter) to RGBA pixels.
2. **Analyse** each image: count distinct colours, test for grey (R==G==B)
   and for alpha.
3. **Reduce the representation** to the smallest that stays lossless:
   - grey and opaque → greyscale (type 0, one byte per pixel, no palette
     chunk to carry — this beats a palette for grey images);
   - 256 colours or fewer → palette (type 3), + tRNS when alpha varies;
     palette entries are ordered by a greedy nearest-neighbour walk in RGBA
     space so neighbouring indices stay close;
   - grey with alpha and >256 colours → grey+alpha (type 4);
   - otherwise opaque → RGB (type 2); otherwise RGBA (type 6).
4. **Filter with every strategy**: every row is filtered with all five PNG
   filters in one pass, producing five fixed-filter streams (the same
   filter on every row) plus one adaptive stream (per row, the filter with
   the smallest sum of absolute signed filtered bytes). Screenshots are
   flat and text-heavy, and on them the sum-of-absolute-values cost model
   is a poor predictor of what zlib will do — a fixed None or a fixed
   Paeth often compresses far better than the adaptive choice, and which
   one wins changes per image. So no cost model is trusted: all six
   candidates are deflated for real and the smallest stream wins.
5. **Deflate** each candidate with zlib level 9 (memLevel 9); the winner
   is also tried with the filtered strategy, keeping the smaller stream.
6. **Emit a minimal PNG**: IHDR, PLTE (type 3 only), tRNS (when needed), one
   IDAT holding the single zlib stream, IEND — with correct CRCs.

## Local practice scores (grade-local, process driver)

| instance | theme | bytes | score |
|----------|-------|-------|-------|
| i001 | flat | 12,498 | 718.3 |
| i002 | rich | 52,273 | 700.4 |
| i003 | alpha | 108,901 | 660.4 |
| i004 | grey | 111,651 | 659.8 |
| i005 | flat | 16,555 | 742.1 |
| i006 | rich | 179,466 | 687.6 |
| i007 | alpha | 60,890 | 701.9 |
| i008 | grey | 24,900 | 714.1 |

**Total 698,091** (mean 698.1), 8/8 instances answered. The house baseline
(fixed Paeth, no colour reduction) scores ≈416,500 on the same set, so the
entry beats it by ≈281,600 points.

## Run

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
node main.ts <in> <out> # same, with explicit directories (local testing)
```

In the grader the input and output directories are given by the
`MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` environment variables (the
container mounts them at `/input` and `/output`); those are read first and
`/input` / `/output` are only the fallback.

The work done depends only on the input pixels — never on the wall clock or
the environment — so two runs on the same set produce byte-identical output
(verified). The whole set of 8 images takes about 10 seconds on one CPU,
well inside the 60 s wall budget.
