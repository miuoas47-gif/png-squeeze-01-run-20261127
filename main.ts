// png-squeeze-01-run-20261127: a lossless PNG re-encoder for 1280x720 screenshots.
//
// Design (written fresh for this entry):
//   * Decode the stored RGBA PNG with node:zlib inflate and unfilter it.
//   * Analyse the pixels: how many distinct colours, whether every pixel is
//     grey, whether every pixel is opaque, and whether the transparency can
//     be a single tRNS key.  From that, build every lossless form that can
//     hold the image exactly: palette (<=256 colours, two palette orders),
//     grey, grey+alpha, RGB, RGBA, and grey/RGB with a tRNS key.
//   * Filter each form per row.  Candidates are screened with zlib level 6;
//     the winner is re-filtered two more ways -- a brute-force search that
//     weighs each filter by the zlib bytes of the row given the 32 KiB
//     written before it, and an entropy-cost search -- and the best of the
//     three is kept.
//   * Compress the winner with a from-scratch DEFLATE encoder: lazy
//     matching over hash chains, dynamic Huffman codes per block (length
//     limited to 15 by a Kraft-safe fix-up), fixed Huffman as the fallback,
//     and compare against zlib level 9 (default and filtered strategies),
//     keeping the smallest stream.  Everything is deterministic: work is
//     budgeted by fixed effort, never by elapsed time; no clock, no network,
//     no environment variation, no files outside /bot /input /output /tmp.
//
// Run: node /bot/main.ts   (with /input and /output mounted; the MAKEFUN_*
// environment variables only select those directories, as in the kit.)

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and Adler-32 (zlib)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG reading (input) and writing (output)
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 8 || SIGNATURE.some((v, i) => bytes[i] !== v)) {
    throw new Error('input is not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type =
      String.fromCharCode(bytes[at + 4]) +
      String.fromCharCode(bytes[at + 5]) +
      String.fromCharCode(bytes[at + 6]) +
      String.fromCharCode(bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4 + 0);
      height = view.getUint32(at - len - 4 + 4);
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (colourType < 0 || !(colourType in CHANNELS)) throw new Error('bad colour type');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] +
          (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

function chunkOf(type: string, data: Uint8Array, out: Uint8Array, at: number): number {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(at, data.length);
  out[at + 4] = type.charCodeAt(0);
  out[at + 5] = type.charCodeAt(1);
  out[at + 6] = type.charCodeAt(2);
  out[at + 7] = type.charCodeAt(3);
  out.set(data, at + 8);
  view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
  return at + 12 + data.length;
}

function writePng(
  width: number,
  height: number,
  colourType: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
  idat: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  let size = 8 + 12 + 13 + 12 + idat.length + 12;
  if (plte !== null) size += 12 + plte.length;
  if (trns !== null) size += 12 + trns.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = 8;
  at = chunkOf('IHDR', ihdr, out, at);
  if (plte !== null) at = chunkOf('PLTE', plte, out, at);
  if (trns !== null) at = chunkOf('tRNS', trns, out, at);
  at = chunkOf('IDAT', idat, out, at);
  chunkOf('IEND', new Uint8Array(0), out, at);
  return out;
}

// ---------------------------------------------------------------------------
// Image analysis and lossless forms
// ---------------------------------------------------------------------------

interface Colour {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d + 1] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [word, count] of counts) {
    // Read the colour back from the word's own bytes, never from the word's
    // numeric value, so this holds on either byte order.
    const b = new Uint8Array(Uint32Array.of(word).buffer);
    colours.push({ word, r: b[0], g: b[1], b: b[2], a: b[3], count });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS: every pixel is
// opaque or exactly that value at alpha 0, and no opaque pixel uses it.
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba: Uint8Array, ct: number, trns: Uint8Array | null): Form {
  const n = rgba.length >>> 2;
  const bpp = CHANNELS[ct];
  if (ct === 6) return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
  const out = new Uint8Array(n * bpp);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += bpp) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return { colourType: ct, bpp, samples: out, plte: null, trns };
}

