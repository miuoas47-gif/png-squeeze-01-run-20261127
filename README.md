[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/miuoas47-gif/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/miuoas47-gif/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01-run-20261127

A lossless PNG re-encoder that squeezes 1280x720 screenshots into the
smallest PNG it can, written from scratch for make.fun's "Squeeze
screenshots into the smallest PNG, 27 November 2026" bounty.

## How it works

`main.ts` (Node 22, standard library only) reads each screenshot from
`/input/<id>/image.png`, decodes it, and writes a smaller lossless PNG to
`/output/<id>/image.png`:

- **Colour forms.** Every image is analysed for opacity, greyness and its
  distinct colours. The encoder tries palette (at most 256 colours, ordered
  by count or by luminance, transparent entries first with a short `tRNS`),
  grey, grey+alpha, RGB and RGBA, plus a single-colour `tRNS` key when the
  image has exactly one transparent value and everything else is opaque.
- **Filter search.** For each form, all five PNG row filters are computed
  once per row and every variant is derived from them: fixed filters,
  minimum signed-byte sum, fewest distinct byte pairs, and a brute-force
  choice that weighs each trial row by its zlib level-4 size after the
  preceding 32 KiB. Candidates are ranked at zlib level 6 and the best two
  per form are re-screened at level 9.
- **DEFLATE.** The winner is compressed twice and the smaller stream kept:
  a lazy-matching encoder with a shared 32 KiB hash chain (dense insertion,
  so matches may reach back over block boundaries), deep chains, and dynamic
  Huffman tables tried at several block sizes; and, on large images where
  lazy matching did not clearly beat zlib level 9, one optimal-parse pass
  (dynamic-programming token choice, priced with the lazy pass's code
  lengths). zlib level 9 is the fallback whenever it is smaller.
- **Determinism.** Every choice is a function of the input bytes only: no
  clock, no environment input, no network. Two runs write byte-identical
  files.

## Run

```sh
node main.ts
```

It reads `/input/i001..i008/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`), answering all eight
instances in one run inside the 60-second wall (about 44 s on the build machine).

## Practice score

Grade-local on the practice set: **722,284** (round-1 practice was 677,895),
with every output decoding pixel-exact and byte-identical across two runs.
