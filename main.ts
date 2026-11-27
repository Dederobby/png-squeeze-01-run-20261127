// main.ts — PNG squeeze entry.
// Reads /input/<id>/image.png (1280x720 RGBA stored PNG) and writes the same image
// back as a lossless PNG in as few bytes as possible to /output/<id>/image.png.
// Written from scratch. Node 22, stdlib only (node:fs, node:zlib).
//
// Strategy, per image:
//   1. Decode the stored PNG (inflate + unfilter) to RGBA pixels.
//   2. Analyse: count distinct colours, test for grey (R==G==B) and for alpha.
//   3. Pick the smallest representation:
//        <=256 colours            -> palette (type 3), + tRNS when alpha varies
//        grey, opaque             -> greyscale (type 0)
//        grey, with alpha         -> grey+alpha (type 4)
//        otherwise, opaque        -> RGB (type 2)
//        otherwise                -> RGBA (type 6)
//      Palette entries are ordered by a greedy nearest-neighbour walk in RGBA
//      space so neighbouring indices stay close, which helps the filters.
//   4. Filter every row adaptively: try None/Sub/Up/Average/Paeth and keep the
//      one with the smallest sum of absolute signed filtered bytes.
//   5. Deflate with zlib level 9 (memLevel 9), trying the default and the
//      filtered strategies, and keep the smaller stream.
//   6. Emit a minimal PNG: IHDR, PLTE (type 3 only), tRNS (when needed),
//      one IDAT with the single zlib stream, IEND. Correct CRCs throughout.
//
// Determinism: the work done depends only on the input pixels, never on the
// wall clock, the environment, or anything outside /input. Two runs on the
// same set therefore produce byte-identical output.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { inflateSync, deflateSync, constants as Z } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
// PNG uses CRC-32 (IEEE, polynomial 0xEDB88320). The table is built once.
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c;
}
function crcUpdate(crc, buf) {
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return crc;
}
function crc32(buf) {
  return (crcUpdate(0xFFFFFFFF, buf) ^ 0xFFFFFFFF) >>> 0;
}

// ---------------------------------------------------------------- PNG chunks
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  t.copy(out, 4);
  data.copy(out, 8);
  let crc = crcUpdate(0xFFFFFFFF, t);
  crc = crcUpdate(crc, data);
  out.writeUInt32BE((crc ^ 0xFFFFFFFF) >>> 0, 8 + data.length);
  return out;
}

// ---------------------------------------------------------------- PNG decode
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Unfilter scanlines. `raw` holds height rows, each prefixed by a filter byte.
// `bpp` is bytes per pixel of the colour type. Returns the raw pixel bytes.
function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const o = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? o[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xFF;
      else if (f === 2) v = (v + b) & 0xFF;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xFF;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xFF;
      o[x] = v;
    }
    prev.set(o);
  }
  return out;
}

