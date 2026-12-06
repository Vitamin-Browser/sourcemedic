/**
 * Shared Symbol Table — Persistent, Monotonic, Confidence-Tracked Cross-Unit Knowledge Store.
 *
 * Maintains every established mapping discovered while restoring a compiled bundle:
 *   - `emitted -> {restoredName, signature, summary, kind, role, confidence, layer, verified, source}`
 *   - Pre-seeds exact ground-truth anchors from ES/CJS `imports` and `exports` (`pinned: true`).
 *   - Tracks recovered parameter names & object-property schemas per symbol so upstream callers
 *     and downstream callees share connected semantic context.
 *   - Enforces monotonic updates: never overwrites a pinned or higher-layer verified symbol with
 *     a lower-layer or lower-confidence guess.
 */

export class SharedSymbolTable {
  constructor(initial = null) {
    /** @type {Map<string, object>} */
    this.entries = new Map();
    /** @type {Map<string, Set<string>>} */
    this.argShapes = new Map();
    /** @type {Map<string, Set<string>>} */
    this.returnProps = new Map();
    /** @type {Map<string, Array<{fromCaller: string, name: string, role: string|null, summary: string|null, confidence: number}>>} */
    this.topDownHints = new Map();
    if (initial && typeof initial === 'object') {
      for (const [k, v] of Object.entries(initial.entries || {})) {
        this.entries.set(k, {...v});
      }
      for (const [k, list] of Object.entries(initial.argShapes || {})) {
        this.argShapes.set(k, new Set(list));
      }
      for (const [k, list] of Object.entries(initial.returnProps || {})) {
        this.returnProps.set(k, new Set(list));
      }
      for (const [k, list] of Object.entries(initial.topDownHints || {})) {
        this.topDownHints.set(k, Array.isArray(list) ? list.map(x => ({...x})) : []);
      }
    }
  }

  /** Pre-seed an exact ground-truth anchor (e.g., `import { useState as W } from "react"` or `export { ct as produce }`). */
  seedAnchor(emitted, restoredName, {source = 'import', moduleSource = null, signature = null, summary = null} = {}) {
    if (!emitted || !restoredName) return false;
    this.entries.set(emitted, {
      emitted,
      restoredName,
      signature: signature || null,
      summary: summary || (moduleSource ? `imported from ${moduleSource}` : `${source} anchor`),
      kind: source,
      moduleSource: moduleSource || null,
      confidence: 1.0,
      layer: 4, // Anchor tier (strictly above Layer 0..3)
      verified: true,
      pinned: true,
    });
    return true;
  }

  /**
   * Monotonically publish a restored symbol. Returns true if the table was updated.
   * Rejects overwrites of pinned anchors or strictly higher verified layers.
   */
  publish(emitted, {
    restoredName,
    signature = null,
    summary = null,
    kind = 'function',
    role = null,
    paramNames = null,
    confidence = 0.75,
    layer = 1,
    verified = true,
  } = {}) {
    if (!emitted || !restoredName) return false;
    const prev = this.entries.get(emitted);
    if (prev) {
      if (prev.pinned) return false;
      if (prev.verified && !verified) return false;
      if (prev.layer > layer) return false;
      if (prev.layer === layer && (prev.confidence ?? 0) > confidence) return false;
    }
    this.entries.set(emitted, {
      emitted,
      restoredName,
      signature: signature || prev?.signature || null,
      summary: summary || prev?.summary || null,
      kind: kind || prev?.kind || 'function',
      role: role || prev?.role || null,
      paramNames: Array.isArray(paramNames) ? paramNames : (prev?.paramNames || null),
      confidence: Math.max(0, Math.min(1, Number(confidence) || 0)),
      layer: Number(layer) || 0,
      verified: Boolean(verified),
      pinned: false,
    });
    return true;
  }

  /**
   * Record a top-down callee name/role hypothesis proposed by a caller (`fromCaller`).
   * Never overwrites pinned or verified entries; tracks multi-caller consensus votes!
   */
  proposeTopDownHint(emitted, {name, role = null, summary = null, confidence = 0.65, fromCaller = null} = {}) {
    if (!emitted || !name) return false;
    const prev = this.entries.get(emitted);
    if (prev?.pinned) return false;

    const list = this.topDownHints.get(emitted) || [];
    const conf = Math.max(0.05, Math.min(0.95, Number(confidence) || 0.65));
    const idx = list.findIndex(v => v.fromCaller === fromCaller && v.name === name);
    if (idx >= 0) {
      list[idx].confidence = Math.max(list[idx].confidence, conf);
      if (summary) list[idx].summary = summary;
      if (role) list[idx].role = role;
    } else {
      list.push({fromCaller: fromCaller || null, name: String(name), role: role || null, summary: summary || null, confidence: conf});
    }
    this.topDownHints.set(emitted, list);

    // If not yet verified in the symbol table, publish the consensus top-down hypothesis as an unverified Layer-0 soft prior
    // Monotonic: a hint replaces nothing but an earlier hint or a less confident unverified guess.
    const consensus = this.getTopDownConsensus(emitted);
    if (consensus && (!prev || (!prev.verified && (prev.kind === 'top_down_hint' || (prev.confidence ?? 0) < consensus.confidence)))) {
      {
        this.entries.set(emitted, {
          emitted,
          restoredName: consensus.name,
          signature: prev?.signature || null,
          summary: consensus.summary || prev?.summary || null,
          kind: 'top_down_hint',
          role: consensus.role || prev?.role || null,
          paramNames: prev?.paramNames || null,
          confidence: consensus.confidence,
          layer: 0,
          verified: false,
          pinned: false,
          callerVotes: consensus.votes,
        });
      }
    }
    return true;
  }

