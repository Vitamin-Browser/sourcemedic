/** Screenshot checks without native image libraries: the format and pixel size of a PNG, JPEG, WebP
 * or GIF from its header (what Pillow's `Image.open` checks against its decompression-bomb limit),
 * and Pillow's `thumbnail` arithmetic (target size, integer `reduce` before the bicubic resample).
 */

/** Pillow's `Image.MAX_IMAGE_PIXELS`; `Image.open` refuses more than twice as many pixels. */
export const DEFAULT_MAX_IMAGE_PIXELS = Math.floor(1024 * 1024 * 1024 / 4 / 3);

/** Pillow's `DecompressionBombError`, with its message. */
export class DecompressionBombError extends Error {
  constructor(pixels, maxImagePixels) {
    super(`Image size (${pixels} pixels) exceeds limit of ${2 * maxImagePixels} pixels, could be decompression bomb DOS attack.`);
    this.name = 'DecompressionBombError';
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngSize(buf) {
  // IHDR is the first chunk: length(4) "IHDR" width(4) height(4).
  if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function gifSize(buf) {
  if (buf.length < 10) return null;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function jpegSize(buf) {
  let i = 2;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xff) { i++; continue; }
    i += 2;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda || i + 1 >= buf.length) return null;
    const segLen = buf.readUInt16BE(i);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 7 > buf.length) return null;
      return { width: buf.readUInt16BE(i + 5), height: buf.readUInt16BE(i + 3) };
    }
    i += segLen;
  }
  return null;
}

function webpSize(buf) {
  if (buf.length < 30) return null;
  const kind = buf.toString('latin1', 12, 16);
  if (kind === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  if (kind === 'VP8 ') {
    // Frame tag (3 bytes), start code 9d 01 2a, then 14-bit width and height.
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (kind === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

const KINDS = {
  png: { mime: 'image/png', ext: '.png' },
  jpeg: { mime: 'image/jpeg', ext: '.jpg' },
  gif: { mime: 'image/gif', ext: '.gif' },
  webp: { mime: 'image/webp', ext: '.webp' },
};

/** `{format, mime, ext, width, height}` of a PNG, JPEG, WebP or GIF image, or null. */
export function probeImage(buf) {
  if (!buf || buf.length < 12) return null;
  let format = null;
  let size = null;
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) { format = 'png'; size = pngSize(buf); }
  else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) { format = 'jpeg'; size = jpegSize(buf); }
  else if (['GIF87a', 'GIF89a'].includes(buf.toString('latin1', 0, 6))) { format = 'gif'; size = gifSize(buf); }
  else if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') { format = 'webp'; size = webpSize(buf); }
  if (!format || !size || !(size.width > 0) || !(size.height > 0)) return null;
  return { format, ...KINDS[format], width: size.width, height: size.height };
}

/** Pillow's decompression-bomb check on an opened image's size (`MAX_IMAGE_PIXELS` falsy: none). */
export function checkDecompressionBomb({ width, height }, maxImagePixels = DEFAULT_MAX_IMAGE_PIXELS) {
  if (!maxImagePixels) return;
  const pixels = width * height;
  if (pixels > 2 * maxImagePixels) throw new DecompressionBombError(pixels, maxImagePixels);
}

/** The size Pillow's `Image.thumbnail((maxW, maxH))` gives, or null when the image already fits. */
export function thumbnailSize(width, height, maxW = 640, maxH = 400) {
  if (maxW >= width && maxH >= height) return null;
  // `round_aspect`: of floor and ceil, the one the key prefers (floor on a tie), at least 1.
  const roundAspect = (number, key) => {
    const lo = Math.floor(number);
    const hi = Math.ceil(number);
    return Math.max(key(hi) < key(lo) ? hi : lo, 1);
  };
  const aspect = width / height;
  let x = maxW;
  let y = maxH;
  if (x / y >= aspect) x = roundAspect(y * aspect, (n) => Math.abs(aspect - n / y));
  else y = roundAspect(x / aspect, (n) => (n === 0 ? 0 : Math.abs(aspect - x / n)));
  return [x, y];
}

/** The integer factors Pillow's `resize(..., reducing_gap=2.0)` reduces by before resampling. */
export function reduceFactors(width, height, outW, outH, reducingGap = 2.0) {
  return [Math.trunc(width / outW / reducingGap) || 1, Math.trunc(height / outH / reducingGap) || 1];
}

/** Pillow's `Image.reduce((fx, fy))` of an RGB image: the average of each block, rounded half up;
 * partial blocks at the right and bottom edges average the pixels they have. */
export function reduceRgb({ width, height, rgb }, fx, fy) {
  const outW = Math.ceil(width / fx);
  const outH = Math.ceil(height / fy);
  const out = Buffer.alloc(outW * outH * 3);
  for (let oy = 0; oy < outH; oy++) {
    const y0 = oy * fy;
    const y1 = Math.min(height, y0 + fy);
    for (let ox = 0; ox < outW; ox++) {
      const x0 = ox * fx;
      const x1 = Math.min(width, x0 + fx);
      const n = (y1 - y0) * (x1 - x0);
      let r = 0; let g = 0; let b = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 3;
          r += rgb[i]; g += rgb[i + 1]; b += rgb[i + 2];
        }
      }
      const o = (oy * outW + ox) * 3;
      const half = n / 2;
      out[o] = Math.min(255, Math.trunc((r + half) / n));
      out[o + 1] = Math.min(255, Math.trunc((g + half) / n));
      out[o + 2] = Math.min(255, Math.trunc((b + half) / n));
    }
  }
  return { width: outW, height: outH, rgb: out };
}