function formsOf(rgba: Uint8Array, a: Analysis): Form[] {
  const forms: Form[] = [];
  if (a.colours !== null) {
    forms.push(paletteForm(rgba, a.colours, 'count'));
    forms.push(paletteForm(rgba, a.colours, 'luminance'));
    if (!a.grey) return forms;
  }
  const key = a.opaque ? -1 : transparentKey(rgba, a.grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (a.grey) {
    ct = a.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = a.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  forms.push(channelForm(rgba, ct, trns));
  return forms;
}

function chunkOverhead(form: Form): number {
  return (
    (form.plte === null ? 0 : 12 + form.plte.length) +
    (form.trns === null ? 0 : 12 + form.trns.length)
  );
}

// ---------------------------------------------------------------------------
// Row filtering
// ---------------------------------------------------------------------------

const ABS_SIGNED = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[i] = i < 128 ? i : 256 - i;
  return t;
})();

function filterInto(
  type: number,
  cur: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedCost(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += ABS_SIGNED[row[i]];
  return s;
}

function entropyCost(row: Uint8Array, table: Float64Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += table[row[i]];
  return s;
}

// Every row filtered by one fixed type.
function fixedFilter(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  type: number,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = type;
    filterInto(
      type,
      samples.subarray(y * stride, (y + 1) * stride),
      y === 0 ? null : samples.subarray((y - 1) * stride, y * stride),
      bpp,
      raw.subarray(at + 1, at + 1 + stride),
    );
  }
  return raw;
}

// Every row the filter whose bytes have the least signed-sum cost.
function minsumFilter(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trial[t]);
      const c = signedCost(trial[t]);
      if (c < bestCost) {
        bestCost = c;
        best = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = best;
    raw.set(trial[best], at + 1);
  }
  return raw;
}

// Every row the filter whose bytes cost least under a byte-cost table built
// from the byte frequencies of an already filtered stream.
function entropyFilter(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  table: Float64Array,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trial[t]);
      const c = entropyCost(trial[t], table);
      if (c < bestCost) {
        bestCost = c;
        best = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = best;
    raw.set(trial[best], at + 1);
  }
  return raw;
}

function byteCostTable(filtered: Uint8Array): Float64Array {
  const freq = new Float64Array(256);
  for (let i = 0; i < filtered.length; i++) freq[filtered[i]]++;
  const total = filtered.length + 256;
  const table = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    table[i] = -Math.log2((freq[i] + 1) / total);
  }
  return table;
}

// Brute force: each row the filter whose zlib bytes are smallest, weighed
// by compressing the row (filter byte included) at level 4 with the 32 KiB
// written before it as the dictionary, as the kit's scale screen does.
function bruteFilter(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let best = 0;
    let bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trial[t].subarray(1));
      const len =
        before.length === 0
          ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
          : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
      if (len < bestLen) {
        bestLen = len;
        best = t;
      }
    }
    raw.set(trial[best], at);
  }
  return raw;
}

// zlib level 6 size, the screening measure.
function screenBytes(data: Uint8Array): number {
  return deflateSync(data, { level: 6, memLevel: 8 }).length;
}

// ---------------------------------------------------------------------------
// DEFLATE: tables
// ---------------------------------------------------------------------------

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5,
  5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
  769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13,
];
const LEN_SYM = (() => {
  const t = new Uint8Array(259);
  for (let s = 0; s < 29; s++) {
    const top = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
    for (let len = LEN_BASE[s]; len <= top; len++) t[len] = s;
  }
  return t;
})();
const DIST_SYM = (() => {
  const t = new Uint8Array(32769);
  for (let s = 0; s < 30; s++) {
    const top = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
    for (let d = DIST_BASE[s]; d <= top; d++) t[d] = s;
  }
  return t;
})();
const FIXED_LIT_LEN = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 144; i++) t[i] = 8;
  for (let i = 144; i < 256; i++) t[i] = 9;
  for (let i = 256; i < 280; i++) t[i] = 7;
  for (let i = 280; i < 288; i++) t[i] = 8;
  return t;
})();
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const CL_EXTRA_BITS: Record<number, number> = { 16: 2, 17: 3, 18: 7 };

function matchFixedCost(len: number, dist: number): number {
  const ls = LEN_SYM[len];
  const ds = DIST_SYM[dist];
  return FIXED_LIT_LEN[257 + ls] + LEN_EXTRA[ls] + 5 + DIST_EXTRA[ds];
}

// ---------------------------------------------------------------------------
// DEFLATE: length-limited Huffman codes
// ---------------------------------------------------------------------------

