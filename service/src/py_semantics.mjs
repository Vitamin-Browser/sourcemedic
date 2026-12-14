/** Python semantics the Node ports of `structural_restorer.py`, `map_service.py` and
 * `scripts/server.py` need to behave like them: truthiness and dict lookups by data-derived keys
 * (`toString` and `__proto__` are ordinary keys), `json.dumps` / `json.loads` with Python's exact
 * error messages, `str()` / `repr()`, code-point string lengths and ordering, `float()` / `int()`
 * parsing, and UTF-8 decode errors.
 *
 * Inherent limits: a JS number does not say whether it was a Python int or float (wrap a value in
 * `pyFloat()` where a float must be written), and plain objects list integer-like keys first.
 */

/** A float that prints as Python prints floats (`0.0`, `12.5`, `1e-05`) in `pyJsonDumps` / `pyStr`. */
export class PyFloat {
  constructor(value) { this.value = Number(value); }
  valueOf() { return this.value; }
  toJSON() { return this.value; }
}
export const pyFloat = (value) => new PyFloat(value);
// A float wrapper from another module (same shape) counts too.
const isPyFloat = (v) => v instanceof PyFloat || (v !== null && typeof v === 'object' && v.constructor?.name === 'PyFloat'
  && typeof v.value === 'number');

export const isDict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !isPyFloat(v)
  && !(v instanceof Map) && !(v instanceof Set);

/** A dict keyed by arbitrary strings (no prototype: `toString` or `__proto__` are ordinary keys). */
export const D = (...sources) => {
  const out = Object.create(null);
  for (const src of sources) if (src) for (const k of Object.keys(src)) out[k] = src[k];
  return out;
};

const hasOwn = (d, k) => Object.prototype.hasOwnProperty.call(d, k);

/** `d.get(k)` for a dict from JSON or `D()`: own string keys only. */
export function own(d, k) {
  if (d === null || d === undefined || typeof d !== 'object' || typeof k !== 'string') return undefined;
  return hasOwn(d, k) ? d[k] : undefined;
}

/** `k in d` for a dict. */
export function has(d, k) {
  return d !== null && d !== undefined && typeof d === 'object' && typeof k === 'string' && hasOwn(d, k);
}

/** `d[k] = v`, safe for `__proto__` on ordinary objects. */
export function put(d, k, v) {
  if (k === '__proto__' && Object.getPrototypeOf(d) !== null) {
    Object.defineProperty(d, k, { value: v, writable: true, enumerable: true, configurable: true });
  } else {
    d[k] = v;
  }
  return v;
}

/** `d.setdefault(k, v)`. */
export function setdefault(d, k, v) {
  return has(d, k) ? d[k] : put(d, k, v);
}

/** `Map.setdefault`. */
export function mapSetdefault(m, k, v) {
  if (!m.has(k)) m.set(k, v);
  return m.get(k);
}

/** Python truthiness. */
export function truthy(v) {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'string') return v.length > 0;
  if (isPyFloat(v)) return v.value !== 0;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map || v instanceof Set) return v.size > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return Boolean(v);
}

/** Python `a or b`. */
export const or = (a, b) => (truthy(a) ? a : b);

/** `len()` of a dict, list, set or string (code points). */
export function len(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'string') return pyLen(v);
  if (Array.isArray(v)) return v.length;
  if (v instanceof Map || v instanceof Set) return v.size;
  if (typeof v === 'object') return Object.keys(v).length;
  return 0;
}

const SURROGATE_PAIR_RE = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;
const HAS_SURROGATE_RE = /[\uD800-\uDFFF]/;

/** Python `len(s)`: code points, not UTF-16 units. */
export function pyLen(s) {
  s = String(s);
  if (!HAS_SURROGATE_RE.test(s)) return s.length;
  const pairs = s.match(SURROGATE_PAIR_RE);
  return s.length - (pairs ? pairs.length : 0);
}

/** Python `s[start:end]` by code point. */
export function pySlice(s, start = 0, end = undefined) {
  s = String(s);
  if (!HAS_SURROGATE_RE.test(s)) return s.slice(start, end);
  return Array.from(s).slice(start, end).join('');
}

