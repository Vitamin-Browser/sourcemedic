// Node port of the backend-independent helpers of `guided_inference.py`: the strict cluster
// restoration JSON schema, per-name confidences / log-probabilities / runner-up names read from
// token logprobs, the model id's context window, and screenshot placement in a chat. Output matches
// Python's for the same input (see tests/test_prompt_parity.mjs).

import {
  PY_WS, isDict, pyFloatOf, pyGet, pyItem, pyMax2, pyMin2, pyRound, pyStr, pySumFloats, pyTruthy, unitToCpMap, cpLen,
} from './py_compat.mjs';

export const JS_ID_PATTERN = '^[A-Za-z_$][A-Za-z0-9_$]{0,48}$';
const JS_ID_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,48}\n?$/; // Python's `$` also matches before a final newline

/**
 * Strict JSON Schema for joint cluster-level translation + top-down callee hinting + domain type naming
 * (`build_cluster_restoration_schema`).
 */
export function buildClusterRestorationSchema({
  unitIds,
  latentTypeIds = null,
  calleeSymbols = null,
  propertyFamilies = null,
  unitBindings = null,
  mode = 'rewrite',
} = {}) {
  const idString = () => ({ type: 'string', pattern: JS_ID_PATTERN });
  const unitProps = {};
  for (const uid of unitIds) {
    if (mode === 'rename_manifest') {
      const bKeys = pyGet(unitBindings || {}, pyStr(uid)) || [];
      const renSchema = { type: 'object', additionalProperties: idString() };
      if (pyTruthy(bKeys)) {
        const props = {};
        for (const k of bKeys) props[pyStr(k)] = idString();
        renSchema.properties = props;
      }
      unitProps[pyStr(uid)] = {
        type: 'object',
        properties: {
          restored_name: idString(),
          summary: { type: 'string', minLength: 2, maxLength: 180 },
          renames: renSchema,
        },
        required: ['restored_name', 'summary', 'renames'],
        additionalProperties: false,
      };
    } else {
      unitProps[pyStr(uid)] = {
        type: 'object',
        properties: {
          restored_name: idString(),
          summary: { type: 'string', minLength: 2, maxLength: 180 },
          code: { type: 'string', minLength: 1 },
        },
        required: ['restored_name', 'summary', 'code'],
        additionalProperties: false,
      };
    }
  }

  const typeProps = {};
  for (const tid of latentTypeIds || []) {
    typeProps[pyStr(tid)] = {
      type: 'object',
      properties: {
        name: idString(),
        summary: { type: 'string', minLength: 2, maxLength: 160 },
      },
      required: ['name', 'summary'],
      additionalProperties: false,
    };
  }

  const calleeProps = {};
  for (const sym of calleeSymbols || []) {
    calleeProps[pyStr(sym)] = {
      type: 'object',
      properties: {
        name: idString(),
        role: { type: 'string', minLength: 2, maxLength: 120 },
      },
      required: ['name', 'role'],
      additionalProperties: false,
    };
  }

  const properties = {
    module_path: { type: 'string', minLength: 3, maxLength: 160 },
    module_summary: { type: 'string', minLength: 4, maxLength: 220 },
    units: {
      type: 'object',
      properties: unitProps,
      required: unitIds.map((u) => pyStr(u)),
      additionalProperties: false,
    },
    type_names: {
      type: 'object',
      properties: typeProps,
      required: Object.keys(typeProps),
      additionalProperties: false,
    },
    callee_hints: {
      type: 'object',
      properties: calleeProps,
      required: Object.keys(calleeProps),
      additionalProperties: false,
    },
  };
  if (pyTruthy(propertyFamilies)) {
    const famProps = {};
    for (const fid of propertyFamilies) famProps[pyStr(fid)] = idString();
    properties.property_names = { type: 'object', properties: famProps, additionalProperties: false };
  }
  return {
    type: 'object',
    properties,
    required: ['module_path', 'module_summary', 'units', 'type_names', 'callee_hints'],
    additionalProperties: false,
  };
}

// `"key": "value"` pairs in the concatenated token text, as Python's
// `re.finditer(r'"([^"\\]{1,64})"\s*:\s*"([^"\\]{1,80})"', full)` finds them, with code-point offsets.
const PAIR_RE = new RegExp(`"([^"\\\\]{1,64})"[${PY_WS}]*:[${PY_WS}]*"([^"\\\\]{1,80})"`, 'gud');

function* namePairs(full) {
  const map = unitToCpMap(full);
  const cp = (u) => (map ? map[u] : u);
  PAIR_RE.lastIndex = 0;
  for (const m of full.matchAll(PAIR_RE)) {
    const [vs, ve] = m.indices[2];
    yield { key: m[1], value: m[2], vStart: cp(vs), vEnd: cp(ve) };
  }
}

function piecesLayout(pieces) {
  const starts = [];
  let full = '';
  let len = 0;
  for (const piece of pieces) {
    starts.push(len);
    full += piece;
    len += cpLen(piece);
  }
  const ends = [...starts.slice(1), len];
  return { full, starts, ends };
}

const CLOSED_NAME_RE = new RegExp(`^[${PY_WS}]*([A-Za-z_$][A-Za-z0-9_$]*)"`, 'u');
const clampLp = (lp, lo) => pyMax2(lo, pyMin2(0.0, pyFloatOf(lp)));