// Lengths for the symbols with freq > 0, at most maxLen, minimising the
// weighted cost.  A heap builds the ordinary Huffman tree; when a depth
// exceeds maxLen the length histogram is repaired (each repair step moves
// one leaf down and drops one length-maxLen code, lowering the Kraft sum
// by exactly 2^-maxLen until it is <= 1), and lengths are then reassigned
// to symbols in increasing frequency order, longest to rarest.
function buildLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  const m = syms.length;
  const nodeFreq = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m).fill(-1);
  for (let i = 0; i < m; i++) nodeFreq[i] = freq[syms[i]];
  const heap: number[] = [];
  const less = (a: number, b: number): boolean =>
    nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && a < b);
  const push = (x: number): void => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let s = i;
        if (l < heap.length && less(heap[l], heap[s])) s = l;
        if (r < heap.length && less(heap[r], heap[s])) s = r;
        if (s === i) break;
        const t = heap[i];
        heap[i] = heap[s];
        heap[s] = t;
        i = s;
      }
    }
    return top;
  };
  for (let i = 0; i < m; i++) push(i);
  let next = m;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    parent[a] = next;
    parent[b] = next;
    push(next);
    next++;
  }
  const depth = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    let d = 0;
    let node = i;
    while (parent[node] !== -1) {
      d++;
      node = parent[node];
    }
    depth[i] = d;
  }
  const bl = new Int32Array(maxLen + 1);
  for (let i = 0; i < m; i++) bl[Math.min(depth[i], maxLen)]++;
  let kraft = 0;
  for (let b = 1; b <= maxLen; b++) kraft += bl[b] * (1 << (maxLen - b));
  const limit = 1 << maxLen;
  while (kraft > limit) {
    let b = maxLen - 1;
    while (b > 0 && bl[b] === 0) b--;
    if (b === 0 || bl[maxLen] === 0) break;
    bl[b]--;
    bl[b + 1] += 2;
    bl[maxLen]--;
    kraft -= 1;
  }
  const order = [...syms].sort((x, y) => freq[x] - freq[y] || x - y);
  let idx = 0;
  for (let b = maxLen; b >= 1; b--) {
    for (let k = 0; k < bl[b]; k++) lens[order[idx++]] = b;
  }
  return lens;
}

function kraftOk(lengths: Uint8Array, maxLen: number): boolean {
  let sum = 0;
  for (let s = 0; s < lengths.length; s++) {
    if (lengths[s] > 0) sum += 1 << (maxLen - lengths[s]);
  }
  return sum <= 1 << maxLen;
}

// Canonical codes from lengths, bit-reversed so they can be written
// least-significant-bit first, as DEFLATE's Huffman codes require.
function buildCodes(lengths: Uint8Array): Uint16Array {
  const blCount = new Int32Array(16);
  for (let s = 0; s < lengths.length; s++) {
    if (lengths[s] > 0) blCount[lengths[s]]++;
  }
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (len > 0) {
      const c = nextCode[len]++;
      let r = 0;
      for (let i = 0; i < len; i++) r = (r << 1) | ((c >> i) & 1);
      codes[s] = r;
    }
  }
  return codes;
}

const FIXED_LIT_CODES = buildCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODES = (() => {
  const lens = new Uint8Array(30).fill(5);
  return buildCodes(lens);
})();

// ---------------------------------------------------------------------------
// DEFLATE: bit writer
// ---------------------------------------------------------------------------