/** Python's ordering of strings (by code point). */
export function pyCmp(a, b) {
  if (a === b) return 0;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : 1;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  a = String(a);
  b = String(b);
  if (!HAS_SURROGATE_RE.test(a) && !HAS_SURROGATE_RE.test(b)) return a < b ? -1 : a > b ? 1 : 0;
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done && y.done ? 0 : x.done ? -1 : 1;
    const cx = x.value.codePointAt(0);
    const cy = y.value.codePointAt(0);
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
}

/** `sorted(strings)`. */
export const pySorted = (items) => [...items].sort(pyCmp);

// Python's `str.isspace()` characters (what `strip()` removes).
const PY_SPACE = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const LSTRIP_RE = new RegExp(`^[${PY_SPACE}]+`);
const RSTRIP_RE = new RegExp(`[${PY_SPACE}]+$`);
export const pyLstrip = (s) => String(s).replace(LSTRIP_RE, '');
export const pyRstrip = (s) => String(s).replace(RSTRIP_RE, '');
export const pyStrip = (s) => pyRstrip(pyLstrip(s));

/** `ch.isupper()` / `ch.islower()` for one character. */
export const isUpperChar = (ch) => typeof ch === 'string' && ch.length > 0 && /^\p{Uppercase}$/u.test(ch);
export const isLowerChar = (ch) => typeof ch === 'string' && ch.length > 0 && /^\p{Lowercase}$/u.test(ch);
/** `s[0]` and `s[1:]` by code point. */
export const firstChar = (s) => {
  const c = String(s).codePointAt(0);
  return c === undefined ? '' : String.fromCodePoint(c);
};
export const restChars = (s) => String(s).slice(firstChar(s).length);

/** Python's `\w` in a `str` pattern, as the body of a character class (use with the `u` flag). */
export const PY_WORD = '\\p{L}\\p{N}_';

/** `int(x)`: truncation of a number, or a numeric string. */
export function pyInt(v) {
  if (isPyFloat(v)) v = v.value;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new PyError(Number.isNaN(v) ? 'ValueError' : 'OverflowError', `cannot convert float ${pyFloatRepr(v)} to integer`);
    return Math.trunc(v);
  }
  const parsed = parsePyInt(v);
  if (parsed === null) throw new PyError('ValueError', `invalid literal for int() with base 10: ${pyRepr(String(v))}`);
  return parsed;
}

/** `float(x)`. */
export function pyFloatOf(v) {
  if (isPyFloat(v)) return v.value;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return v;
  const parsed = parsePyFloat(v);
  if (parsed === null) throw new PyError('ValueError', `could not convert string to float: ${pyRepr(String(v))}`);
  return parsed;
}

/** Python `int(s)` for a string, or null when Python would raise. */
export function parsePyInt(s) {
  if (typeof s !== 'string') return null;
  const t = pyStrip(s);
  if (!/^[+-]?\d+(?:_\d+)*$/.test(t)) return null;
  return Number(t.replace(/_/g, ''));
}

/** Python `float(s)` for a string, or null when Python would raise. */
export function parsePyFloat(s) {
  if (typeof s === 'number') return s;
  if (typeof s !== 'string') return null;
  const t = pyStrip(s);
  const m = /^([+-]?)(?:(inf|infinity)|(nan))$/i.exec(t);
  if (m) return m[3] ? NaN : (m[1] === '-' ? -Infinity : Infinity);
  const digits = '\\d+(?:_\\d+)*';
  const re = new RegExp(`^[+-]?(?:${digits}(?:\\.(?:${digits})?)?|\\.${digits})(?:[eE][+-]?${digits})?$`);
  if (!re.test(t)) return null;
  return Number(t.replace(/_/g, ''));
}

/** Python's `round(x, ndigits)` for display values (half-even on the decimal text). */
export function pyRound(x, ndigits = 0) {
  if (!Number.isFinite(x)) return x;
  const r = Number(x.toFixed(ndigits));
  // `toFixed` rounds half away from zero on the binary value; Python rounds half to even on it.
  const scaled = x * 10 ** ndigits;
  if (Math.abs(scaled - Math.trunc(scaled)) === 0.5) {
    const down = Math.trunc(scaled);
    const even = down % 2 === 0 ? down : down + Math.sign(scaled);
    return even / 10 ** ndigits;
  }
  return r;
}

