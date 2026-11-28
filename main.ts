// png-squeeze encoder: lossless PNG re-encoder built from scratch.
// Decodes the stored RGBA screenshot, picks the smallest colour form
// (palette / grey / grey+alpha / RGB / RGBA, with tRNS key where it fits),
// searches per-row PNG filters, then compresses with a from-scratch
// optimal-parsing DEFLATE encoder (dynamic Huffman), falling back to
// Node's zlib level 9 when that is smaller. Deterministic: all choices
// are functions of the input bytes only; no clock, no environment input.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------- checksums ----------

const CRC_TABLE: Int32Array = (() => {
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

// ---------- PNG decode (general, for the stored input) ----------

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth not 8');
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended) throw new Error('no IEND');
  const channels: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channels[colourType];
  if (bpp === undefined) throw new Error('bad colour type');
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const idatBuf = idat.length === 1 ? Buffer.from(idat[0]) : Buffer.concat(idat.map((d) => Buffer.from(d)));
  const raw = inflateSync(idatBuf, { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type');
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
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const pal = palette as Uint8Array;
    const entries = pal.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = pal[e * 3];
      rgba[d + 1] = pal[e * 3 + 1];
      rgba[d + 2] = pal[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- image analysis ----------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  key: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      colours.push({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        key,
        count,
      });
    }
  }
  return { opaque, grey, colours };
}

// One fully-transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0,
// and no opaque pixel shares the value. -1 when there is none.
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

// ---------- colour forms ----------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.key, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba: Uint8Array, an: Analysis): Form[] {
  const forms: Form[] = [];
  if (an.colours !== null) {
    forms.push(paletteForm(rgba, an.colours, 'count'));
    forms.push(paletteForm(rgba, an.colours, 'luminance'));
    if (!an.grey) return forms;
  }
  const key = an.opaque ? -1 : transparentKey(rgba, an.grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (an.grey) {
    ct = an.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = an.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- PNG row filters ----------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++)
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;

// Fewest-distinct-byte-pairs cost of a filtered row.
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter `samples` into one raw buffer per wanted choice, in a single pass
// over the rows: the five trial filters are computed once per row and each
// variant picks its own winner from them. Choices: a fixed type 0..4,
// 'minsum' (least signed-byte sum), 'pairs' (fewest distinct byte pairs),
// or 'brute' (per row, the filter whose trial row, filter byte included,
// compresses smallest at zlib level 4 after that variant's own preceding
// 32 KiB). Returns a map from choice name to its raw filtered data.
function filteredAll(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  want: (number | string)[],
): Map<string, Uint8Array> {
  const stride = width * bpp;
  const raws = new Map<string, Uint8Array>();
  for (const w of want) raws.set(String(w), new Uint8Array(height * (stride + 1)));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const rowBuf = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    for (const w of want) {
      const raw = raws.get(String(w)) as Uint8Array;
      let type: number;
      if (typeof w === 'number') {
        type = w;
      } else if (w === 'minsum') {
        let best = Infinity;
        type = 0;
        for (let t = 0; t < 5; t++) {
          const s = signedSum(trial[t]);
          if (s < best) {
            best = s;
            type = t;
          }
        }
      } else if (w === 'pairs') {
        let best = Infinity;
        type = 0;
        for (let t = 0; t < 5; t++) {
          const s = pairsOf(trial[t], seen, ++stamp);
          if (s < best) {
            best = s;
            type = t;
          }
        }
      } else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        const dict = before.length === 0 ? undefined : Buffer.from(before);
        let best = Infinity;
        type = 0;
        for (let t = 0; t < 5; t++) {
          rowBuf[0] = t;
          rowBuf.set(trial[t], 1);
          const opts = dict === undefined ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: dict };
          const len = deflateSync(Buffer.from(rowBuf), opts).length;
          if (len < best) {
            best = len;
            type = t;
          }
        }
      }
      raw[at] = type;
      raw.set(trial[type], at + 1);
    }
  }
  return raws;
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------- optimal-parsing DEFLATE (from scratch) ----------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSymbol(len: number): [number, number, number] {
  for (let i = 28; i >= 0; i--) {
    if (len >= LEN_BASE[i]) return [257 + i, LEN_EXTRA[i], len - LEN_BASE[i]];
  }
  return [257, 0, 0];
}

function distSymbol(dist: number): [number, number, number] {
  for (let i = 29; i >= 0; i--) {
    if (dist >= DIST_BASE[i]) return [i, DIST_EXTRA[i], dist - DIST_BASE[i]];
  }
  return [0, 0, 0];
}

