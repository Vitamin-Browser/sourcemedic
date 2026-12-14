// Python semantics the Node ports of `cluster_prompt.py` and `guided_inference.py` need to produce
// byte-identical output: `json.dumps` / `json.loads`, `str()` / `repr()`, truthiness, `round()`,
// float `sum()`, `str.strip()`, code-point lengths and slices, and the `\s` of `re`.
//
// Known limits, inherent to JavaScript values: a JS number does not say whether it was a Python int
// or float (`1` vs `1.0`; wrap a value in `pyFloat()` where a float must be written), integers beyond
// 2**53 lose precision, and objects list integer-like keys ("0", "12") before the others.

/** A number written the way Python writes a float (`0.0`, `1e-05`). */
export class PyFloat {
  constructor(value) { this.value = Number(value); }
  valueOf() { return this.value; }
}
export const pyFloat = (value) => new PyFloat(value);
/** A float wrapper, this module's or another's of the same shape (`py_semantics.mjs` has its own). */
export const isPyFloat = (v) => v instanceof PyFloat
  || (v !== null && typeof v === 'object' && v.constructor?.name === 'PyFloat' && typeof v.value === 'number');

/** Python's `\s` (and `str.isspace()`) characters, as the body of a regex character class. */
export const PY_WS = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const STRIP_RE = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, 'g');

/** `str.strip()` with no argument. */
export function pyStrip(s) {
  return String(s).replace(STRIP_RE, '');
}

const SURROGATE_RE = /[\ud800-\udfff]/;

/** `len(s)`: code points, not UTF-16 units. */
export function cpLen(s) {
  if (!SURROGATE_RE.test(s)) return s.length;
  let n = 0;
  for (const _ of s) n++; // eslint-disable-line no-unused-vars
  return n;
}

/** UTF-16 index of code point `cp` in `s` (`s.length` when past the end). */
function cpToUnit(s, cp) {
  if (!SURROGATE_RE.test(s)) return Math.min(cp, s.length);
  let unit = 0;
  let n = 0;
  for (const ch of s) {
    if (n === cp) return unit;
    unit += ch.length;
    n++;
  }
  return unit;
}

/** `s[start:end]` by code points (non-negative bounds, `end` optional). */
export function cpSlice(s, start, end) {
  const a = cpToUnit(s, start);
  return end === undefined ? s.slice(a) : s.slice(a, cpToUnit(s, end));
}

/** Map from UTF-16 index to code-point index for `s` (length `s.length + 1`), or null when they agree. */
export function unitToCpMap(s) {
  if (!SURROGATE_RE.test(s)) return null;
  const map = new Uint32Array(s.length + 1);
  let cp = 0;
  for (let i = 0; i < s.length; i++) {
    map[i] = cp;
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        map[i + 1] = cp;
        i++;
      }
    }
    cp++;
  }
  map[s.length] = cp;
  return map;
}

export const isDict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !isPyFloat(v);

