// PNG Squeeze: re-encode each 1280x720 RGBA screenshot as the smallest lossless PNG we can manage.
// Strategy: decode to RGBA, try every colour form that holds the pixels exactly (palette by count and by
// luminance, grey, grey+alpha, RGB, RGB+tRNS, RGBA), screen each form against several filter choices with
// zlib level 6, then re-deflate the winner at level 9. Everything is deterministic and work-budgeted:
// no clock reads, so two runs of the same set produce byte-identical output.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 (PNG chunks) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

// ---------- PNG decoding (to RGBA) ----------
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

interface Decoded { rgba: Uint8Array; width: number; height: number }

function decodePng(buf: Uint8Array): Decoded {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('not a PNG');
  let width = 0, height = 0, bitDepth = 0, colourType = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const len = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4);
      bitDepth = data[8]; colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced input not supported');
    } else if (type === 'PLTE') plte = data.slice();
    else if (type === 'tRNS') trns = data.slice();
    else if (type === 'IDAT') idat.push(data.slice());
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`bit depth ${bitDepth} not supported`);
  const ch = CHANNELS[colourType];
  if (!ch) throw new Error(`colour type ${colourType} not supported`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const samples = new Uint8Array(stride * height);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const row = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const out = samples.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= ch ? out[i - ch] : 0;
      const up = prev[i];
      const upLeft = i >= ch ? prev[i - ch] : 0;
      let v = row[i];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error(`filter ${filter} not supported`);
      out[i] = v;
    }
    prev = samples.slice(y * stride, (y + 1) * stride);
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    let kr = -1, kg = -1, kb = -1;
    if (trns && trns.length >= 6) { kr = trns[1]; kg = trns[3]; kb = trns[5]; }
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = samples[s] === kr && samples[s + 1] === kg && samples[s + 2] === kb ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns && trns.length >= 2 ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      const g = samples[s];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (!plte) throw new Error('palette image without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------- Analysis ----------
interface Colour { r: number; g: number; b: number; a: number; count: number }

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const aligned = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(aligned.buffer, aligned.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      colours.push({ r: b[0], g: b[1], b: b[2], a: b[3], count });
    }
  }
  return { opaque, grey, colours };
}

/** The single fully-transparent value usable as a tRNS key, or -1. */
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

// ---------- Forms ----------
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  if (ct === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0, ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.r - y.r || x.g - y.g || x.b - y.b;
    return y.count - x.count || x.r - y.r || x.g - y.g || x.b - y.b;
  });
  const wordOf = (c: Colour) => {
    const b = new Uint8Array(4);
    b[0] = c.r; b[1] = c.g; b[2] = c.b; b[3] = c.a;
    return new Uint32Array(b.buffer)[0];
  };
  const index = new Map(entries.map((c, i) => [wordOf(c), i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const aligned = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(aligned.buffer, aligned.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { plte, trns, indices };
}

const CHANNEL_FILTERS: (number | string)[] = [0, 1, 2, 4, 'minsum', 'pairs'];
const PALETTE_FILTERS: (number | string)[] = [0, 'minsum', 'pairs'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: PALETTE_FILTERS });
    }
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct as 0 | 2 | 4 | 6];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

// ---------- Filtering ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  for (let i = 0; i < cur.length; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else if (type === 4) pred = paeth(left, up, upLeft);
    out[i] = (cur[i] - pred) & 0xff;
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