// Length-limited Huffman code lengths from frequencies: a plain Huffman
// tree, then zlib's overflow redistribution when a length exceeds maxLen,
// then a Kraft repair so the lengths always sum to exactly 1 (an
// incomplete code set is rejected by inflate).
function buildLengths(freq: Int32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  interface Node {
    w: number;
    s: number[];
  }
  let nodes: Node[] = syms.map((s) => ({ w: freq[s], s: [s] }));
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.w - b.w || a.s[0] - b.s[0]);
    const a = nodes.shift() as Node;
    const b = nodes.shift() as Node;
    for (const s of a.s) lengths[s]++;
    for (const s of b.s) lengths[s]++;
    nodes.push({ w: a.w + b.w, s: a.s.concat(b.s) });
  }
  let maxObs = 0;
  for (const l of lengths) if (l > maxObs) maxObs = l;
  if (maxObs <= maxLen) return lengths;
  const blCount = new Int32Array(maxLen + 2);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    if (l > maxLen) {
      blCount[maxLen]++;
      overflow++;
    } else blCount[l]++;
  }
  while (overflow > 0) {
    let bits = maxLen - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxLen]--;
    overflow -= 2;
  }
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[order[idx++]] = len;
  }
  // Kraft repair: sum 2^-len must be exactly 1.
  const kraftNum = (): number => {
    let s = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > 0) s += 1 << (maxLen - lengths[i]);
    return s;
  };
  const target = 1 << maxLen;
  let guard = 0;
  while (kraftNum() > target && guard++ < 100000) {
    let best = -1;
    for (const s of syms) {
      if (lengths[s] < maxLen && (best === -1 || lengths[s] > lengths[best] || (lengths[s] === lengths[best] && freq[s] < freq[best]))) best = s;
    }
    if (best === -1) break;
    lengths[best]++;
  }
  guard = 0;
  while (kraftNum() < target && guard++ < 100000) {
    const gap = target - kraftNum();
    let best = -1;
    let bestDelta = 0;
    for (const s of syms) {
      if (lengths[s] < 2) continue;
      const d = 1 << (maxLen - lengths[s]);
      if (d <= gap && d > bestDelta) {
        bestDelta = d;
        best = s;
      }
    }
    if (best === -1) break;
    lengths[best]--;
  }
  return lengths;
}

function makeCodes(lengths: Uint8Array): { rev: Int32Array } {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let len = 1; len <= maxLen; len++) {
    code = (code + blCount[len - 1]) << 1;
    nextCode[len] = code;
  }
  const rev = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    const c = nextCode[l]++;
    let r = 0;
    for (let k = 0; k < l; k++) r |= ((c >>> k) & 1) << (l - 1 - k);
    rev[s] = r;
  }
  return { rev };
}

class BitWriter {
  bytes: number[] = [];
  bitbuf = 0;
  bitcnt = 0;
  writeBits(val: number, len: number): void {
    if (len === 0) return;
    this.bitbuf |= (val & ((1 << len) - 1)) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  finish(): void {
    if (this.bitcnt > 0) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
}

interface Tokens {
  isMatch: Uint8Array;
  sym: Int32Array;
  len: Int32Array;
  dist: Int32Array;
  count: number;
}

const FIXED_LIT_LEN: Uint8Array = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();

const FIXED_DIST_LEN: Uint8Array = new Uint8Array(32).fill(5);

// ---------- lazy-matching DEFLATE (from scratch) ----------

// The hash chain is shared across a whole image's blocks, so a match may
// reach up to 32 KiB back over a block boundary; only the Huffman tables
// reset per block. The chain maps a 3-byte hash to the most recent
// positions holding it, newest first (so the smallest distances come first).

function hashOf(d: Uint8Array, i: number): number {
  let h = ((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]) >>> 0;
  h = Math.imul(h, 2654435761) >>> 0;
  return ((h >>> 17) ^ h) & 32767;
}

// Longest match at position i (bytes i..end-1), from the chain. Only the
// longest match is needed for lazy parsing, so candidates that cannot beat
// the best length found so far are rejected with two byte compares instead
// of a full extension. Returns { len, dist } with len 0 when no match.
function findLongest(
  d: Uint8Array,
  i: number,
  end: number,
  head: Int32Array,
  prev: Int32Array,
  chainLimit: number,
  goodEnough: number,
): { len: number; dist: number } {
  const maxLen = Math.min(258, end - i);
  if (maxLen < 3) return { len: 0, dist: 0 };
  let p = head[hashOf(d, i)];
  let walked = 0;
  let bestLen = 0;
  let bestDist = 0;
  while (p !== -1 && walked < chainLimit) {
    walked++;
    const dist = i - p;
    if (dist > 32768) break;
    if (bestLen >= 3) {
      // A longer match must agree at the byte just past the best length.
      if (d[p + bestLen] !== d[i + bestLen] || d[p + bestLen - 1] !== d[i + bestLen - 1]) {
        p = prev[p];
        continue;
      }
    }
    let len = 0;
    while (len < maxLen && d[p + len] === d[i + len]) len++;
    if (len >= 3 && len > bestLen) {
      bestLen = len;
      bestDist = dist;
      if (len >= maxLen || len >= goodEnough) break;
    }
    p = prev[p];
  }
  return { len: bestLen, dist: bestDist };
}

interface CostModel {
  litCost: Float64Array;
  lenCost: Float64Array;
  distCost: Float64Array;
}

function costModelOf(litLen: Uint8Array, distLen: Uint8Array): CostModel {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b];
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const s = lenSymbol(L);
    lenCost[L] = litLen[s[0]] + s[1];
  }
  const distCost = new Float64Array(32769);
  for (let dist = 1; dist <= 32768; dist++) {
    const s = distSymbol(dist);
    distCost[dist] = distLen[s[0]] + s[1];
  }
  return { litCost, lenCost, distCost };
}