  /** Aggregate multi-caller top-down name proposals for `emitted` into a weighted consensus prior. */
  getTopDownConsensus(emitted) {
    const list = this.topDownHints.get(emitted);
    if (!list?.length) return null;
    const scores = new Map();
    const meta = new Map();
    for (const v of list) {
      scores.set(v.name, (scores.get(v.name) || 0) + v.confidence);
      if (!meta.has(v.name) || v.confidence > meta.get(v.name).confidence) {
        meta.set(v.name, v);
      }
    }
    let bestName = null, bestScore = -1;
    for (const [n, sc] of scores.entries()) {
      if (sc > bestScore) { bestScore = sc; bestName = n; }
    }
    const m = meta.get(bestName);
    const voteCount = list.filter(v => v.name === bestName).length;
    // Multi-caller agreement boosts soft prior confidence gently (capped at 0.84 so verified Layer 2/3 still wins)
    const boosted = Math.min(0.84, m.confidence + 0.06 * (voteCount - 1));
    return {
      name: bestName,
      role: m.role,
      summary: m.summary,
      confidence: Number(boosted.toFixed(3)),
      votes: voteCount,
      all_hints: list,
    };
  }

  recordArgShape(emitted, propKeys) {
    if (!emitted || !propKeys?.length) return;
    let s = this.argShapes.get(emitted);
    if (!s) { s = new Set(); this.argShapes.set(emitted, s); }
    for (const k of propKeys) if (k) s.add(k);
  }

  recordReturnProps(emitted, propKeys) {
    if (!emitted || !propKeys?.length) return;
    let s = this.returnProps.get(emitted);
    if (!s) { s = new Set(); this.returnProps.set(emitted, s); }
    for (const k of propKeys) if (k) s.add(k);
  }

  get(emitted) {
    return this.entries.get(emitted) || null;
  }

  has(emitted) {
    return this.entries.has(emitted);
  }

  /** Lookup a batch of emitted names, returning compact connected-name records for prompts/tools. */
  lookupMany(names) {
    const out = {};
    for (const n of names || []) {
      const rec = this.entries.get(n);
      if (rec) {
        out[n] = {
          restored_name: rec.restoredName,
          signature: rec.signature,
          summary: rec.summary,
          confidence: rec.confidence,
          layer: rec.layer,
          pinned: Boolean(rec.pinned),
          verified: Boolean(rec.verified),
          ...(rec.callerVotes ? {caller_votes: rec.callerVotes} : {}),
          ...(rec.paramNames ? {param_names: rec.paramNames} : {}),
        };
      }
    }
    return out;
  }

  /** Export settled names and role priors for Layer-2 Z3 MaxSMT reconciliation. */
  toZ3Hints() {
    const pinned = {};
    const softPriors = {};
    const rolePriors = {};
    for (const [emitted, rec] of this.entries.entries()) {
      if (rec.pinned || (rec.verified && rec.layer >= 2 && rec.confidence >= 0.85)) {
        pinned[emitted] = rec.restoredName;
      } else {
        softPriors[emitted] = {name: rec.restoredName, weight: rec.confidence};
      }
      if (rec.role) rolePriors[emitted] = {kind: rec.role};
    }
    return {pinned, soft_priors: softPriors, role_priors: rolePriors};
  }

  stats() {
    let pinned = 0, verified = 0;
    const byLayer = {0: 0, 1: 0, 2: 0, 3: 0, 4: 0};
    for (const rec of this.entries.values()) {
      if (rec.pinned) pinned++;
      if (rec.verified) verified++;
      byLayer[rec.layer] = (byLayer[rec.layer] || 0) + 1;
    }
    return {total: this.entries.size, pinned, verified, by_layer: byLayer};
  }

  toJSON() {
    return {
      entries: Object.fromEntries(this.entries.entries()),
      argShapes: Object.fromEntries([...this.argShapes.entries()].map(([k, v]) => [k, [...v].sort()])),
      returnProps: Object.fromEntries([...this.returnProps.entries()].map(([k, v]) => [k, [...v].sort()])),
      topDownHints: Object.fromEntries(this.topDownHints.entries()),
    };
  }

  static fromJSON(data) {
    return new SharedSymbolTable(data);
  }
}