/** Python's `repr(float)`. */
export function pyFloatRepr(v) {
  if (Number.isNaN(v)) return 'nan';
  if (v === Infinity) return 'inf';
  if (v === -Infinity) return '-inf';
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0.0';
  const sign = v < 0 ? '-' : '';
  const [mant, expStr] = Math.abs(v).toExponential().split('e');
  const exp = Number(expStr);
  const digits = mant.replace('.', '');
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${m}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  }
  if (exp < 0) return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
  if (digits.length <= exp + 1) return `${sign}${digits}${'0'.repeat(exp + 1 - digits.length)}.0`;
  return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
}

function numberText(v) {
  const isFloat = isPyFloat(v);
  const x = isFloat ? v.value : v;
  if (Number.isNaN(x)) return 'NaN';
  if (x === Infinity) return 'Infinity';
  if (x === -Infinity) return '-Infinity';
  if (isFloat) return pyFloatRepr(x);
  if (Number.isInteger(x)) return Math.abs(x) < 1e21 ? String(x) : BigInt(x).toString();
  return pyFloatRepr(x);
}

const ESCAPES = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };

function jsonString(s, ensureAscii) {
  const re = ensureAscii ? /["\\\x00-\x1f\u007f-￿]/g : /["\\\x00-\x1f]/g;
  return `"${s.replace(re, (ch) => {
    if (ESCAPES[ch]) return ESCAPES[ch];
    const c = ch.charCodeAt(0);
    return `\\u${c.toString(16).padStart(4, '0')}`;
  })}"`;
}

/** Python `json.dumps(value, ensure_ascii=..., separators=...)` (default separators `, ` and `: `).
 * `undefined` prints as `null`, like the `None` a Python `dict.get` gives. */
export function pyJsonDumps(value, { ensureAscii = true, separators = [', ', ': '] } = {}) {
  const [itemSep, keySep] = separators;
  const out = (v) => {
    if (v === null || v === undefined) return 'null';
    if (v === true) return 'true';
    if (v === false) return 'false';
    if (typeof v === 'number' || isPyFloat(v)) return numberText(v);
    if (typeof v === 'string') return jsonString(v, ensureAscii);
    if (typeof v === 'bigint') return v.toString();
    if (Array.isArray(v) || v instanceof Set) {
      const items = [...v];
      return items.length ? `[${items.map(out).join(itemSep)}]` : '[]';
    }
    if (v instanceof Map) {
      if (!v.size) return '{}';
      return `{${[...v].map(([k, x]) => `${jsonString(String(k), ensureAscii)}${keySep}${out(x)}`).join(itemSep)}}`;
    }
    if (typeof v === 'object') {
      const keys = Object.keys(v);
      if (!keys.length) return '{}';
      return `{${keys.map((k) => `${jsonString(k, ensureAscii)}${keySep}${out(v[k])}`).join(itemSep)}}`;
    }
    return 'null';
  };
  return out(value);
}

/** `json.dumps(v, ensure_ascii=False, separators=(",", ":"))`. */
export const pyJsonCompact = (value) => pyJsonDumps(value, { ensureAscii: false, separators: [',', ':'] });

const NON_PRINTABLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

function reprString(s) {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === quote || ch === '\\') out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, '0')}`;
    else if (c > 0x7f && ch !== ' ' && NON_PRINTABLE_RE.test(ch)) {
      out += c <= 0xff ? `\\x${c.toString(16).padStart(2, '0')}`
        : c <= 0xffff ? `\\u${c.toString(16).padStart(4, '0')}` : `\\U${c.toString(16).padStart(8, '0')}`;
    } else out += ch;
  }
  return out + quote;
}

/** Python `repr(value)` for JSON-like values. */
export function pyRepr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (isPyFloat(v)) return pyFloatRepr(v.value);
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : pyFloatRepr(v);
  if (typeof v === 'string') return reprString(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  if (v instanceof Set) return v.size ? `{${[...v].map(pyRepr).join(', ')}}` : 'set()';
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(', ')}}`;
  if (typeof v === 'object') return `{${Object.keys(v).map((k) => `${reprString(k)}: ${pyRepr(v[k])}`).join(', ')}}`;
  return String(v);
}

/** Python `str(value)` (what an f-string prints). */
export const pyStr = (v) => (typeof v === 'string' ? v : pyRepr(v));

/** An exception that prints as Python names it (`RuntimeError: ...`). */
export class PyError extends Error {
  constructor(name, message) {
    super(message);
    this.name = name;
  }
}

