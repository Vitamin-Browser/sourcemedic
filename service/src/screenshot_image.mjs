// Screenshot preparation for the model clients, without native dependencies: the Node port of
// `guided_inference._image_rgb` + the PNG data URL the OpenAI-compatible and Pi clients attach.
//
// Python opens the image with Pillow, converts it to RGB, shrinks it when its longer side exceeds
// `max_dim` (to 40px-aligned dimensions, bicubic) and re-encodes it as PNG. Here PNG is decoded and
// encoded in JavaScript (node:zlib), the RGB conversion follows Pillow's rules for every PNG color
// type and bit depth, and the resize reproduces Pillow's fixed-point bicubic resampling exactly, so
// the pixels sent are the same as Python's (the PNG bytes differ: another deflate stream).
//
// Other formats (JPEG, GIF, WebP, BMP) are not decoded: they are sent as they are, which matches
// Python's pixels when no resize is needed; one larger than `max_dim` is sent unresized.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { pyRoundInt } from './py_compat.mjs';

export const SERVICE_DIR = typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
  ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  : '.';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// --- PNG decoding ----------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(data, offset, width, height, bitsPerPixel) {
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const out = new Uint8Array(stride * height);
  let pos = offset;
  for (let y = 0; y < height; y++) {
    if (pos + 1 + stride > data.length) throw new Error('PNG image data is truncated');
    const ft = data[pos++];
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const raw = data[pos + x];
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = x >= bpp && y > 0 ? out[prev + x - bpp] : 0;
      let v;
      switch (ft) {
        case 0: v = raw; break;
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: v = raw + paeth(a, b, c); break;
        default: throw new Error(`Unknown PNG filter type ${ft}`);
      }
      out[row + x] = v & 0xff;
    }
    pos += stride;
  }
  return { pixels: out, stride, next: pos };
}

/** Sample `i` of a row at `bits` per sample. */
function sampleAt(row, rowStart, i, bits) {
  if (bits === 8) return row[rowStart + i];
  if (bits === 16) return (row[rowStart + 2 * i] << 8) | row[rowStart + 2 * i + 1];
  const perByte = 8 / bits;
  const byte = row[rowStart + Math.floor(i / perByte)];
  const shift = 8 - bits * ((i % perByte) + 1);
  return (byte >> shift) & ((1 << bits) - 1);
}

/** Convert one pass/whole image of raw samples to RGB as Pillow's `convert("RGB")` does. */
function toRgb(raw, stride, width, height, ihdr, palette, out, place) {
  const { colorType, bitDepth } = ihdr;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const graySample = (v) => {
    if (bitDepth === 16) return v > 255 ? 255 : v; // Pillow opens it as I;16 and clips to 8 bits
    if (bitDepth === 8) return v;
    return Math.round((v * 255) / ((1 << bitDepth) - 1)); // 1, 2, 4 bits: scaled to 0..255 (exact)
  };
  const colorSample = (v) => (bitDepth === 16 ? v >> 8 : v); // Pillow keeps the high byte
  for (let y = 0; y < height; y++) {
    const rs = y * stride;
    for (let x = 0; x < width; x++) {
      let r;
      let g;
      let b;
      if (colorType === 3) {
        const idx = sampleAt(raw, rs, x, bitDepth);
        r = palette[idx * 3] ?? 0;
        g = palette[idx * 3 + 1] ?? 0;
        b = palette[idx * 3 + 2] ?? 0;
      } else if (colorType === 0 || colorType === 4) {
        const v = colorType === 0 ? graySample(sampleAt(raw, rs, x, bitDepth)) : colorSample(sampleAt(raw, rs, x * channels, bitDepth));
        r = g = b = v;
      } else {
        r = colorSample(sampleAt(raw, rs, x * channels, bitDepth));
        g = colorSample(sampleAt(raw, rs, x * channels + 1, bitDepth));
        b = colorSample(sampleAt(raw, rs, x * channels + 2, bitDepth));
      }
      const o = place(x, y) * 3;
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
    }
  }
}