/** Python truthiness of a JSON-like value. */
export function pyTruthy(v) {
  if (v === null || v === undefined || v === false || v === '') return false;
  if (typeof v === 'number') return v !== 0; // NaN is truthy in Python
  if (isPyFloat(v)) return v.value !== 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/** `a or b or ...`. */
export function pyOr(...values) {
  for (let i = 0; i < values.length - 1; i++) if (pyTruthy(values[i])) return values[i];
  return values[values.length - 1];
}

/** `d.get(k)` (`undefined` counts as absent), or `d.get(k, dflt)`. */
export function pyGet(d, key, dflt = null) {
  if (!isDict(d)) {
    throw new TypeError(`'${pyTypeName(d)}' object has no attribute 'get'`);
  }
  return Object.hasOwn(d, key) && d[key] !== undefined ? d[key] : dflt;
}

/** `d[k]`, raising like a KeyError when absent. */
export function pyItem(d, key) {
  if (Array.isArray(d) || typeof d === 'string') {
    throw new TypeError(`${pyTypeName(d)} indices must be integers or slices, not str`);
  }
  if (!isDict(d) || !Object.hasOwn(d, key) || d[key] === undefined) {
    const err = new Error(`KeyError: ${pyRepr(key)}`);
    err.name = 'KeyError';
    throw err;
  }
  return d[key];
}

export function pyTypeName(v) {
  if (v === null || v === undefined) return 'NoneType';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (isPyFloat(v)) return 'float';
  if (typeof v === 'string') return 'str';
  if (Array.isArray(v)) return 'list';
  return 'dict';
}

/** `seq[start:end]` for a list or a string (by code points); negative bounds as in Python. */
export function pySlice(seq, start, end) {
  if (typeof seq === 'string') {
    const n = cpLen(seq);
    const norm = (i, dflt) => (i === undefined ? dflt : i < 0 ? Math.max(0, n + i) : Math.min(i, n));
    const a = norm(start, 0);
    const b = norm(end, n);
    return b <= a ? '' : cpSlice(seq, a, b);
  }
  if (Array.isArray(seq)) return seq.slice(start ?? 0, end);
  if (isDict(seq)) throw new TypeError(`unhashable type: 'slice'`);
  throw new TypeError(`'${pyTypeName(seq)}' object is not subscriptable`);
}

/** `list(x)`: a list as is, a string's characters, a dict's keys. */
export function pyList(x) {
  if (Array.isArray(x)) return [...x];
  if (typeof x === 'string') return [...x];
  if (isDict(x)) return Object.keys(x);
  throw new TypeError(`'${pyTypeName(x)}' object is not iterable`);
}

/** `len(x)`. */
export function pyLen(x) {
  if (typeof x === 'string') return cpLen(x);
  if (Array.isArray(x)) return x.length;
  if (isDict(x)) return Object.keys(x).length;
  throw new TypeError(`object of type '${pyTypeName(x)}' has no len()`);
}

// --- numbers ---------------------------------------------------------------------------------

/** `repr(float)` (`json.dumps` uses it too, with `NaN` / `Infinity` for the non-finite values). */
export function pyFloatRepr(x, { json = false } = {}) {
  if (Number.isNaN(x)) return json ? 'NaN' : 'nan';
  if (x === Infinity) return json ? 'Infinity' : 'inf';
  if (x === -Infinity) return json ? '-Infinity' : '-inf';
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const sign = x < 0 ? '-' : '';
  // Number::toString gives the shortest round-trip digits (closest when several), like Python.
  const js = String(Math.abs(x));
  let digits;
  let exp; // decimal exponent of the first digit
  const e = js.indexOf('e');
  if (e >= 0) {
    const mant = js.slice(0, e);
    exp = Number(js.slice(e + 1));
    digits = mant.replace('.', '');
  } else {
    const dot = js.indexOf('.');
    const intPart = dot >= 0 ? js.slice(0, dot) : js;
    const frac = dot >= 0 ? js.slice(dot + 1) : '';
    if (intPart !== '0') {
      exp = intPart.length - 1;
      digits = (intPart + frac).replace(/0+$/, '');
    } else {
      const lead = frac.match(/^0*/)[0].length;
      exp = -lead - 1;
      digits = frac.slice(lead);
    }
  }
  digits = digits.replace(/0+$/, '') || '0';
  if (exp >= -4 && exp < 16) {
    if (exp >= 0) {
      if (digits.length <= exp + 1) return `${sign}${digits}${'0'.repeat(exp + 1 - digits.length)}.0`;
      return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
    }
    return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
  }
  const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  const expStr = exp < 0 ? `-${String(-exp).padStart(2, '0')}` : `+${String(exp).padStart(2, '0')}`;
  return `${sign}${mant}e${expStr}`;
}

/** How a JS number is written: an integer as a Python int (except -0), anything else as a float. */
function numberRepr(x, json) {
  if (Number.isSafeInteger(x) && !Object.is(x, -0)) return String(x);
  return pyFloatRepr(x, { json });
}

const FLOAT_STR_RE = new RegExp(
  `^[${PY_WS}]*[+-]?(?:(?:(?:\\d(?:_?\\d)*)?\\.\\d(?:_?\\d)*|\\d(?:_?\\d)*\\.?)(?:[eE][+-]?\\d(?:_?\\d)*)?|inf(?:inity)?|nan)[${PY_WS}]*$`,
  'i',
);

/** `float(v)`. */
export function pyFloatOf(v) {
  if (isPyFloat(v)) return v.value;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') {
    if (!FLOAT_STR_RE.test(v)) throw new Error(`ValueError: could not convert string to float: ${pyRepr(v)}`);
    const t = pyStrip(v).replace(/_/g, '').toLowerCase();
    const neg = t.startsWith('-');
    const body = t.replace(/^[+-]/, '');
    if (body.startsWith('inf')) return neg ? -Infinity : Infinity;
    if (body === 'nan') return NaN;
    return Number(t);
  }
  throw new TypeError(`float() argument must be a string or a real number, not '${pyTypeName(v)}'`);
}