/** Python's `json.JSONDecodeError` (a `ValueError`); `pos` and the message count code points. */
export class JSONDecodeError extends Error {
  constructor(msg, doc, pos) {
    const before = doc.slice(0, pos);
    const cp = pyLen(before);
    const lineno = (before.match(/\n/g) || []).length + 1;
    const lastNl = before.lastIndexOf('\n');
    const colno = lastNl < 0 ? cp + 1 : cp - pyLen(doc.slice(0, lastNl));
    super(`${msg}: line ${lineno} column ${colno} (char ${cp})`);
    this.name = 'JSONDecodeError';
    this.msg = msg;
    this.pos = cp;
  }
}

const JSON_WS = new Set([' ', '\t', '\n', '\r']);
const NUMBER_RE = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const SIMPLE_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/** Python `json.loads(text)`: JSON.parse's values, Python's NaN / Infinity, and Python's error
 * messages (`Expecting value: line 1 column 1 (char 0)`). Keys go in as own properties. */
export function pyJsonLoads(text) {
  const s = String(text);
  try {
    return JSON.parse(s);
  } catch { /* Python's own scanner below gives the value (NaN, Infinity) or Python's error */ }
  if (s.startsWith('﻿')) throw new JSONDecodeError('Unexpected UTF-8 BOM (decode using utf-8-sig)', s, 0);
  const skip = (i) => {
    while (i < s.length && JSON_WS.has(s[i])) i++;
    return i;
  };
  const isHex4 = (h) => /^[0-9A-Fa-f]{4}$/.test(h) && h[1] !== 'x' && h[1] !== 'X';
  const scanString = (begin) => {
    let i = begin;
    let out = '';
    for (;;) {
      if (i >= s.length) throw new JSONDecodeError('Unterminated string starting at', s, begin - 1);
      const ch = s[i];
      if (ch === '"') return [out, i + 1];
      if (ch === '\\') {
        i++;
        if (i >= s.length) throw new JSONDecodeError('Unterminated string starting at', s, begin - 1);
        const esc = s[i];
        if (esc === 'u') {
          const hex = s.slice(i + 1, i + 5);
          if (!isHex4(hex)) throw new JSONDecodeError('Invalid \\uXXXX escape', s, i);
          let code = parseInt(hex, 16);
          i += 5;
          if (code >= 0xd800 && code <= 0xdbff && s[i] === '\\' && s[i + 1] === 'u') {
            const hex2 = s.slice(i + 2, i + 6);
            if (!isHex4(hex2)) throw new JSONDecodeError('Invalid \\uXXXX escape', s, i + 1);
            const low = parseInt(hex2, 16);
            if (low >= 0xdc00 && low <= 0xdfff) {
              code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
              i += 6;
            }
          }
          out += String.fromCodePoint(code);
          continue;
        }
        if (!hasOwn(SIMPLE_ESCAPES, esc)) throw new JSONDecodeError('Invalid \\escape', s, i - 1);
        out += SIMPLE_ESCAPES[esc];
        i++;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) throw new JSONDecodeError('Invalid control character at', s, i);
      out += ch;
      i++;
    }
  };
  const scanValue = (i) => {
    if (i >= s.length) return null;
    const ch = s[i];
    if (ch === '"') return scanString(i + 1);
    if (ch === '{') return scanObject(i + 1);
    if (ch === '[') return scanArray(i + 1);
    if (ch === 'n' && s.startsWith('null', i)) return [null, i + 4];
    if (ch === 't' && s.startsWith('true', i)) return [true, i + 4];
    if (ch === 'f' && s.startsWith('false', i)) return [false, i + 5];
    NUMBER_RE.lastIndex = i;
    const m = NUMBER_RE.exec(s);
    if (m) return [Number(m[0]), i + m[0].length];
    if (ch === 'N' && s.startsWith('NaN', i)) return [NaN, i + 3];
    if (ch === 'I' && s.startsWith('Infinity', i)) return [Infinity, i + 8];
    if (ch === '-' && s.startsWith('-Infinity', i)) return [-Infinity, i + 9];
    return null;
  };
  const value = (i) => {
    const r = scanValue(i);
    if (!r) throw new JSONDecodeError('Expecting value', s, i);
    return r;
  };
  const scanObject = (i) => {
    const obj = {};
    i = skip(i);
    if (s[i] === '}') return [obj, i + 1];
    for (;;) {
      if (s[i] !== '"') throw new JSONDecodeError('Expecting property name enclosed in double quotes', s, i);
      const [key, afterKey] = scanString(i + 1);
      i = skip(afterKey);
      if (s[i] !== ':') throw new JSONDecodeError("Expecting ':' delimiter", s, i);
      i = skip(i + 1);
      const [v, end] = value(i);
      put(obj, key, v);
      i = skip(end);
      if (s[i] === '}') return [obj, i + 1];
      if (s[i] !== ',') throw new JSONDecodeError("Expecting ',' delimiter", s, i);
      const comma = i;
      i = skip(i + 1);
      if (s[i] === '}') throw new JSONDecodeError('Illegal trailing comma before end of object', s, comma);
    }
  };
  const scanArray = (i) => {
    const arr = [];
    i = skip(i);
    if (s[i] === ']') return [arr, i + 1];
    for (;;) {
      const [v, end] = value(i);
      arr.push(v);
      i = skip(end);
      if (s[i] === ']') return [arr, i + 1];
      if (s[i] !== ',') throw new JSONDecodeError("Expecting ',' delimiter", s, i);
      const comma = i;
      i = skip(i + 1);
      if (s[i] === ']') throw new JSONDecodeError('Illegal trailing comma before end of array', s, comma);
    }
  };
  const [v, end] = value(skip(0));
  const rest = skip(end);
  if (rest !== s.length) throw new JSONDecodeError('Extra data', s, rest);
  return v;
}