const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

/** Decode a PNG to `{width, height, rgb}` (RGB, 3 bytes per pixel), converted as Pillow converts it. */
export function decodePngRgb(buf) {
  const bytes = Buffer.from(buf);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG file');
  let pos = 8;
  let ihdr = null;
  let palette = new Uint8Array(0);
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(pos);
    const type = bytes.toString('latin1', pos + 4, pos + 8);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0), height: data.readUInt32BE(4), bitDepth: data[8], colorType: data[9], interlace: data[12],
      };
    } else if (type === 'PLTE') palette = new Uint8Array(data);
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!ihdr || !idat.length) throw new Error('PNG has no image data');
  const { width, height, bitDepth, colorType, interlace } = ihdr;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels || ![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error(`unsupported PNG color type ${colorType} / depth ${bitDepth}`);
  const inflated = zlib.inflateSync(Buffer.concat(idat));
  const bitsPerPixel = channels * bitDepth;
  const rgb = new Uint8Array(width * height * 3);
  if (!interlace) {
    const { pixels, stride } = unfilter(inflated, 0, width, height, bitsPerPixel);
    toRgb(pixels, stride, width, height, ihdr, palette, rgb, (x, y) => y * width + x);
  } else {
    let offset = 0;
    for (const [x0, y0, dx, dy] of ADAM7) {
      const pw = Math.ceil((width - x0) / dx);
      const ph = Math.ceil((height - y0) / dy);
      if (pw <= 0 || ph <= 0) continue;
      const { pixels, stride, next } = unfilter(inflated, offset, pw, ph, bitsPerPixel);
      offset = next;
      toRgb(pixels, stride, pw, ph, ihdr, palette, rgb, (x, y) => (y0 + y * dy) * width + (x0 + x * dx));
    }
  }
  return { width, height, rgb };
}