// Decode a bit-depth-8, non-interlaced PNG to RGBA bytes.
// Supports colour types 0 (grey), 2 (RGB), 3 (palette), 4 (grey+alpha), 6 (RGBA).
function decodePng(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('bad PNG signature');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('only bit depth 8 supported');
  if (interlace !== 0) throw new Error('interlaced PNG not supported');
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const raw = inflateSync(Buffer.concat(idat));
  const pixels = unfilter(raw, width, height, bpp);
  const n = width * height;
  const rgba = Buffer.alloc(n * 4);
  if (colourType === 6) {
    pixels.copy(rgba);
  } else if (colourType === 2) {
    for (let i = 0; i < n; i++) {
      rgba[i * 4] = pixels[i * 3];
      rgba[i * 4 + 1] = pixels[i * 3 + 1];
      rgba[i * 4 + 2] = pixels[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0; i < n; i++) {
      const g = pixels[i];
      rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g; rgba[i * 4 + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0; i < n; i++) {
      const g = pixels[i * 2];
      rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g; rgba[i * 4 + 3] = pixels[i * 2 + 1];
    }
  } else if (colourType === 3) {
    for (let i = 0; i < n; i++) {
      const idx = pixels[i];
      rgba[i * 4] = plte[idx * 3];
      rgba[i * 4 + 1] = plte[idx * 3 + 1];
      rgba[i * 4 + 2] = plte[idx * 3 + 2];
      rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  } else {
    throw new Error('unsupported colour type ' + colourType);
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
// Scan the RGBA pixels once: count distinct colours (capped at 257), test
// whether every pixel is grey, and whether any alpha is below 255.
function analyse(rgba) {
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >> 2);
  const counts = new Map();
  let isGrey = true;
  let hasAlpha = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const r = w & 0xFF;
    const g = (w >> 8) & 0xFF;
    const b = (w >> 16) & 0xFF;
    const a = (w >>> 24) & 0xFF;
    if (r !== g || g !== b) isGrey = false;
    if (a !== 255) hasAlpha = true;
    if (counts.size <= 256) counts.set(w, (counts.get(w) || 0) + 1);
  }
  return { counts, isGrey, hasAlpha, nColours: counts.size };
}

// Order palette entries by a greedy nearest-neighbour walk in RGBA space,
// starting from the most frequent colour. Neighbouring indices then hold
// similar colours, which makes the row filters produce small residues.
function orderPalette(counts) {
  const entries = [];
  for (const [w, c] of counts) {
    entries.push({ w, r: w & 0xFF, g: (w >> 8) & 0xFF, b: (w >> 16) & 0xFF, a: (w >>> 24) & 0xFF, c });
  }
  entries.sort((x, y) => y.c - x.c);
  const used = new Uint8Array(entries.length);
  const order = [];
  let cur = 0;
  used[0] = 1;
  order.push(entries[0]);
  for (let k = 1; k < entries.length; k++) {
    let best = -1;
    let bestD = Infinity;
    const p = order[order.length - 1];
    for (let j = 0; j < entries.length; j++) {
      if (used[j]) continue;
      const e = entries[j];
      const dr = e.r - p.r, dg = e.g - p.g, db = e.b - p.b, da = e.a - p.a;
      const d = dr * dr + dg * dg + db * db + da * da;
      if (d < bestD) { bestD = d; best = j; }
    }
    used[best] = 1;
    order.push(entries[best]);
  }
  return order;
}

// ---------------------------------------------------------------- filtering
// Filter every row with all five PNG filters in a single pass, producing
// the five fixed-filter streams (the same filter on every row) and one
// adaptive stream (per row, the filter with the smallest sum of absolute
// signed filtered bytes). Screenshots are flat, text-heavy images: on them
// the sum-of-absolute-values cost model is a poor predictor of what zlib
// will do with the bytes — a fixed None or a fixed Paeth often compresses
// far better than the adaptive choice, and which one wins changes per
// image. So instead of trusting the cost model, all six candidates are
// produced and the smallest real deflate wins (see bestDeflate below).
// One pass computes all five filters per row, so the extra candidates
// cost extra output buffers but no extra reads of the image.
function filterAll(raw, width, height, bpp) {
  const stride = width * bpp;
  const fixed = [];
  for (let f = 0; f < 5; f++) fixed.push(Buffer.alloc(height * (stride + 1)));
  const adaptive = Buffer.alloc(height * (stride + 1));
  const prev = new Uint8Array(stride);
  const scratch = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * stride, (y + 1) * stride);
    let best = 0;
    let bestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      const s = scratch[f];
      let cost = 0;
      if (f === 0) {
        for (let x = 0; x < stride; x++) { const v = row[x]; s[x] = v; cost += v < 128 ? v : 256 - v; }
      } else if (f === 1) {
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? row[x - bpp] : 0;
          const v = (row[x] - left) & 0xFF;
          s[x] = v; cost += v < 128 ? v : 256 - v;
        }
      } else if (f === 2) {
        for (let x = 0; x < stride; x++) {
          const v = (row[x] - prev[x]) & 0xFF;
          s[x] = v; cost += v < 128 ? v : 256 - v;
        }
      } else if (f === 3) {
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? row[x - bpp] : 0;
          const v = (row[x] - ((left + prev[x]) >> 1)) & 0xFF;
          s[x] = v; cost += v < 128 ? v : 256 - v;
        }
      } else {
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? row[x - bpp] : 0;
          const b = prev[x];
          const c = x >= bpp ? prev[x - bpp] : 0;
          const v = (row[x] - paeth(a, b, c)) & 0xFF;
          s[x] = v; cost += v < 128 ? v : 256 - v;
        }
      }
      if (cost < bestCost) { bestCost = cost; best = f; }
      fixed[f][y * (stride + 1)] = f;
      fixed[f].set(s, y * (stride + 1) + 1);
    }
    adaptive[y * (stride + 1)] = best;
    adaptive.set(scratch[best], y * (stride + 1) + 1);
    prev.set(row);
  }
  return { fixed, adaptive };
}