function pairCount(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

function entropyCost(row: Uint8Array, hist: Uint32Array): number {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let cost = 0;
  for (let i = 0; i < 256; i++) {
    const c = hist[i];
    if (c > 0) cost += c * Math.log2(c);
  }
  return -cost; // lower is better: fewer bits
}

const BRUTE_CONTEXT = 32768;

function filteredData(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const seen = new Uint32Array(65536);
  const hist = new Uint32Array(256);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trials[t].subarray(1));
      else if (choice === 'pairs') cost = pairCount(trials[t].subarray(1), seen, ++stamp);
      else if (choice === 'entropy') cost = entropyCost(trials[t].subarray(1), hist);
      else cost = deflateSync(trials[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// ---------- PNG writing ----------
function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

function pngOf(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, chunk('IHDR', ihdr(width, height, form.colourType))];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const chunkOverhead = (form: Form) =>
  (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY } as const;

// ---------- Optimal-parsing deflate (zopfli-style, work-budgeted) ----------
// Longest-match finding via hash chains, then a shortest-path parse under Huffman bit costs,
// iterated twice. Deterministic: budgets are counts of work, never the clock.

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lengthSymbol(len: number): number {
  let s = 28;
  while (LENGTH_BASE[s] > len) s--;
  return 257 + s;
}
function distSymbol(dist: number): number {
  let s = 29;
  while (DIST_BASE[s] > dist) s--;
  return s;
}

/** Length-limited Huffman code lengths via package-merge. */
function huffmanLengths(counts: Uint32Array, maxBits: number): Uint8Array {
  const n = counts.length;
  const lengths = new Uint8Array(n);
  const symbols: number[] = [];
  for (let i = 0; i < n; i++) if (counts[i] > 0) symbols.push(i);
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) { lengths[symbols[0]] = 1; return lengths; }
  // Package-merge: repeatedly package pairs and merge with leaves.
  type Node = { weight: number; symbol: number; left: Node | null; right: Node | null };
  const leaves: Node[] = symbols
    .map((s) => ({ weight: counts[s], symbol: s, left: null, right: null }))
    .sort((a, b) => a.weight - b.weight || a.symbol - b.symbol);
  let list: Node[] = leaves;
  for (let level = 1; level < maxBits; level++) {
    const packaged: Node[] = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packaged.push({ weight: list[i].weight + list[i + 1].weight, symbol: -1, left: list[i], right: list[i + 1] });
    }
    // Merge packaged with leaves by weight.
    const merged: Node[] = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < packaged.length) {
      if (b >= packaged.length || (a < leaves.length && leaves[a].weight <= packaged[b].weight)) merged.push(leaves[a++]);
      else merged.push(packaged[b++]);
    }
    list = merged;
  }
  const take = 2 * symbols.length - 2;
  const walk = (node: Node, depth: number) => {
    if (node.symbol >= 0) { lengths[node.symbol]++; return; }
    if (node.left) walk(node.left, depth + 1);
    if (node.right) walk(node.right, depth + 1);
  };
  for (let i = 0; i < Math.min(take, list.length); i++) walk(list[i], 0);
  return lengths;
}

function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const maxBits = 15;
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return codes;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(value: number, count: number): void {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    this.write(reverseBits(code, len), len);
  }
  finish(): Uint8Array {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

interface Matches { len: Uint16Array; dist: Uint16Array }

function findMatches(data: Uint8Array, chainLimit: number): Matches {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Uint16Array(n);
  const HASH_BITS = 15;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i: number) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & ((1 << HASH_BITS) - 1)) >>> 0;
  const matchLen = (a: number, b: number, maxLen: number): number => {
    let l = 0;
    // Word-wise compare where safe, then byte-wise tail.
    while (l + 4 <= maxLen) {
      const wa = data[a + l] | (data[a + l + 1] << 8) | (data[a + l + 2] << 16) | (data[a + l + 3] << 24);
      const wb = data[b + l] | (data[b + l + 1] << 8) | (data[b + l + 2] << 16) | (data[b + l + 3] << 24);
      if (wa !== wb) break;
      l += 4;
    }
    while (l < maxLen && data[a + l] === data[b + l]) l++;
    return l;
  };
  for (let i = 0; i + 2 < n; i++) {
    const h = hashAt(i);
    let cand = head[h];
    let bestLen = 0, bestDist = 0;
    const maxLen = Math.min(258, n - i);
    let chain = chainLimit;
    while (cand >= 0 && chain-- > 0) {
      const d = i - cand;
      if (d > 32768) break;
      // Quick reject: byte at current best length must match.
      if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        const l = matchLen(cand, i, maxLen);
        if (l > bestLen && l >= 3) {
          bestLen = l; bestDist = d;
          if (l >= maxLen) break;
          if (l >= 32) chain = Math.min(chain, 4); // good enough: stop searching soon
        }
      }
      cand = prev[cand];
    }
    if (bestLen >= 3) { len[i] = bestLen; dist[i] = bestDist; }
    prev[i] = head[h];
    head[h] = i;
  }
  return { len, dist };
}