// --- PNG encoding ----------------------------------------------------------------------------

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** Encode RGB pixels as an 8-bit RGB PNG (per-row adaptive filter, deflate level 9). */
export function encodePngRgb(width, height, rgb) {
  const stride = width * 3;
  const filtered = Buffer.alloc((stride + 1) * height);
  const cand = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    let best = 0;
    let bestSum = Infinity;
    for (let ft = 0; ft < 5; ft++) {
      const c = cand[ft];
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const raw = rgb[row + x];
        const a = x >= 3 ? rgb[row + x - 3] : 0;
        const b = y > 0 ? rgb[row - stride + x] : 0;
        const cc = x >= 3 && y > 0 ? rgb[row - stride + x - 3] : 0;
        const pred = ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? (a + b) >> 1 : paeth(a, b, cc);
        const v = (raw - pred) & 0xff;
        c[x] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) { bestSum = sum; best = ft; }
    }
    const o = y * (stride + 1);
    filtered[o] = best;
    filtered.set(cand[best], o + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(filtered, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Pillow's bicubic resampling (libImaging/Resample.c, 8 bits per channel) -----------------

const PRECISION_BITS = 32 - 8 - 2;

function bicubicFilter(x) {
  const a = -0.5;
  if (x < 0.0) x = -x;
  if (x < 1.0) return ((a + 2.0) * x - (a + 3.0)) * x * x + 1;
  if (x < 2.0) return (((x - 5) * x + 8) * x - 4) * a;
  return 0.0;
}

function precomputeCoeffs(inSize, outSize) {
  const support0 = 2.0;
  const scale = inSize / outSize;
  const filterscale = scale < 1.0 ? 1.0 : scale;
  const support = support0 * filterscale;
  const ksize = Math.ceil(support) * 2 + 1;
  const bounds = new Int32Array(outSize * 2);
  const kk = new Int32Array(outSize * ksize);
  const k = new Float64Array(ksize);
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale;
    let ww = 0.0;
    const ss = 1.0 / filterscale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    xmax -= xmin;
    for (let x = 0; x < xmax; x++) {
      const w = bicubicFilter((x + xmin - center + 0.5) * ss);
      k[x] = w;
      ww += w;
    }
    for (let x = 0; x < ksize; x++) {
      let v = x < xmax ? k[x] : 0;
      if (x < xmax && ww !== 0.0) v /= ww;
      // normalize_coeffs_8bpc: to fixed point, rounding half away from zero, truncated to int
      kk[xx * ksize + x] = v < 0 ? Math.trunc(-0.5 + v * (1 << PRECISION_BITS)) : Math.trunc(0.5 + v * (1 << PRECISION_BITS));
    }
    bounds[xx * 2] = xmin;
    bounds[xx * 2 + 1] = xmax;
  }
  return { ksize, bounds, kk };
}

const clip8 = (ss) => {
  const v = Math.floor(ss / (1 << PRECISION_BITS));
  return v < 0 ? 0 : v > 255 ? 255 : v;
};

function resampleHorizontal(src, outW, rows, yOffset, { ksize, bounds, kk }) {
  const out = new Uint8Array(outW * rows * 3);
  for (let yy = 0; yy < rows; yy++) {
    const srcRow = (yy + yOffset) * src.width * 3;
    for (let xx = 0; xx < outW; xx++) {
      const xmin = bounds[xx * 2];
      const xmax = bounds[xx * 2 + 1];
      const kb = xx * ksize;
      let s0 = 1 << (PRECISION_BITS - 1);
      let s1 = s0;
      let s2 = s0;
      for (let x = 0; x < xmax; x++) {
        const kv = kk[kb + x];
        const p = srcRow + (x + xmin) * 3;
        s0 += src.rgb[p] * kv;
        s1 += src.rgb[p + 1] * kv;
        s2 += src.rgb[p + 2] * kv;
      }
      const o = (yy * outW + xx) * 3;
      out[o] = clip8(s0);
      out[o + 1] = clip8(s1);
      out[o + 2] = clip8(s2);
    }
  }
  return { width: outW, height: rows, rgb: out };
}

function resampleVertical(src, outH, { ksize, bounds, kk }) {
  const out = new Uint8Array(src.width * outH * 3);
  for (let yy = 0; yy < outH; yy++) {
    const ymin = bounds[yy * 2];
    const ymax = bounds[yy * 2 + 1];
    const kb = yy * ksize;
    for (let xx = 0; xx < src.width; xx++) {
      let s0 = 1 << (PRECISION_BITS - 1);
      let s1 = s0;
      let s2 = s0;
      for (let y = 0; y < ymax; y++) {
        const kv = kk[kb + y];
        const p = ((y + ymin) * src.width + xx) * 3;
        s0 += src.rgb[p] * kv;
        s1 += src.rgb[p + 1] * kv;
        s2 += src.rgb[p + 2] * kv;
      }
      const o = (yy * src.width + xx) * 3;
      out[o] = clip8(s0);
      out[o + 1] = clip8(s1);
      out[o + 2] = clip8(s2);
    }
  }
  return { width: src.width, height: outH, rgb: out };
}

/** `Image.resize((outW, outH), Image.Resampling.BICUBIC)` for an RGB image, pixel-exact (ImagingResampleInner). */
export function resizeBicubicRgb({ width, height, rgb }, outW, outH) {
  const src = { width, height, rgb };
  const needH = outW !== width;
  const needV = outH !== height;
  if (!needH && !needV) return { width, height, rgb: new Uint8Array(rgb) };
  const horiz = precomputeCoeffs(width, outW);
  const vert = precomputeCoeffs(height, outH);
  // Pillow runs the vertical pass first when the height shrinks by more than twice what the width does.
  const horizontalFirst = !((height - outH) > 0 && (height - outH) > (width - outW) * 2);
  if (horizontalFirst) {
    let cur = src;
    let vBounds = vert.bounds;
    if (needH) {
      // Only the rows the vertical pass reads, with its bounds shifted to them.
      const yFirst = vert.bounds[0];
      const yLast = vert.bounds[outH * 2 - 2] + vert.bounds[outH * 2 - 1];
      vBounds = new Int32Array(vert.bounds);
      for (let i = 0; i < outH; i++) vBounds[i * 2] -= yFirst;
      cur = resampleHorizontal(src, outW, yLast - yFirst, yFirst, horiz);
    }
    return needV ? resampleVertical(cur, outH, { ...vert, bounds: vBounds }) : cur;
  }
  const cur = needV ? resampleVertical(src, outH, vert) : src;
  return needH ? resampleHorizontal(cur, outW, cur.height, 0, horiz) : cur;
}

// --- `_image_rgb` and the data URL ------------------------------------------------------------

/** Dimensions of a JPEG / GIF / WebP / BMP from its header, or null when the format is unknown. */
function sniffOther(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    let p = 2;
    while (p + 9 < b.length) {
      if (b[p] !== 0xff) { p++; continue; }
      const marker = b[p + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { p += marker === 0xff ? 1 : 2; continue; }
      const len = b.readUInt16BE(p + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { mime: 'image/jpeg', width: b.readUInt16BE(p + 7), height: b.readUInt16BE(p + 5) };
      }
      p += 2 + len;
    }
    return { mime: 'image/jpeg', width: 0, height: 0 };
  }
  if (b.length >= 10 && b.toString('latin1', 0, 4) === 'GIF8') return { mime: 'image/gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { mime: 'image/webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return { mime: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (b.length >= 26 && b.toString('latin1', 0, 2) === 'BM') return { mime: 'image/bmp', width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)) };
  return null;
}

/** The file `imagePath` names, resolved as `_image_rgb` resolves it (relative paths that are not files
 * are tried against the service directory), or null when there is none. */
export function resolveImagePath(imagePath) {
  if (!imagePath) return null;
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  let p = String(imagePath);
  if (!path.isAbsolute(p) && !isFile(p)) p = path.join(SERVICE_DIR, p);
  return isFile(p) ? p : null;
}

/** 40px-aligned dimensions bounded by `maxDim`, as `_image_rgb` computes them (null: keep the size). */
export function boundedSize(width, height, maxDim = 1280) {
  const dim = Math.max(40, Math.trunc(maxDim));
  if (Math.max(width, height) <= dim) return null;
  const scale = dim / Math.max(width, height);
  const nw = Math.max(40, pyRoundInt((width * scale) / 40.0) * 40);
  const nh = Math.max(40, pyRoundInt((height * scale) / 40.0) * 40);
  return [Math.min(dim, nw), Math.min(dim, nh)];
}

/**
 * `_image_rgb`: the screenshot at `imagePath` as `{width, height, rgb}` bounded by `maxDim`, or null
 * when there is no such file. A format other than PNG comes back as `{width, height, mime, bytes}`
 * (not decoded, never resized).
 */
export function imageRgb(imagePath, maxDim = 1280) {
  const file = resolveImagePath(imagePath);
  if (!file) return null;
  const bytes = fs.readFileSync(file);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) {
    const img = decodePngRgb(bytes);
    const size = boundedSize(img.width, img.height, maxDim);
    return size ? resizeBicubicRgb(img, size[0], size[1]) : img;
  }
  const other = sniffOther(bytes);
  if (!other) throw new Error(`cannot identify image file ${JSON.stringify(file)}`);
  return { ...other, bytes };
}

/** The screenshot as the `data:` URL the OpenAI-compatible and Pi clients attach, or null. */
export function imageDataUrl(imagePath, maxDim = 1280) {
  if (typeof imagePath === 'string' && imagePath.startsWith('data:image/')) return imagePath;
  const img = imageRgb(imagePath, maxDim);
  if (!img) return null;
  if (img.bytes) return `data:${img.mime};base64,${img.bytes.toString('base64')}`;
  return `data:image/png;base64,${encodePngRgb(img.width, img.height, img.rgb).toString('base64')}`;
}