// Lazy parse of d[start..end) with the shared chain (which already holds
// every evaluated position before start). Positions inside a match are not
// inserted, as in zlib. Takes a match at i unless emitting a literal and
// taking the (longer) match at i+1 is cheaper under the cost model.
function lazyParse(
  d: Uint8Array,
  start: number,
  end: number,
  head: Int32Array,
  prev: Int32Array,
  chainLimit: number,
  goodEnough: number,
  cm: CostModel,
): Tokens {
  const isMatch: number[] = [];
  const sym: number[] = [];
  const lenA: number[] = [];
  const distA: number[] = [];
  const insert = (pos: number): void => {
    if (pos + 2 < d.length) {
      const h = hashOf(d, pos);
      prev[pos] = head[h];
      head[h] = pos;
    }
  };
  // The chain must stay dense: a match source is usually a position inside
  // an earlier match, so every skipped position is inserted as the parse
  // advances (hash inserts are cheap; searches stay sparse).
  let nextInsert = start;
  let i = start;
  let cached: { len: number; dist: number } | null = null;
  while (i < end) {
    while (nextInsert < i) {
      insert(nextInsert);
      nextInsert++;
    }
    let m: { len: number; dist: number };
    if (cached !== null) {
      m = cached;
      cached = null;
    } else {
      m = findLongest(d, i, end, head, prev, chainLimit, goodEnough);
    }
    insert(i);
    nextInsert = i + 1;
    if (m.len >= 3) {
      let m2: { len: number; dist: number } = { len: 0, dist: 0 };
      if (i + 1 < end) m2 = findLongest(d, i + 1, end, head, prev, chainLimit, goodEnough);
      const costM = cm.lenCost[m.len] + cm.distCost[m.dist];
      const costM2 = m2.len >= 3 ? cm.lenCost[m2.len] + cm.distCost[m2.dist] : Infinity;
      if (costM <= cm.litCost[d[i]] + costM2) {
        isMatch.push(1);
        sym.push(lenSymbol(m.len)[0]);
        lenA.push(m.len);
        distA.push(m.dist);
        i += m.len;
        continue;
      }
      cached = m2;
    }
    isMatch.push(0);
    sym.push(d[i]);
    lenA.push(0);
    distA.push(0);
    i += 1;
  }
  return {
    isMatch: Uint8Array.from(isMatch),
    sym: Int32Array.from(sym),
    len: Int32Array.from(lenA),
    dist: Int32Array.from(distA),
    count: isMatch.length,
  };
}