/** `int(v)`. */
export function pyInt(v) {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (isPyFloat(v)) v = v.value;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`cannot convert float ${pyFloatRepr(v)} to integer`);
    return Math.trunc(v) || 0;
  }
  if (typeof v === 'string') {
    const t = pyStrip(v);
    if (!/^[+-]?\d(?:_?\d)*$/.test(t)) throw new Error(`ValueError: invalid literal for int() with base 10: ${pyRepr(v)}`);
    return Number(t.replace(/_/g, ''));
  }
  throw new TypeError(`int() argument must be a string, a bytes-like object or a real number, not '${pyTypeName(v)}'`);
}

/** `round(x)` -> int, ties to even. */
export function pyRoundInt(x) {
  if (!Number.isFinite(x)) throw new Error(`cannot convert float ${pyFloatRepr(x)} to integer`);
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** `round(x, ndigits)` for a float: correctly rounded, exact ties to even. */
export function pyRound(x, ndigits) {
  if (!Number.isFinite(x)) return x;
  const ax = Math.abs(x);
  if (ax >= 1e21 || ndigits > 100) return x;
  let s = ax.toFixed(ndigits); // correctly rounded, exact ties away from zero
  const exact = ax.toFixed(100);
  const dot = exact.indexOf('.');
  const rest = exact.slice(dot + 1 + ndigits);
  if (/^50*$/.test(rest)) {
    // An exact tie: keep the truncated value when its last digit is even.
    const trunc = exact.slice(0, ndigits ? dot + 1 + ndigits : dot);
    const last = Number(trunc[trunc.length - 1]);
    if (last % 2 === 0) s = trunc;
  }
  return Number((x < 0 || Object.is(x, -0) ? '-' : '') + s);
}

/** `sum(floats)` as CPython 3.12+ computes it (start 0, Neumaier-compensated). */
export function pySumFloats(xs) {
  if (!xs.length) return 0;
  let f = 0 + xs[0];
  let c = 0;
  for (let i = 1; i < xs.length; i++) {
    const x = xs[i];
    const t = f + x;
    if (Math.abs(f) >= Math.abs(x)) c += (f - t) + x;
    else c += (x - t) + f;
    f = t;
  }
  if (c && Number.isFinite(c)) f += c;
  return f;
}

/** `max(a, b)` / `min(a, b)`: the first argument unless the second is strictly larger / smaller. */
export const pyMax2 = (a, b) => (b > a ? b : a);
export const pyMin2 = (a, b) => (b < a ? b : a);

// --- str() / repr() ---------------------------------------------------------------------------

const NON_PRINTABLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;
const hex = (n, w) => n.toString(16).padStart(w, '0');

/** `repr(str)`. */
export function pyStrRepr(s) {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === quote || ch === '\\') out += `\\${ch}`;
    else if (ch === '\t') out += '\\t';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (c < 0x20 || c === 0x7f) out += `\\x${hex(c, 2)}`;
    else if (c < 0x7f) out += ch;
    else if (ch !== ' ' && NON_PRINTABLE_RE.test(ch)) {
      out += c <= 0xff ? `\\x${hex(c, 2)}` : c <= 0xffff ? `\\u${hex(c, 4)}` : `\\U${hex(c, 8)}`;
    } else out += ch;
  }
  return out + quote;
}

/** `repr(v)` for a JSON-like value. */
export function pyRepr(v) {
  if (typeof v === 'string') return pyStrRepr(v);
  return pyStr(v);
}

