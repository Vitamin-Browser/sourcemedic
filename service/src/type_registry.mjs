/**
 * Latent Domain-Type / Struct Registry (canonical home: service/src/).
 *
 * Recovers unnamed shared data structures across a compiled bundle purely from static AST
 * property-access & object-construction shapes (compiled evidence only — never authored source):
 *   1. Extracts per-binding property sets (`x.base_`, `x.copy_`, `const { id, role } = u`) and
 *      object-literal shapes (`{ id, name, role }`) across every unit in the bundle.
 *   2. Clusters overlapping property sets (Jaccard / containment similarity) into canonical
 *      latent structs (`Type_0`, `Type_1`, ...), tracking every unit and parameter that touches
 *      each struct.
 *   3. Supports monotonic naming (`nameType(typeId, {name, summary, confidence})`): once ANY unit
 *      or architect agent discovers the domain name of a struct (e.g. `DraftState` or `FieldState`),
 *      every function touching those fields immediately receives that named TypeScript interface!
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';

const traverse = traverseModule.default || traverseModule;

const IGNORE_PROPS = new Set([
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty',
  'call', 'apply', 'bind', 'then', 'catch', 'finally', 'push', 'pop', 'shift',
  'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'forEach', 'find',
  'some', 'every', 'includes', 'indexOf', 'join', 'split', 'trim', 'replace',
  'keys', 'values', 'entries', 'assign', 'create', 'defineProperty', 'isArray',
  'log', 'warn', 'error', 'default', '__esModule',
]);

function extractObjectKeys(node) {
  if (!node || node.type !== 'ObjectExpression') return [];
  const keys = [];
  for (const prop of node.properties || []) {
    if (prop.type === 'ObjectProperty' && !prop.computed) {
      const k = prop.key.type === 'Identifier' ? prop.key.name
        : prop.key.type === 'StringLiteral' ? prop.key.value : null;
      if (k && !IGNORE_PROPS.has(k)) keys.push(k);
    }
  }
  return keys;
}

function jaccard(setA, setB) {
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  const union = setA.size + setB.size - inter;
  return union ? inter / union : 0;
}

function containment(small, large) {
  if (!small.size) return 0;
  let inter = 0;
  for (const x of small) if (large.has(x)) inter++;
  return inter / small.size;
}

export class LatentTypeRegistry {
  constructor() {
    /** @type {Map<string, object>} typeId -> struct record */
    this.types = new Map();
    /** @type {Map<string, Set<string>>} unitId -> Set<typeId> */
    this.unitToTypes = new Map();
    /** @type {Map<string, Map<string, string>>} unitId -> bindingName -> typeId */
    this.bindingToType = new Map();
  }

  /**
   * Extract and cluster latent domain structs across all units in a `BundleContextEngine`.
   */
  extractFromEngine(engine, {minFields = 2, jaccardThreshold = 0.45, containmentThreshold = 0.75} = {}) {
    /** @type {Array<{unitId: string, unitName: string, binding: string, fields: Set<string>, kind: string}>} */
    const observations = [];

    for (const u of engine.units.values()) {
      let ast;
      try {
        ast = parse(`var __sm_t = (${u.code});`, {sourceType: 'script', allowReturnOutsideFunction: true, plugins: ['jsx', 'typescript']});
      } catch {
        try {
          ast = parse(u.code, {sourceType: 'script', allowReturnOutsideFunction: true, plugins: ['jsx', 'typescript']});
        } catch {
          continue;
        }
      }

      const bindingProps = new Map(); // bindingName -> Set<prop>
      const addProp = (b, prop) => {
        if (!b || !prop || IGNORE_PROPS.has(prop)) return;
        let s = bindingProps.get(b);
        if (!s) { s = new Set(); bindingProps.set(b, s); }
        s.add(prop);
      };

      traverse(ast, {
        MemberExpression(p) {
          if (p.node.computed || p.node.object.type !== 'Identifier' || p.node.property.type !== 'Identifier') return;
          addProp(p.node.object.name, p.node.property.name);
        },
        ObjectPattern(p) {
          const keys = [];
          for (const prop of p.node.properties || []) {
            if (prop.type === 'ObjectProperty' && !prop.computed && prop.key.type === 'Identifier' && !IGNORE_PROPS.has(prop.key.name)) {
              keys.push(prop.key.name);
            }
          }
          if (keys.length >= minFields) {
            observations.push({unitId: u.id, unitName: u.name, binding: '<destructured>', fields: new Set(keys), kind: 'pattern'});
          }
        },
        ObjectExpression(p) {
          const keys = extractObjectKeys(p.node);
          if (keys.length >= minFields) {
            observations.push({unitId: u.id, unitName: u.name, binding: '<literal>', fields: new Set(keys), kind: 'literal'});
          }
        },
      });

      for (const [b, fields] of bindingProps.entries()) {
        if (fields.size >= minFields) {
          observations.push({unitId: u.id, unitName: u.name, binding: b, fields, kind: 'access'});
        }
      }
    }

    // Greedy core-field clustering ordered by largest (most informative) field sets first!
    observations.sort((a, b) => b.fields.size - a.fields.size);
    const clusters = []; // {fields: Set<string>, fieldCounts: Map<string, number>, units: Set<string>, bindings: Array}

    const coreFieldsOf = (cl) => {
      // Prevent snowballing mega-clusters: match new observations against fields seen in >= 30% of cluster obs
      const minCount = Math.max(1, Math.ceil(cl.bindings.length * 0.3));
      const core = new Set();
      for (const [f, cnt] of cl.fieldCounts.entries()) {
        if (cnt >= minCount) core.add(f);
      }
      return core.size >= 2 ? core : cl.fields;
    };

    for (const obs of observations) {
      // Skip tiny all-single-char property accesses (e.g. minified `.a`, `.b`) unless >= 3 distinct fields
      const nonSingleChar = [...obs.fields].filter(f => f.length >= 2).length;
      if (nonSingleChar === 0 && obs.fields.size < 3) continue;

      let bestIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < clusters.length; i++) {
        const cl = clusters[i];
        const target = coreFieldsOf(cl);
        const j = jaccard(obs.fields, target);
        const c = obs.fields.size <= target.size ? containment(obs.fields, target) : containment(target, obs.fields);
        const effJaccard = nonSingleChar === 0 ? Math.max(jaccardThreshold, 0.55) : jaccardThreshold;
        const score = Math.max(j, c >= containmentThreshold && obs.fields.size >= 2 ? 0.5 * c + 0.5 * j : 0);
        if ((j >= effJaccard || (c >= containmentThreshold && obs.fields.size >= 2)) && score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        const cl = clusters[bestIdx];
        for (const f of obs.fields) {
          cl.fields.add(f);
          cl.fieldCounts.set(f, (cl.fieldCounts.get(f) || 0) + 1);
        }
        cl.units.add(obs.unitId);
        cl.bindings.push({unitId: obs.unitId, unitName: obs.unitName, binding: obs.binding});
      } else {
        const fc = new Map();
        for (const f of obs.fields) fc.set(f, 1);
        clusters.push({
          fields: new Set(obs.fields),
          fieldCounts: fc,
          units: new Set([obs.unitId]),
          bindings: [{unitId: obs.unitId, unitName: obs.unitName, binding: obs.binding}],
        });
      }
    }

    // Keep meaningful shared structs (touched by >= 2 observations or >= 3 distinct fields)
    this.types.clear();
    this.unitToTypes.clear();
    this.bindingToType.clear();

    let nextIdx = 0;
    for (const cl of clusters) {
      if (cl.units.size < 2 && cl.fields.size < 3) continue;
      const typeId = `LatentType_${nextIdx++}`;
      const sortedFields = [...cl.fieldCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([f]) => f)
        .slice(0, 24);
      const record = {
        id: typeId,
        name: null,
        summary: null,
        confidence: 0.0,
        fields: sortedFields,
        unitIds: [...cl.units],
        occurrences: cl.bindings.length,
        bindings: cl.bindings.slice(0, 40),
      };
      this.types.set(typeId, record);
      for (const uid of cl.units) {
        let s = this.unitToTypes.get(uid);
        if (!s) { s = new Set(); this.unitToTypes.set(uid, s); }
        s.add(typeId);
      }
      for (const {unitId, binding} of cl.bindings) {
        if (binding.startsWith('<')) continue;
        let m = this.bindingToType.get(unitId);
        if (!m) { m = new Map(); this.bindingToType.set(unitId, m); }
        if (!m.has(binding)) m.set(binding, typeId);
      }
    }
    return this;
  }

  /** Monotonically assign a semantic domain name (e.g. `DraftState`) to a latent struct. */
  nameType(typeId, {name, summary = null, confidence = 0.8} = {}) {
    const rec = this.types.get(typeId);
    if (!rec || !name) return false;
    if (rec.name && rec.confidence > confidence) return false;
    rec.name = String(name);
    if (summary) rec.summary = String(summary);
    rec.confidence = Math.max(0, Math.min(1, Number(confidence) || 0));
    return true;
  }

  /** Return all latent structs touched by `unitId`, formatted as compact prompt/TypeScript context. */
  typesForUnit(unitId) {
    const tids = this.unitToTypes.get(unitId);
    if (!tids) return [];
    const bindMap = this.bindingToType.get(unitId) || new Map();
    const out = [];
    for (const tid of tids) {
      const rec = this.types.get(tid);
      if (!rec) continue;
      const localBindings = [...bindMap.entries()].filter(([, v]) => v === tid).map(([k]) => k);
      const displayName = rec.name || rec.id;
      out.push({
        id: rec.id,
        name: rec.name,
        display_name: displayName,
        summary: rec.summary,
        confidence: rec.confidence,
        fields: rec.fields,
        shared_across_units: rec.unitIds.length,
        local_bindings: localBindings,
        ts_interface: `interface ${displayName} { ${rec.fields.slice(0, 10).map(f => `${f}: unknown`).join('; ')} }`,
      });
    }
    return out;
  }

  /** Return all sibling unitIds sharing at least one latent struct with `unitId` (lateral propagation edges!). */
  lateralNeighbors(unitId) {
    const tids = this.unitToTypes.get(unitId);
    if (!tids) return [];
    const out = new Set();
    for (const tid of tids) {
      const rec = this.types.get(tid);
      if (!rec) continue;
      for (const other of rec.unitIds) {
        if (other !== unitId) out.add(other);
      }
    }
    return [...out];
  }

  stats() {
    let named = 0, shared = 0;
    for (const rec of this.types.values()) {
      if (rec.name) named++;
      if (rec.unitIds.length >= 2) shared++;
    }
    return {
      total_types: this.types.size,
      shared_across_units: shared,
      named_types: named,
      units_covered: this.unitToTypes.size,
    };
  }

  toJSON() {
    return {types: Object.fromEntries(this.types.entries()), stats: this.stats()};
  }
}