interface Token { literal: number; len: number; dist: number } // literal>=0: literal byte; else match

function parseOptimal(data: Uint8Array, matches: Matches, litLen: Uint8Array, distLen: Uint8Array): Token[] {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n); // 0 = literal
  const choiceDist = new Uint16Array(n);
  const litCost = (sym: number) => (litLen[sym] === 0 ? 32 : litLen[sym]);
  const lenCost = (l: number) => {
    const s = lengthSymbol(l);
    return (litLen[s] === 0 ? 32 : litLen[s]) + LENGTH_EXTRA[s - 257];
  };
  const distCost = (d: number) => {
    const s = distSymbol(d);
    return (distLen[s] === 0 ? 32 : distLen[s]) + DIST_EXTRA[s];
  };
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost(data[i]) + cost[i + 1];
    let bl = 0, bd = 0;
    const maxL = matches.len[i];
    if (maxL >= 3) {
      const d = matches.dist[i];
      const dc = distCost(d);
      const limit = Math.min(maxL, n - i);
      for (let l = 3; l <= limit; l++) {
        const c = lenCost(l) + dc + cost[i + l];
        if (c < best) { best = c; bl = l; bd = d; }
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < n) {
    if (choiceLen[i] >= 3) {
      tokens.push({ literal: -1, len: choiceLen[i], dist: choiceDist[i] });
      i += choiceLen[i];
    } else {
      tokens.push({ literal: data[i], len: 0, dist: 0 });
      i++;
    }
  }
  return tokens;
}