/**
 * Alternative identifier candidates from `top_logprobs` of each manifest value
 * (`extract_symbol_alternatives`): only alternatives whose token also closes the JSON string.
 */
export function extractSymbolAlternatives(lpItems, { maxAlts = 4 } = {}) {
  if (!pyTruthy(lpItems)) return {};
  const pieces = lpItems.map((it) => pyStr(pyGet(it, 'token', '')));
  const { full, ends } = piecesLayout(pieces);
  const out = {};
  let tok = 0;
  for (const { key, value: chosen, vStart, vEnd } of namePairs(full)) {
    if (key === 'virtualPath' || key === 'summary') continue;
    while (tok < pieces.length && ends[tok] <= vStart) tok++;
    if (tok >= pieces.length) break;
    // Only use top_logprobs directly when the value fits inside one token (exact full-name probability).
    if (ends[tok] < vEnd) continue;
    const topList = pyGet(lpItems[tok], 'top_logprobs');
    if (!Array.isArray(topList)) continue;
    const alts = [];
    const seen = new Set([chosen]);
    for (const alt of topList) {
      const closed = CLOSED_NAME_RE.exec(pyStr(pyGet(alt, 'token', '')));
      if (!closed) continue;
      const rawTok = closed[1];
      const lp = pyGet(alt, 'logprob');
      if (seen.has(rawTok) || lp === null || !JS_ID_RE.test(rawTok)) continue;
      seen.add(rawTok);
      const prob = Math.exp(clampLp(lp, -30.0));
      if (prob >= 0.01) alts.push({ name: rawTok, weight: pyRound(prob, 4), source: 'top_logprobs' });
      if (alts.length >= maxAlts) break;
    }
    if (alts.length) out[key] = alts;
  }
  return out;
}

/**
 * Joint log-probability of each proposed `"key": "value"` name (`extract_symbol_logprobs`):
 * `{key: {logp, tokens, first}}`; a key is left out when any of its tokens has no log-probability.
 */
export function extractSymbolLogprobs(tokenTexts, tokenLogprobs) {
  if (!pyTruthy(tokenTexts) || !pyTruthy(tokenLogprobs) || tokenTexts.length !== tokenLogprobs.length) return {};
  const { full, starts, ends } = piecesLayout(tokenTexts);
  const out = {};
  let tok = 0;
  for (const { key, vStart, vEnd } of namePairs(full)) {
    if (key === 'virtualPath' || key === 'summary') continue;
    while (tok < tokenTexts.length && ends[tok] <= vStart) tok++;
    const lps = [];
    for (let i = tok; i < tokenTexts.length && starts[i] < vEnd; i++) lps.push(tokenLogprobs[i]);
    if (!lps.length || lps.some((lp) => lp === null || lp === undefined)) continue;
    const clean = lps.map((lp) => clampLp(lp, -30.0));
    out[key] = { logp: pyRound(pySumFloats(clean), 4), tokens: clean.length, first: pyRound(clean[0], 4) };
  }
  return out;
}

/**
 * Length-normalized probability `exp(mean(logp))` of every `"key": "value"` in JSON output
 * (`extract_symbol_confidences_from_pieces`); a missing log-probability counts as -0.5.
 */
export function extractSymbolConfidencesFromPieces(tokenTexts, tokenLogprobs) {
  if (!pyTruthy(tokenTexts) || tokenTexts.length !== tokenLogprobs.length) return {};
  let full = '';
  const charLp = [];
  for (let i = 0; i < tokenTexts.length; i++) {
    const piece = tokenTexts[i];
    const lp = tokenLogprobs[i];
    const lpVal = lp !== null && lp !== undefined ? pyFloatOf(lp) : -0.5;
    full += piece;
    const n = cpLen(piece);
    for (let j = 0; j < n; j++) charLp.push(lpVal);
  }
  const confs = {};
  for (const { key, vStart, vEnd } of namePairs(full)) {
    if (key === 'virtualPath' || key === 'summary') continue;
    if (vEnd > vStart && vEnd <= charLp.length) {
      const meanLp = pySumFloats(charLp.slice(vStart, vEnd)) / (vEnd - vStart);
      confs[key] = pyRound(Math.exp(pyMax2(-10.0, pyMin2(0.0, meanLp))), 4);
    }
  }
  return confs;
}

/** The context length a model id states (`...:peft:65536:free` -> 65536), else null. */
export function modelContextWindow(model) {
  const m = /:([0-9]{4,7})(?=:|\n?$)/.exec(pyStr(pyTruthy(model) ? model : ''));
  return m ? Number(m[1]) : null;
}

/**
 * Put `blocks` before the FIRST user message's text, so repair turns keep the
 * `[system, image + user1, assistant1]` prefix (and its KV cache) instead of re-encoding the image.
 */
export function attachToFirstUser(messages, blocks) {
  const out = messages.map((m) => ({ ...m }));
  const idx = out.findIndex((m) => pyGet(m, 'role') === 'user');
  if (idx < 0) return out;
  const content = pyGet(out[idx], 'content', '');
  if (typeof content !== 'string') return out;
  out[idx].content = [...blocks, { type: 'text', text: pyItem(out[idx], 'content') }]; // KeyError when absent, as in Python
  return out;
}

export { isDict };
