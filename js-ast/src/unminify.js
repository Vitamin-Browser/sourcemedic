// Unminify modes for editing and sharing. `normalizeJs` is the printer; this picks the hazard policy.
import { holdRegions } from './held_source.js';
import { normalizeJs } from './normalize.js';
import { parseJsSafe } from './parse.js';
import { mayReadFunctionSource, sourceTextHazards } from './source_hazards.js';

const MODES = new Set(['fast', 'hold', 'safe']);

function knownRegions(hazards) {
  return (hazards?.sourceRegions || []).filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]));
}

/**
 * Readable form of shipped JavaScript.
 *
 * `mode`:
 * - `fast`: pretty-print with `normalizeJs`, no hazard analysis. This is what Sliverback capture
 *   already runs. Function `toString()` text may change.
 * - `hold` (default): pretty-print, but keep every function or class the cheap analyzer can tie to a
 *   `toString` read exactly as shipped. Unknown receivers do not veto the file, so minified bundles
 *   still become readable.
 * - `safe`: like `hold`, and leave the whole file as shipped when any `toString` receiver cannot be
 *   resolved. Number formatting and `Object.prototype.toString` are not treated as source reads.
 *
 * Pass `hazards` to use a precise analyzer (SourceMedic's `protectedRenameBindings`) instead of the
 * cheap one. `sourceMap` is forwarded to `normalizeJs`.
 */
export function unminifyJs(code, { mode = 'hold', sourceMap = false, sourceFileName = 'original.min.js', hazards = null } = {}) {
  const src = String(code || '');
  const chosen = MODES.has(mode) ? mode : 'hold';
  const opts = { sourceMap, sourceFileName };
  if (chosen === 'fast' || !mayReadFunctionSource(src)) return normalizeJs(src, opts);

  const analyzer = hazards || sourceTextHazards;
  if (chosen === 'safe') return normalizeJs(src, { ...opts, hazards: analyzer, holdSourceRegions: true });

  let known = [];
  const held = normalizeJs(src, {
    ...opts,
    holdSourceRegions: true,
    hazards: (ast) => {
      const hz = analyzer(ast) || {};
      known = knownRegions(hz);
      return { ...hz, sourceSensitive: known.length > 0, sourceRegions: known };
    },
  });
  // A method or export that cannot be held comes back as shipped; editing still wants the file readable.
  if (held.ok && held.code === src && known.length) {
    try {
      if (!holdRegions(parseJsSafe(src), src, known)) return normalizeJs(src, opts);
    } catch { /* parse failure already reported by normalizeJs */ }
  }
  return held;
}
