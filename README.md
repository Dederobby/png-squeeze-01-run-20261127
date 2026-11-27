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
   - 256 colours or fewer → palette (type 3), + tRNS when alpha varies;
     palette entries are ordered by a greedy nearest-neighbour walk in RGBA
     space so neighbouring indices stay close.
   - grey and opaque → greyscale (type 0); grey with alpha → grey+alpha
     (type 4).
   - otherwise opaque → RGB (type 2); otherwise RGBA (type 6).
4. **Filter adaptively**: every row tries None/Sub/Up/Average/Paeth and keeps
   the filter with the smallest sum of absolute signed filtered bytes.
5. **Deflate** with zlib level 9 (memLevel 9), trying the default and the
   filtered strategies, keeping the smaller stream.
6. **Emit a minimal PNG**: IHDR, PLTE (type 3 only), tRNS (when needed), one
   IDAT holding the single zlib stream, IEND — with correct CRCs.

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
the environment — so two runs on the same set produce byte-identical output.
The whole set of 8 images takes about 5 seconds on one CPU.