class BitWriter {
  buf: Uint8Array;
  pos: number;
  bitBuf: number;
  bitCnt: number;
  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(n: number): void {
    if (this.pos + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  byte(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }
  put(code: number, len: number): void {
    this.bitBuf |= code << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  align(): void {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------------------
// DEFLATE: lazy matcher over hash chains
// ---------------------------------------------------------------------------

function hash3(data: Uint8Array, pos: number): number {
  const v = (data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2];
  return (Math.imul(v, 2654435761) >>> 17) & 0x7fff;
}

function insertHash(data: Uint8Array, pos: number, head: Int32Array, prev: Int32Array): void {
  if (pos + 2 >= data.length) return;
  const h = hash3(data, pos);
  prev[pos] = head[h];
  head[h] = pos;
}

// Longest match at pos, capped at blockEnd.  Returns (dist << 9) | len,
// len 0 when there is no match of length 3 or more.
function findMatch(
  data: Uint8Array,
  pos: number,
  blockEnd: number,
  head: Int32Array,
  prev: Int32Array,
): number {
  if (pos + 2 >= data.length) return 0;
  const maxLen = Math.min(258, blockEnd - pos);
  if (maxLen < 3) return 0;
  const h = hash3(data, pos);
  let cand = head[h];
  let bestLen = 0;
  let bestDist = 0;
  let tries = 0;
  while (cand !== -1) {
    const dist = pos - cand;
    if (dist > 32768) break;
    tries++;
    if (bestLen >= 128 && tries > 4) break;
    if (bestLen >= 32 && tries > 16) break;
    if (bestLen >= 8 && tries > 64) break;
    if (tries > 256) break;
    if (
      data[cand] === data[pos] &&
      (bestLen === 0 || data[cand + bestLen] === data[pos + bestLen])
    ) {
      let len = 0;
      while (len < maxLen && data[cand + len] === data[pos + len]) len++;
      if (len >= 3 && len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= maxLen) break;
      }
    }
    cand = prev[cand];
  }
  return (bestDist << 9) | bestLen;
}

// Parse one block of the data into tokens.  Token k: tokSym (a literal
// 0..255, 256 end-of-block, or 257 + length symbol), tokDist (0 for a
// literal), tokLen (match length, 0 for a literal).  Frequencies are
// counted as tokens are emitted.  Lazy: a match is deferred one byte when
// the match at the next position is cheaper in the fixed-Huffman model.
function parseBlock(
  data: Uint8Array,
  start: number,
  end: number,
  head: Int32Array,
  prev: Int32Array,
  tokSym: Uint16Array,
  tokDist: Uint16Array,
  tokLen: Uint16Array,
  litFreq: Uint32Array,
  distFreq: Uint32Array,
): number {
  let ntok = 0;
  let pos = start;
  let cur = findMatch(data, pos, end, head, prev);
  while (pos < end) {
    const curLen = cur & 511;
    const curDist = cur >>> 9;
    if (curLen >= 3) {
      insertHash(data, pos, head, prev);
      let nxt = 0;
      if (pos + 1 < end && pos + 3 < data.length) {
        nxt = findMatch(data, pos + 1, end, head, prev);
      }
      const nxtLen = nxt & 511;
      const nxtDist = nxt >>> 9;
      if (
        nxtLen >= 3 &&
        FIXED_LIT_LEN[data[pos]] + matchFixedCost(nxtLen, nxtDist) <
          matchFixedCost(curLen, curDist)
      ) {
        tokSym[ntok] = data[pos];
        tokDist[ntok] = 0;
        tokLen[ntok] = 0;
        ntok++;
        litFreq[data[pos]]++;
        pos++;
        cur = nxt;
        continue;
      }
      const sym = 257 + LEN_SYM[curLen];
      tokSym[ntok] = sym;
      tokDist[ntok] = curDist;
      tokLen[ntok] = curLen;
      ntok++;
      litFreq[sym]++;
      distFreq[DIST_SYM[curDist]]++;
      const matchEnd = pos + curLen;
      for (let p = pos + 1; p < matchEnd; p++) insertHash(data, p, head, prev);
      pos = matchEnd;
      cur = pos < end ? findMatch(data, pos, end, head, prev) : 0;
    } else {
      tokSym[ntok] = data[pos];
      tokDist[ntok] = 0;
      tokLen[ntok] = 0;
      ntok++;
      litFreq[data[pos]]++;
      insertHash(data, pos, head, prev);
      pos++;
      cur = pos < end ? findMatch(data, pos, end, head, prev) : 0;
    }
  }
  tokSym[ntok] = 256;
  tokDist[ntok] = 0;
  tokLen[ntok] = 0;
  ntok++;
  litFreq[256]++;
  return ntok;
}

// ---------------------------------------------------------------------------
// DEFLATE: one block, dynamic Huffman when it wins over fixed
// ---------------------------------------------------------------------------

function writeTokensFixed(
  w: BitWriter,
  ntok: number,
  tokSym: Uint16Array,
  tokDist: Uint16Array,
  tokLen: Uint16Array,
): void {
  for (let k = 0; k < ntok; k++) {
    const sym = tokSym[k];
    if (sym < 256) {
      w.put(FIXED_LIT_CODES[sym], FIXED_LIT_LEN[sym]);
    } else if (sym === 256) {
      w.put(FIXED_LIT_CODES[256], FIXED_LIT_LEN[256]);
    } else {
      const ls = sym - 257;
      w.put(FIXED_LIT_CODES[sym], FIXED_LIT_LEN[sym]);
      w.put(tokLen[k] - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = DIST_SYM[tokDist[k]];
      w.put(FIXED_DIST_CODES[ds], 5);
      w.put(tokDist[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
}

function encodeBlock(
  w: BitWriter,
  ntok: number,
  tokSym: Uint16Array,
  tokDist: Uint16Array,
  tokLen: Uint16Array,
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  isFinal: boolean,
): void {
  const litLens = buildLengths(litFreq, 15);
  let distLens = buildLengths(distFreq, 15);
  let anyDist = false;
  for (let i = 0; i < 30; i++) {
    if (distFreq[i] > 0) {
      anyDist = true;
      break;
    }
  }
  if (!anyDist) {
    distLens = new Uint8Array(30);
    distLens[0] = 1;
  }
  let hlit = 257;
  for (let i = 286; i >= 257; i--) {
    if (litLens[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) {
    if (distLens[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  // Run-length encode the combined code-length sequence.
  const seqLen = hlit + hdist;
  const seq = new Uint8Array(seqLen);
  seq.set(litLens.subarray(0, hlit), 0);
  seq.set(distLens.subarray(0, hdist), hlit);
  const clSyms: number[] = [];
  const clExtras: number[] = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < seqLen) {
    const v = seq[i];
    let run = 1;
    while (i + run < seqLen && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const chunk = Math.min(r, 138);
        clSyms.push(18);
        clExtras.push(chunk - 11);
        clFreq[18]++;
        r -= chunk;
      }
      if (r >= 3) {
        clSyms.push(17);
        clExtras.push(r - 3);
        clFreq[17]++;
        r = 0;
      }
      while (r > 0) {
        clSyms.push(0);
        clExtras.push(0);
        clFreq[0]++;
        r--;
      }
    } else {
      clSyms.push(v);
      clExtras.push(0);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const chunk = Math.min(r, 6);
        clSyms.push(16);
        clExtras.push(chunk - 3);
        clFreq[16]++;
        r -= chunk;
      }
      while (r > 0) {
        clSyms.push(v);
        clExtras.push(0);
        clFreq[v]++;
        r--;
      }
    }
    i += run;
  }
  const clLens = buildLengths(clFreq, 7);
  let hclen = 4;
  for (let k = 18; k >= 0; k--) {
    if (clLens[CL_ORDER[k]] > 0) {
      hclen = Math.max(4, k + 1);
      break;
    }
  }
  // Bit costs, dynamic against fixed.
  let dynBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < clSyms.length; k++) {
    dynBits += clLens[clSyms[k]] + (CL_EXTRA_BITS[clSyms[k]] ?? 0);
  }
  let fixBits = 3;
  for (let k = 0; k < ntok; k++) {
    const sym = tokSym[k];
    if (sym < 256) {
      dynBits += litLens[sym];
      fixBits += FIXED_LIT_LEN[sym];
    } else if (sym === 256) {
      dynBits += litLens[256];
      fixBits += FIXED_LIT_LEN[256];
    } else {
      const ls = sym - 257;
      const ds = DIST_SYM[tokDist[k]];
      dynBits += litLens[sym] + LEN_EXTRA[ls] + distLens[ds] + DIST_EXTRA[ds];
      fixBits += FIXED_LIT_LEN[sym] + LEN_EXTRA[ls] + 5 + DIST_EXTRA[ds];
    }
  }
  const useDynamic =
    dynBits < fixBits &&
    kraftOk(litLens, 15) &&
    kraftOk(distLens, 15) &&
    kraftOk(clLens, 7);
  if (!useDynamic) {
    w.put(isFinal ? 1 : 0, 1);
    w.put(1, 2);
    writeTokensFixed(w, ntok, tokSym, tokDist, tokLen);
    return;
  }
  const litCodes = buildCodes(litLens);
  const distCodes = buildCodes(distLens);
  const clCodes = buildCodes(clLens);
  w.put(isFinal ? 1 : 0, 1);
  w.put(2, 2);
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLens[CL_ORDER[k]], 3);
  for (let k = 0; k < clSyms.length; k++) {
    const s = clSyms[k];
    w.put(clCodes[s], clLens[s]);
    const eb = CL_EXTRA_BITS[s] ?? 0;
    if (eb > 0) w.put(clExtras[k], eb);
  }
  for (let k = 0; k < ntok; k++) {
    const sym = tokSym[k];
    if (sym < 256) {
      w.put(litCodes[sym], litLens[sym]);
    } else if (sym === 256) {
      w.put(litCodes[256], litLens[256]);
    } else {
      const ls = sym - 257;
      w.put(litCodes[sym], litLens[sym]);
      w.put(tokLen[k] - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = DIST_SYM[tokDist[k]];
      w.put(distCodes[ds], distLens[ds]);
      w.put(tokDist[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
}

// A whole zlib stream of the filtered data, in blocks of whole rows.
function deflateCustom(data: Uint8Array, rowBytes: number): Uint8Array {
  const rowsPerBlock = Math.max(1, Math.floor(131072 / rowBytes));
  const blockBytes = rowsPerBlock * rowBytes;
  const writer = new BitWriter(data.length + 64);
  writer.byte(0x78);
  writer.byte(0xda);
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  const maxTok = blockBytes + 1;
  const tokSym = new Uint16Array(maxTok);
  const tokDist = new Uint16Array(maxTok);
  const tokLen = new Uint16Array(maxTok);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let pos = 0;
  while (pos < data.length) {
    const end = Math.min(data.length, pos + blockBytes);
    const isFinal = end === data.length;
    litFreq.fill(0);
    distFreq.fill(0);
    const ntok = parseBlock(
      data,
      pos,
      end,
      head,
      prev,
      tokSym,
      tokDist,
      tokLen,
      litFreq,
      distFreq,
    );
    encodeBlock(writer, ntok, tokSym, tokDist, tokLen, litFreq, distFreq, isFinal);
    pos = end;
  }
  writer.align();
  const ad = adler32(data);
  writer.byte((ad >>> 24) & 0xff);
  writer.byte((ad >>> 16) & 0xff);
  writer.byte((ad >>> 8) & 0xff);
  writer.byte(ad & 0xff);
  return writer.bytes();
}

// ---------------------------------------------------------------------------
// One image, end to end
// ---------------------------------------------------------------------------

interface Candidate {
  form: Form;
  raw: Uint8Array;
  bytes: number;
}

function encodeImage(img: DecodedImage): Uint8Array {
  const { width, height, rgba } = img;
  const analysis = analyse(rgba);
  const forms = formsOf(rgba, analysis);
  let best: Candidate | null = null;
  for (const form of forms) {
    const choices: Array<number | 'minsum'> =
      form.colourType === 3 ? [0, 'minsum'] : ['minsum', 4];
    for (const choice of choices) {
      const raw =
        choice === 'minsum'
          ? minsumFilter(form.samples, width, height, form.bpp)
          : fixedFilter(form.samples, width, height, form.bpp, choice);
      const bytes = screenBytes(raw) + chunkOverhead(form);
      if (best === null || bytes < best.bytes) best = { form, raw, bytes };
    }
  }
  if (best === null) throw new Error('no form for image');
  const form = best.form;
  // Refine the winner's filters: brute force, then an entropy-cost search
  // seeded by the winner's own byte frequencies.  Keep whichever screens
  // smallest at level 6.
  const bruteRaw = bruteFilter(form.samples, width, height, form.bpp);
  const bruteBytes = screenBytes(bruteRaw) + chunkOverhead(form);
  if (bruteBytes < best.bytes) best = { form, raw: bruteRaw, bytes: bruteBytes };
  const table = byteCostTable(best.raw);
  const entRaw = entropyFilter(form.samples, width, height, form.bpp, table);
  const entBytes = screenBytes(entRaw) + chunkOverhead(form);
  if (entBytes < best.bytes) best = { form, raw: entRaw, bytes: entBytes };
  // Final compression: the custom DEFLATE against zlib level 9 in three
  // tunings; keep the smallest stream.
  const rowBytes = width * form.bpp + 1;
  let idat: Uint8Array = deflateCustom(best.raw, rowBytes);
  const z9 = deflateSync(best.raw, { level: 9 });
  if (z9.length < idat.length) idat = z9;
  const z9f = deflateSync(best.raw, { level: 9, strategy: constants.Z_FILTERED });
  if (z9f.length < idat.length) idat = z9f;
  const z9m = deflateSync(best.raw, { level: 9, memLevel: 9 });
  if (z9m.length < idat.length) idat = z9m;
  return writePng(width, height, form.colourType, form.plte, form.trns, idat);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const out = encodeImage(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