// Compress `data` with lazy matching and dynamic Huffman blocks. Two
// passes: the first prices matches with fixed-Huffman costs, the second
// with costs from the first pass's token frequencies. The parse runs over
// the whole image at once (a match may reach back over any block boundary);
// only the Huffman tables reset per block, and several block sizes are
// tried, keeping the smallest encoding. chainLimit and goodEnough are
// fixed functions of the input size, never of the clock.
function compressOptimal(data: Uint8Array, chainLimit: number, goodEnough: number): { stream: Uint8Array; litFreq: Int32Array; distFreq: Int32Array } {
  const head = new Int32Array(32768);
  const prev = new Int32Array(data.length);
  const parseAll = (cm: CostModel): Tokens => {
    head.fill(-1);
    prev.fill(-1);
    return lazyParse(data, 0, data.length, head, prev, chainLimit, goodEnough, cm);
  };
  const fixedModel = costModelOf(FIXED_LIT_LEN, FIXED_DIST_LEN);
  const pass1 = parseAll(fixedModel);
  const f1 = tokenFreqs(pass1);
  const dynModel = costModelOf(buildLengths(f1.litFreq, 15), buildLengths(f1.distFreq, 15));
  const tokens = parseAll(dynModel);
  return { stream: encodeWithSplits(tokens, data), litFreq: f1.litFreq, distFreq: f1.distFreq };
}

function tokenFreqs(t: Tokens): { litFreq: Int32Array; distFreq: Int32Array; hasMatch: boolean } {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(32);
  let hasMatch = false;
  for (let i = 0; i < t.count; i++) {
    if (t.isMatch[i]) {
      hasMatch = true;
      litFreq[t.sym[i]]++;
      distFreq[distSymbol(t.dist[i])[0]]++;
    } else {
      litFreq[t.sym[i]]++;
    }
  }
  litFreq[256]++;
  if (!hasMatch) distFreq[0] = 1;
  return { litFreq, distFreq, hasMatch };
}

function encodeBlock(bw: BitWriter, t: Tokens, isLast: boolean): void {
  const { litFreq, distFreq } = tokenFreqs(t);
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // RLE-encode the code lengths.
  const lens = new Uint8Array(hlit + hdist);
  lens.set(litLen.subarray(0, hlit), 0);
  lens.set(distLen.subarray(0, hdist), hlit);
  interface Rle {
    s: number;
    e: number;
    eb: number;
  }
  const rle: Rle[] = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    if (v === 0) {
      let run = 1;
      while (i + run < lens.length && lens[i + run] === 0) run++;
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        rle.push({ s: 18, e: take - 11, eb: 7 });
        r -= take;
      }
      if (r >= 3) {
        rle.push({ s: 17, e: r - 3, eb: 3 });
        r = 0;
      }
      while (r > 0) {
        rle.push({ s: 0, e: 0, eb: 0 });
        r--;
      }
      i += run;
    } else {
      let run = 1;
      while (i + run < lens.length && lens[i + run] === v) run++;
      rle.push({ s: v, e: 0, eb: 0 });
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        rle.push({ s: 16, e: take - 3, eb: 2 });
        r -= take;
      }
      while (r > 0) {
        rle.push({ s: v, e: 0, eb: 0 });
        r--;
      }
      i += run;
    }
  }
  const clFreq = new Int32Array(19);
  for (const r of rle) clFreq[r.s]++;
  let clLen = buildLengths(clFreq, 7);
  // A one-symbol code-length code is not a complete code; force a second.
  let nz = 0;
  for (const l of clLen) if (l > 0) nz++;
  if (nz < 2) {
    const cl2 = new Uint8Array(clLen);
    if (cl2[0] === 0) cl2[0] = 1;
    else cl2[1] = 1;
    clLen = cl2;
  }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLen[CL_ORDER[k]], 3);
  const clCodes = makeCodes(clLen);
  for (const r of rle) {
    bw.writeBits(clCodes.rev[r.s], clLen[r.s]);
    if (r.eb > 0) bw.writeBits(r.e, r.eb);
  }
  const litCodes = makeCodes(litLen);
  const distCodes = makeCodes(distLen);
  for (let k = 0; k < t.count; k++) {
    if (t.isMatch[k]) {
      const s = lenSymbol(t.len[k]);
      bw.writeBits(litCodes.rev[t.sym[k]], litLen[t.sym[k]]);
      if (s[1] > 0) bw.writeBits(s[2], s[1]);
      const ds = distSymbol(t.dist[k]);
      bw.writeBits(distCodes.rev[ds[0]], distLen[ds[0]]);
      if (ds[1] > 0) bw.writeBits(ds[2], ds[1]);
    } else {
      bw.writeBits(litCodes.rev[t.sym[k]], litLen[t.sym[k]]);
    }
  }
  bw.writeBits(litCodes.rev[256], litLen[256]);
}