/** Python `bytes.decode("utf-8")`: the text, or a `UnicodeDecodeError` with Python's message. */
export function pyUtf8Decode(buf) {
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { /* locate the error as CPython reports it */ }
  const n = bytes.length;
  const fail = (start, end, reason) => {
    const where = end - start === 1
      ? `byte 0x${bytes[start].toString(16).padStart(2, '0')} in position ${start}`
      : `bytes in position ${start}-${end - 1}`;
    throw new PyError('UnicodeDecodeError', `'utf-8' codec can't decode ${where}: ${reason}`);
  };
  let i = 0;
  while (i < n) {
    const b = bytes[i];
    if (b < 0x80) { i++; continue; }
    let need = 0;
    let lo = 0x80;
    let hi = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) need = 1;
    else if (b >= 0xe0 && b <= 0xef) { need = 2; if (b === 0xe0) lo = 0xa0; if (b === 0xed) hi = 0x9f; }
    else if (b >= 0xf0 && b <= 0xf4) { need = 3; if (b === 0xf0) lo = 0x90; if (b === 0xf4) hi = 0x8f; }
    else fail(i, i + 1, 'invalid start byte');
    for (let k = 1; k <= need; k++) {
      if (i + k >= n) fail(i, n, 'unexpected end of data');
      const c = bytes[i + k];
      const ok = k === 1 ? c >= lo && c <= hi : c >= 0x80 && c <= 0xbf;
      if (!ok) fail(i, i + k, 'invalid continuation byte');
    }
    i += need + 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

/** `Counter(values).most_common(1)[0]`: the first maximum in insertion order, as `[value, count]`. */
export function mostCommon(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null;
  for (const [k, c] of counts) if (!best || c > best[1]) best = [k, c];
  return best;
}

/** `counter[key] += by` on a `D()` dict. */
export function inc(counter, key, by = 1) {
  counter[key] = (has(counter, key) ? counter[key] : 0) + by;
  return counter[key];
}

/** A literal for a RegExp (`re.escape`). */
export const reEscape = (s) => String(s).replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/** `ThreadPoolExecutor(max_workers=limit).map(fn, items)`: at most `limit` at once, results in order. */
export async function mapLimit(items, limit, fn) {
  const list = [...items];
  const results = new Array(list.length);
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (next < list.length && !failed) {
      const i = next++;
      try {
        results[i] = await fn(list[i], i);
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker));
  if (failed) throw failed.error;
  return results;
}

/** `f"{type(exc).__name__}: {exc}"` (or the name alone when the message is empty). */
export function pyErrorText(err) {
  const name = err?.name || 'Exception';
  const msg = err?.message ?? String(err);
  return msg ? `${name}: ${msg}` : name;
}
