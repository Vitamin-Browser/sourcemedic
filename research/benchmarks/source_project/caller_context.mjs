/**
 * Compiled caller/usage context extractor (thin wrapper over canonical `service/src/bundle_explorer.mjs`).
 *
 * Delegates directly to `BundleContextEngine` so `research/` and `service/src/` share ONE
 * call/callback/JSX/handler/listener context extractor with zero code drift.
 */
import {BundleContextEngine} from '../../../service/src/bundle_explorer.mjs';

export function extractCallerContext(chunkCode, primaryName, primarySpan, {maxSnippets = 3, maxChars = 180} = {}) {
  if (!chunkCode || !primaryName || !primarySpan) return [];
  const engine = new BundleContextEngine(chunkCode);
  const sites = engine.callSites.get(primaryName) || [];
  const snippets = [];
  const seen = new Set();
  for (const cs of sites) {
    if (snippets.length >= maxSnippets) break;
    // Exclude self-calls inside the primary unit span
    const callerUnit = cs.callerId ? engine.units.get(cs.callerId) : null;
    if (callerUnit && callerUnit.start >= primarySpan.start && callerUnit.end <= primarySpan.end) continue;
    const raw = String(cs.snippet || '').trim();
    const text = raw.length <= maxChars ? raw : raw.slice(0, maxChars - 3) + '...';
    if (text && !seen.has(text)) {
      seen.add(text);
      snippets.push(text);
    }
  }
  return snippets;
}