function countSymbols(tokens: Token[]): { lit: Uint32Array; dist: Uint32Array } {
  const lit = new Uint32Array(288);
  const dist = new Uint32Array(32);
  for (const t of tokens) {
    if (t.literal >= 0) lit[t.literal]++;
    else {
      lit[lengthSymbol(t.len)]++;
      dist[distSymbol(t.dist)]++;
    }
  }
  lit[256] = 1;
  return { lit, dist };
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(tokens: Token[], litLen: Uint8Array, distLen: Uint8Array, dynamic: boolean): Uint8Array {
  const bw = new BitWriter();
  bw.write(1, 1); // BFINAL
  bw.write(dynamic ? 2 : 1, 2); // BTYPE
  let litCodes: Uint32Array, distCodes: Uint32Array;
  let useLitLen = litLen, useDistLen = distLen;
  if (dynamic) {
    // Trim trailing zero lengths.
    let hlit = 288;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 32;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const all = [...litLen.slice(0, hlit), ...distLen.slice(0, hdist)];
    // RLE-encode lengths.
    type Run = { sym: number; extra: number; extraBits: number };
    const runs: Run[] = [];
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let j = i + 1;
      while (j < all.length && all[j] === v) j++;
      let run = j - i;
      if (v === 0) {
        while (run >= 11) { const take = Math.min(run, 138); runs.push({ sym: 18, extra: take - 11, extraBits: 7 }); run -= take; }
        if (run >= 3) { runs.push({ sym: 17, extra: run - 3, extraBits: 3 }); run = 0; }
        while (run > 0) { runs.push({ sym: 0, extra: 0, extraBits: 0 }); run--; }
      } else {
        runs.push({ sym: v, extra: 0, extraBits: 0 });
        run--;
        while (run >= 3) { const take = Math.min(run, 6); runs.push({ sym: 16, extra: take - 3, extraBits: 2 }); run -= take; }
        while (run > 0) { runs.push({ sym: v, extra: 0, extraBits: 0 }); run--; }
      }
      i = j;
    }
    const clCounts = new Uint32Array(19);
    for (const r of runs) clCounts[r.sym]++;
    const clLen = huffmanLengths(clCounts, 7);
    const clCodes = canonicalCodes(clLen);
    let hclen = 19;
    while (hclen > 4 && clLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
    bw.write(hlit - 257, 5);
    bw.write(hdist - 1, 5);
    bw.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.write(clLen[CLEN_ORDER[k]], 3);
    for (const r of runs) {
      bw.writeCode(clCodes[r.sym], clLen[r.sym]);
      if (r.extraBits > 0) bw.write(r.extra, r.extraBits);
    }
    litCodes = canonicalCodes(litLen);
    distCodes = canonicalCodes(distLen);
  } else {
    useLitLen = new Uint8Array(288);
    for (let s = 0; s < 144; s++) useLitLen[s] = 8;
    for (let s = 144; s < 256; s++) useLitLen[s] = 9;
    for (let s = 256; s < 280; s++) useLitLen[s] = 7;
    for (let s = 280; s < 288; s++) useLitLen[s] = 8;
    useDistLen = new Uint8Array(32).fill(5);
    litCodes = canonicalCodes(useLitLen);
    distCodes = canonicalCodes(useDistLen);
  }
  for (const t of tokens) {
    if (t.literal >= 0) {
      bw.writeCode(litCodes[t.literal], useLitLen[t.literal]);
    } else {
      const ls = lengthSymbol(t.len);
      bw.writeCode(litCodes[ls], useLitLen[ls]);
      const le = LENGTH_EXTRA[ls - 257];
      if (le > 0) bw.write(t.len - LENGTH_BASE[ls - 257], le);
      const ds = distSymbol(t.dist);
      bw.writeCode(distCodes[ds], useDistLen[ds]);
      const de = DIST_EXTRA[ds];
      if (de > 0) bw.write(t.dist - DIST_BASE[ds], de);
    }
  }
  bw.writeCode(litCodes[256], useLitLen[256]);
  return bw.finish();
}

function adler32(data: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function optimalDeflate(data: Uint8Array, chainLimit: number, iterations: number): Uint8Array {
  const matches = findMatches(data, chainLimit);
  // Seed costs from a greedy parse.
  const greedy: Token[] = [];
  for (let i = 0; i < data.length;) {
    if (matches.len[i] >= 3) {
      greedy.push({ literal: -1, len: matches.len[i], dist: matches.dist[i] });
      i += matches.len[i];
    } else {
      greedy.push({ literal: data[i], len: 0, dist: 0 });
      i++;
    }
  }
  let tokens = greedy;
  let litLen = new Uint8Array(288), distLen = new Uint8Array(32);
  for (let it = 0; it < iterations; it++) {
    const counts = countSymbols(tokens);
    litLen = huffmanLengths(counts.lit, 15);
    distLen = huffmanLengths(counts.dist, 15);
    tokens = parseOptimal(data, matches, litLen, distLen);
  }
  const counts = countSymbols(tokens);
  litLen = huffmanLengths(counts.lit, 15);
  distLen = huffmanLengths(counts.dist, 15);
  const dyn = emitBlock(tokens, litLen, distLen, true);
  const fix = emitBlock(tokens, litLen, distLen, false);
  const body = dyn.length <= fix.length ? dyn : fix;
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// Raw-stream size above which the optimal deflate is skipped (work budget for the 60 s wall).
const OPTIMAL_MAX_RAW = 1_000_000;

function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  // Screen every form x filter at zlib 6.
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of formsOf(rgba)) {
    const overhead = chunkOverhead(form);
    for (const choice of form.filters) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN_OPTS).length + overhead;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  const winner = best!;
  // Re-try the winning form with brute-force per-row filters (screened at zlib 6).
  {
    const data = filteredData(winner.form.samples, width, height, winner.form.bpp, 'brute');
    const bytes = deflateSync(data, SCREEN_OPTS).length + chunkOverhead(winner.form);
    if (bytes < winner.bytes) { winner.data = data; winner.bytes = bytes; }
  }
  // Final deflate: zlib 9 both strategies, plus the optimal parse when the stream is small enough.
  let idat: Uint8Array | null = null;
  const consider = (z: Uint8Array) => {
    if (idat === null || z.length < idat.length) idat = new Uint8Array(z.buffer, z.byteOffset, z.length);
  };
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
    consider(deflateSync(winner.data, { level: 9, memLevel: 9, strategy }));
  }
  if (winner.data.length <= OPTIMAL_MAX_RAW) {
    consider(optimalDeflate(winner.data, 48, 2));
  }
  return pngOf(width, height, winner.form, idat!);
}

// ---------- Main ----------
for (const id of readdirSync(IN_DIR).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), squeeze(rgba, width, height));
}