// ---------------------------------------------------------------- deflate
// Deflate every candidate filtered stream at level 9 (the default
// strategy) and keep the smallest; then try the filtered strategy on the
// winner, which sometimes shaves a little more off flat, text-heavy data,
// and keep the smaller of the two. The number of candidates is fixed
// (five fixed filters plus the adaptive one), so the amount of work — and
// therefore the output — does not depend on the clock or the machine.
function bestDeflate(candidates) {
  let best = null;
  let bestData = null;
  for (const data of candidates) {
    const d = deflateSync(data, { level: 9, memLevel: 9 });
    if (best === null || d.length < best.length) { best = d; bestData = data; }
  }
  const d2 = deflateSync(bestData, { level: 9, memLevel: 9, strategy: Z.Z_FILTERED });
  if (d2.length < best.length) best = d2;
  return best;
}

// ---------------------------------------------------------------- encode
function encodePng(width, height, colourType, idat, plte, trns) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts = [PNG_SIG, chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// Filter a representation's raw bytes with every strategy, deflate the
// smallest candidate, and encode the PNG.
function encodeFiltered(width, height, colourType, raw, bpp, plte, trns) {
  const { fixed, adaptive } = filterAll(raw, width, height, bpp);
  return encodePng(width, height, colourType, bestDeflate([...fixed, adaptive]), plte, trns);
}

// Build the target representation's raw pixel bytes and encode the image.
function compress(img) {
  const { width, height, rgba } = img;
  const n = width * height;
  const { counts, isGrey, hasAlpha, nColours } = analyse(rgba);

  // Greyscale without alpha is always at least as good as a palette for a
  // grey image (same one byte per pixel, no PLTE chunk to carry), so it
  // goes first. A grey image with alpha and few colours still prefers the
  // palette (one byte per pixel plus a short tRNS) over grey+alpha (two
  // bytes per pixel).
  if (isGrey && !hasAlpha) {
    const raw = Buffer.alloc(n);
    for (let i = 0; i < n; i++) raw[i] = rgba[i * 4];
    return encodeFiltered(width, height, 0, raw, 1, null, null);
  }

  if (nColours <= 256) {
    // Palette (colour type 3).
    const order = orderPalette(counts);
    const indexOf = new Map();
    const plte = Buffer.alloc(order.length * 3);
    const alpha = new Uint8Array(order.length);
    for (let i = 0; i < order.length; i++) {
      indexOf.set(order[i].w, i);
      plte[i * 3] = order[i].r;
      plte[i * 3 + 1] = order[i].g;
      plte[i * 3 + 2] = order[i].b;
      alpha[i] = order[i].a;
    }
    const raw = Buffer.alloc(n);
    const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
    for (let i = 0; i < n; i++) raw[i] = indexOf.get(words[i]);
    let trns = null;
    if (hasAlpha) {
      let last = order.length - 1;
      while (last > 0 && alpha[last] === 255) last--;
      trns = Buffer.from(alpha.subarray(0, last + 1));
    }
    return encodeFiltered(width, height, 3, raw, 1, plte, trns);
  }

  if (isGrey) {
    const raw = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      raw[i * 2] = rgba[i * 4];
      raw[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return encodeFiltered(width, height, 4, raw, 2, null, null);
  }

  if (!hasAlpha) {
    const raw = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      raw[i * 3] = rgba[i * 4];
      raw[i * 3 + 1] = rgba[i * 4 + 1];
      raw[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return encodeFiltered(width, height, 2, raw, 3, null, null);
  }

  return encodeFiltered(width, height, 6, rgba, 4, null, null);
}

// ---------------------------------------------------------------- main
// Usage: node main.ts [inputDir] [outputDir]
// The grader runs it as `node /bot/main.ts` with no arguments. In the
// grader's container /input and /input's stand-in are the same place; the
// process driver (and the container) tell the program where they are with
// MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR, so those are read first and the
// /input and /output paths are only the fallback. Explicit arguments, used
// for local testing, win over both. The directories only say where the
// pixels come from and go to — the output depends on the pixels alone.
function main() {
  const inputDir = process.argv[2] || process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.argv[3] || process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const ids = readdirSync(inputDir)
    .filter((d) => /^i\d{3}$/.test(d))
    .sort();
  for (const id of ids) {
    const img = decodePng(readFileSync(`${inputDir}/${id}/image.png`));
    const png = compress(img);
    mkdirSync(`${outputDir}/${id}`, { recursive: true });
    writeFileSync(`${outputDir}/${id}/image.png`, png);
  }
}

main();