// Compress `data` with the optimal parser. chainLimit and dpPasses tune
// effort; both are fixed functions of the input size, never of the clock.
// ---------- fast optimal-parse refinement ----------

// Optimal parse with a dense hash chain and an end-check prune. Only
// record-high match lengths (and lengths one or two shorter, for alignment)
// are swept, which keeps the parse fast while capturing most of the gain
// over lazy matching on varied, photo-like data.
function dpParseFast(d: Uint8Array, litLen: Uint8Array, distLen: Uint8Array, chainLimit: number): Tokens {
  const n = d.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b];
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const s = lenSymbol(L);
    lenCost[L] = litLen[s[0]] + s[1];
  }
  const distCost = new Float64Array(32769);
  for (let dist = 1; dist <= 32768; dist++) {
    const s = distSymbol(dist);
    distCost[dist] = distLen[s[0]] + s[1];
  }
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci !== Infinity) {
      const nc = ci + litCost[d[i]];
      if (nc < cost[i + 1]) {
        cost[i + 1] = nc;
        prevLen[i + 1] = 1;
        prevDist[i + 1] = 0;
      }
    }
    if (ci !== Infinity && i + 2 < n) {
      const h = hashOf(d, i);
      const maxLen = Math.min(258, n - i);
      let p = head[h];
      let walked = 0;
      let bestLen = 0;
      const recLen: number[] = [];
      const recDist: number[] = [];
      while (p !== -1 && walked < chainLimit) {
        walked++;
        const dist = i - p;
        if (dist > 32768) break;
        if (bestLen >= 3) {
          if (d[p + bestLen] !== d[i + bestLen] || d[p + bestLen - 1] !== d[i + bestLen - 1]) {
            p = prev[p];
            continue;
          }
        }
        let len = 0;
        while (len < maxLen && d[p + len] === d[i + len]) len++;
        if (len >= 3 && len > bestLen) {
          bestLen = len;
          recLen.push(len);
          recDist.push(dist);
          if (len >= maxLen) break;
        }
        p = prev[p];
      }
      if (recLen.length > 0) {
        const candL = new Set<number>();
        for (const L of recLen) {
          candL.add(L);
          if (L - 1 >= 3) candL.add(L - 1);
          if (L - 2 >= 3) candL.add(L - 2);
        }
        for (const L of candL) {
          let dc = Infinity;
          let dd = 0;
          for (let r = 0; r < recLen.length; r++) {
            if (recLen[r] >= L) {
              dc = distCost[recDist[r]];
              dd = recDist[r];
              break;
            }
          }
          if (dc === Infinity) continue;
          const nc = ci + lenCost[L] + dc;
          if (nc < cost[i + L]) {
            cost[i + L] = nc;
            prevLen[i + L] = L;
            prevDist[i + L] = dd;
          }
        }
      }
    }
    if (i + 2 < n) {
      const h = hashOf(d, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  const isMatch: number[] = [];
  const sym: number[] = [];
  const lenA: number[] = [];
  const distA: number[] = [];
  if (cost[n] === Infinity) {
    for (let i = 0; i < n; i++) {
      isMatch.push(0);
      sym.push(d[i]);
      lenA.push(0);
      distA.push(0);
    }
  } else {
    let pos = n;
    while (pos > 0) {
      const L = prevLen[pos];
      const D = prevDist[pos];
      if (L === 1) {
        isMatch.push(0);
        sym.push(d[pos - 1]);
        lenA.push(0);
        distA.push(0);
      } else {
        isMatch.push(1);
        sym.push(lenSymbol(L)[0]);
        lenA.push(L);
        distA.push(D);
      }
      pos -= L;
    }
    isMatch.reverse();
    sym.reverse();
    lenA.reverse();
    distA.reverse();
  }
  return {
    isMatch: Uint8Array.from(isMatch),
    sym: Int32Array.from(sym),
    len: Int32Array.from(lenA),
    dist: Int32Array.from(distA),
    count: isMatch.length,
  };
}

// Encode one token stream, trying several Huffman block sizes and keeping
// the smallest encoding. A match may reach back over a block boundary; only
// the Huffman tables reset per block.
function encodeWithSplits(tokens: Tokens, data: Uint8Array): Uint8Array {
  const splitSizes = [65536, 131072, 262144, 524288, 1048576, 1 << 30];
  let best: Uint8Array | null = null;
  for (const split of splitSizes) {
    const bw = new BitWriter();
    bw.bytes.push(0x78, 0x9c);
    let covered = 0;
    let blockStart = 0;
    const starts: number[] = [0];
    for (let k = 0; k < tokens.count; k++) {
      covered += tokens.isMatch[k] ? tokens.len[k] : 1;
      if (covered - blockStart >= split && k + 1 < tokens.count) {
        starts.push(k + 1);
        blockStart = covered;
      }
    }
    starts.push(tokens.count);
    for (let b = 0; b + 1 < starts.length; b++) {
      const sub: Tokens = {
        isMatch: tokens.isMatch.subarray(starts[b], starts[b + 1]),
        sym: tokens.sym.subarray(starts[b], starts[b + 1]),
        len: tokens.len.subarray(starts[b], starts[b + 1]),
        dist: tokens.dist.subarray(starts[b], starts[b + 1]),
        count: starts[b + 1] - starts[b],
      };
      encodeBlock(bw, sub, b + 2 === starts.length);
    }
    bw.finish();
    const ad = adler32(data);
    bw.bytes.push((ad >>> 24) & 0xff, (ad >>> 16) & 0xff, (ad >>> 8) & 0xff, ad & 0xff);
    const out = Uint8Array.from(bw.bytes);
    if (best === null || out.length < best.length) best = out;
  }
  return best as Uint8Array;
}

// One optimal-parse pass over `data`, priced with code lengths built from
// `litFreq`/`distFreq` (the lazy pass's token frequencies).
function compressDP(data: Uint8Array, litFreq: Int32Array, distFreq: Int32Array): Uint8Array {
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  const tokens = dpParseFast(data, litLen, distLen, 96);
  return encodeWithSplits(tokens, data);
}

// ---------- PNG assembly ----------

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let k = 0; k < 4; k++) out[at + 4 + k] = type.charCodeAt(k);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- per-image encode ----------