/** `str(v)` for a JSON-like value (an f-string `{v}`). */
export function pyStr(v) {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return numberRepr(v, false);
  if (isPyFloat(v)) return pyFloatRepr(v.value);
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  if (typeof v === 'object') {
    return `{${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${pyStrRepr(k)}: ${pyRepr(x)}`).join(', ')}}`;
  }
  return String(v);
}

// --- json ------------------------------------------------------------------------------------

const ESC = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };

function jsonString(s, ensureAscii) {
  const re = ensureAscii ? /[\\"]|[^ -~]/g : /[\x00-\x1f\\"]/g; // eslint-disable-line no-control-regex
  return `"${s.replace(re, (ch) => ESC[ch] || `\\u${hex(ch.charCodeAt(0), 4)}`)}"`;
}

/**
 * `json.dumps(value, ensure_ascii=..., separators=...)` with Python's defaults (`ensure_ascii=True`,
 * `", "` and `": "`). Object members whose value is `undefined` are left out, as absent keys.
 */
export function pyJsonDumps(value, { ensureAscii = true, separators = [', ', ': '] } = {}) {
  const [itemSep, keySep] = separators;
  const enc = (v) => {
    if (v === null || v === undefined) return 'null';
    if (v === true) return 'true';
    if (v === false) return 'false';
    if (typeof v === 'number') return numberRepr(v, true);
    if (isPyFloat(v)) return pyFloatRepr(v.value, { json: true });
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'string') return jsonString(v, ensureAscii);
    if (Array.isArray(v)) return v.length ? `[${v.map(enc).join(itemSep)}]` : '[]';
    if (typeof v === 'object') {
      const parts = [];
      for (const [k, x] of Object.entries(v)) {
        if (x === undefined) continue;
        parts.push(`${jsonString(k, ensureAscii)}${keySep}${enc(x)}`);
      }
      return parts.length ? `{${parts.join(itemSep)}}` : '{}';
    }
    throw new TypeError(`Object of type ${typeof v} is not JSON serializable`);
  };
  return enc(value);
}

/** Python's `json.JSONDecodeError` (a `ValueError`). */
export class PyJsonDecodeError extends Error {
  constructor(msg, pos) {
    super(`${msg}: char ${pos}`);
    this.name = 'JSONDecodeError';
    this.pos = pos;
  }
}

function setKey(obj, key, value) {
  if (key === '__proto__') Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

/** `json.loads(s)` (accepts `NaN`, `Infinity` and `-Infinity` as Python does). */
export function pyJsonLoads(s) {
  s = String(s);
  if (s.startsWith('﻿')) throw new PyJsonDecodeError('Unexpected UTF-8 BOM (decode using utf-8-sig)', 0);
  if (!/NaN|Infinity/.test(s)) {
    try {
      return JSON.parse(s);
    } catch (error) {
      throw new PyJsonDecodeError(error.message, 0);
    }
  }
  let i = 0;
  const n = s.length;
  const ws = () => { while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++; };
  const fail = (msg) => { throw new PyJsonDecodeError(msg, i); };
  const NUM_RE = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
  const str = () => {
    i++; // opening quote
    let out = '';
    for (;;) {
      if (i >= n) fail('Unterminated string starting at');
      const ch = s[i];
      if (ch === '"') { i++; return out; }
      if (ch === '\\') {
        const e = s[i + 1];
        const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[e];
        if (simple !== undefined) { out += simple; i += 2; continue; }
        if (e !== 'u') fail('Invalid \\escape');
        const h = s.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(h)) fail('Invalid \\uXXXX escape');
        let code = parseInt(h, 16);
        i += 6;
        if (code >= 0xd800 && code <= 0xdbff && s[i] === '\\' && s[i + 1] === 'u') {
          const h2 = s.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(h2)) {
            const low = parseInt(h2, 16);
            if (low >= 0xdc00 && low <= 0xdfff) {
              out += String.fromCharCode(code, low);
              i += 6;
              continue;
            }
          }
        }
        out += String.fromCharCode(code);
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) fail('Invalid control character at');
      out += ch;
      i++;
    }
  };
  const value = () => {
    const ch = s[i];
    if (ch === '"') return str();
    if (ch === '{') {
      i++;
      const obj = {};
      ws();
      if (s[i] === '}') { i++; return obj; }
      for (;;) {
        if (s[i] !== '"') fail('Expecting property name enclosed in double quotes');
        const key = str();
        ws();
        if (s[i] !== ':') fail("Expecting ':' delimiter");
        i++;
        ws();
        setKey(obj, key, value());
        ws();
        if (s[i] === '}') { i++; return obj; }
        if (s[i] !== ',') fail("Expecting ',' delimiter");
        i++;
        ws();
      }
    }
    if (ch === '[') {
      i++;
      const arr = [];
      ws();
      if (s[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value());
        ws();
        if (s[i] === ']') { i++; return arr; }
        if (s[i] !== ',') fail("Expecting ',' delimiter");
        i++;
        ws();
      }
    }
    if (s.startsWith('null', i)) { i += 4; return null; }
    if (s.startsWith('true', i)) { i += 4; return true; }
    if (s.startsWith('false', i)) { i += 5; return false; }
    if (s.startsWith('NaN', i)) { i += 3; return NaN; }
    if (s.startsWith('Infinity', i)) { i += 8; return Infinity; }
    if (s.startsWith('-Infinity', i)) { i += 9; return -Infinity; }
    NUM_RE.lastIndex = i;
    const m = NUM_RE.exec(s);
    if (m) { i += m[0].length; return Number(m[0]); }
    return fail('Expecting value');
  };
  ws();
  const out = value();
  ws();
  if (i !== n) fail('Extra data');
  return out;
}