interface Candidate {
  form: Form;
  raw: Uint8Array;
  zlib9: Uint8Array;
  bytes: number;
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const an = analyse(rgba);
  const forms = formsOf(rgba, an);
  let best: Candidate | null = null;
  for (const form of forms) {
    const choices: (number | string)[] = form.colourType === 3 ? [0, 'minsum', 'pairs'] : [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
    const raws = filteredAll(form.samples, width, height, form.bpp, choices);
    // Rank at zlib level 6 (fast), then re-screen the best two at level 9:
    // the level-6 ranking is near-identical, and only the level-9 size of
    // the winner is ever used.
    const ranked: { raw: Uint8Array; z6: number }[] = [];
    for (const choice of choices) {
      const raw = raws.get(String(choice)) as Uint8Array;
      ranked.push({ raw, z6: deflateSync(raw, { level: 6, memLevel: 9 }).length });
    }
    ranked.sort((a, b) => a.z6 - b.z6);
    for (const { raw } of ranked.slice(0, 2)) {
      const zlib9 = deflateSync(raw, { level: 9, memLevel: 9 });
      const bytes = zlib9.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) {
        best = { form, raw, zlib9: new Uint8Array(zlib9.buffer, zlib9.byteOffset, zlib9.length), bytes };
      }
    }
  }
  const winner = best as Candidate;
  // Optimal-parse the winner; keep whichever stream is smaller.
  const L = winner.raw.length;
  const chain = 4096;
  const goodEnough = 258;
  let idat = winner.zlib9;
  try {
    const opt = compressOptimal(winner.raw, chain, goodEnough);
    if (opt.stream.length < idat.length) idat = opt.stream;
    // Optimal-parse refinement: on large images where lazy matching did
    // not clearly beat zlib level 9, one optimal-parse pass (priced with
    // the lazy pass's frequencies) usually wins several percent.
    if (winner.raw.length > 800000 && idat.length > 0.99 * winner.zlib9.length) {
      const dp = compressDP(winner.raw, opt.litFreq, opt.distFreq);
      if (dp.length < idat.length) idat = dp;
    }
  } catch {
    // Any failure in the experimental encoder falls back to zlib level 9.
  }
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, winner.form.colourType)]];
  if (winner.form.plte !== null) chunks.push(['PLTE', winner.form.plte]);
  if (winner.form.trns !== null) chunks.push(['tRNS', winner.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main ----------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  let file: Buffer;
  try {
    file = readFileSync(inPath);
  } catch {
    continue;
  }
  const image = decodePng(new Uint8Array(file.buffer, file.byteOffset, file.byteLength));
  const out = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
