#!/usr/bin/env node
/**
 * Selective Per-Binding Gold Merge for Solver-Feedback Fixup SFT Targets.
 *
 * Given `(orig_code, cand_code, gold_code)` for a failed Pass-1 unit:
 *   1. Indexes every Babel binding (local + program-level) on `orig_code` so shadowed / duplicate
 *      minified names in separate nested scopes remain distinct.
 *   2. Token-aligns `orig_code` <-> `cand_code` and `orig_code` <-> `gold_code` (using the exact
 *      same `lexJs` + `alignTokens` from `service/src/source_map_tools.mjs`).
 *   3. For each binding `b`:
 *        - KEEPS the model's Pass-1 name when it is valid, scope-safe, non-placeholder, and not rejected.
 *        - SELECTIVELY PULLS the gold name ONLY when the model's name is rejected (shadows global,
 *          name in use, captured by inner binding, ambiguous, unusable), unrenamed (`=== orig`),
 *          or a weak placeholder / 1-2 char stub when gold has a real domain name.
 *   4. Applies the merged renames safely onto `orig_code`'s AST and verifies `proven` equivalence
 *      via production `assessUnit()`.
 *
 * CLI / NDJSON bridge: reads one JSON request per stdin line (`{orig_code, cand_code, gold_code, unit_id}`)
 * and writes one JSON response per stdout line.
 */
import { createRequire } from 'node:module';
import readline from 'node:readline';
import { lexJs, alignTokens } from '../../service/src/source_map_tools.mjs';
import { assessUnit, isUsableName, looksMangledProp } from '../../service/src/structural_rename.mjs';

const require = createRequire(new URL('../../service/package.json', import.meta.url));
const { parse: babelParse } = require('@babel/parser');
const traverseModule = require('@babel/traverse');
const generateModule = require('@babel/generator');
const traverse = traverseModule.default || traverseModule;
const generate = generateModule.default || generateModule;

const PARSE_OPTIONS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'typescript', 'classProperties', 'classPrivateProperties',
    'classPrivateMethods', 'topLevelAwait', 'decorators-legacy',
  ],
};

const PLACEHOLDER_NAMES = new Set([
  'fn', 'func', 'helper', 'handler', 'process', 'dowork', 'run', 'exec', 'util', 'utils',
  'temp', 'tmp', 'val', 'value', 'data', 'item', 'obj', 'arg', 'res', 'result', 'foo', 'bar',
]);

// Short idiomatic names that are fine to keep even if gold has a longer synonym
const ALLOWED_SHORT_IDIOMS = new Set(['i', 'j', 'k', 'n', 'id', 'el', 'db', 'ui', 'ok', 'rx', 're', 'dx', 'dy', 'x', 'y']);

function parseAst(code) {
  try { return babelParse(code, PARSE_OPTIONS); } catch { return null; }
}

function printAst(ast) {
  return generate(ast, { retainLines: false, compact: false, jsescOption: { minimal: true } }).code;
}

function indexBindings(origAst, origCode) {
  const bindings = new Map(); // Babel Binding -> { id, binding, name, kind, start }
  const atOffset = new Map(); // token start -> info
  const freeGlobals = new Set();
  let nextId = 0;

  traverse(origAst, {
    'Identifier|JSXIdentifier'(path) {
      if (!(path.isReferencedIdentifier() || path.isBindingIdentifier())) return;
      if (path.isJSXIdentifier() && !/^[A-Z]/.test(path.node.name)) return;
      const binding = path.scope.getBinding(path.node.name);
      if (!binding) {
        if (path.isReferencedIdentifier()) freeGlobals.add(path.node.name);
        return;
      }
      if (!bindings.has(binding)) {
        const kind = binding.scope.path.isProgram() ? 'program' : 'local';
        bindings.set(binding, {
          id: `b${nextId++}`,
          binding,
          name: path.node.name,
          kind,
          start: path.node.start ?? -1,
        });
      }
      atOffset.set(path.node.start, bindings.get(binding));
    },
  });

  return { bindings: [...bindings.values()], atOffset, freeGlobals };
}

function fallbackLexJs(code) {
  const tokens = [];
  const re = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+(?:\.[0-9]+)?|===|!==|<=|>=|=>|\?\?|\?\.|&&|\|\||[{}()[\];.,:=<>!+\-*/&|?]/g;
  const KW = new Set(['break','case','catch','class','const','continue','debugger','default','delete','do','else','export','extends','false','finally','for','function','if','import','in','instanceof','let','new','null','return','super','switch','this','throw','true','try','typeof','var','void','while','with','yield','async','await','of']);
  let m;
  while ((m = re.exec(code)) !== null) {
    const v = m[0];
    if (v.startsWith('//') || v.startsWith('/*')) continue;
    let kind = 'punct';
    if (/^[A-Za-z_$]/.test(v)) kind = KW.has(v) ? 'kw' : 'id';
    else if (/^[0-9]/.test(v)) kind = 'num';
    else if (/^['"`]/.test(v)) kind = 'str';
    tokens.push({ kind, value: v, start: m.index, end: m.index + v.length });
  }
  return tokens;
}

function voteNames(origTokens, otherCode, atOffset) {
  const otherTokens = lexJs(otherCode) || fallbackLexJs(otherCode);
  if (!origTokens || !otherTokens || !otherTokens.length) return new Map();
  const votes = new Map(); // info.id -> { counts: Map, total }
  for (const [oi2, oi1] of alignTokens(otherTokens, origTokens)) {
    const o = origTokens[oi1];
    const c = otherTokens[oi2];
    if (o.kind !== 'id' || c.kind !== 'id') continue;
    const info = atOffset.get(o.start);
    if (!info) continue;
    if (!votes.has(info.id)) votes.set(info.id, { counts: new Map(), total: 0 });
    const v = votes.get(info.id);
    v.counts.set(c.value, (v.counts.get(c.value) || 0) + 1);
    v.total++;
  }
  const resolved = new Map();
  for (const [bid, { counts, total }] of votes) {
    const [best, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
    resolved.set(bid, {
      name: best,
      confidence: n / Math.max(1, total),
      support: n,
      total,
      ambiguous: n / Math.max(1, total) < 0.6,
    });
  }
  return resolved;
}

function isBadCandidateName(origName, candVote, goldVote, isRejectedByVerifier) {
  if (isRejectedByVerifier) return 'rejected_by_verifier';
  if (!candVote || candVote.ambiguous) return 'missing_or_ambiguous';
  const cname = candVote.name;
  const gname = goldVote?.name || '';
  if (!isUsableName(cname)) return 'unusable';
  if (cname === origName && gname && gname !== origName) return 'unrenamed';
  if (PLACEHOLDER_NAMES.has(cname.toLowerCase()) && gname && !PLACEHOLDER_NAMES.has(gname.toLowerCase())) {
    return 'placeholder';
  }
  if (cname.length <= 2 && !ALLOWED_SHORT_IDIOMS.has(cname.toLowerCase()) && gname.length >= 4) {
    return 'short_stub';
  }
  // Single-letter non-index param like `a`/`e`/`t`/`r` when gold has a real semantic name
  if (cname.length === 1 && !['i', 'j', 'k', 'n', 'x', 'y'].includes(cname) && gname.length >= 4) {
    return 'single_char_stub';
  }
  return null;
}

function canSafelyRename(binding, toName, freeGlobals) {
  if (!isUsableName(toName)) return false;
  if (freeGlobals.has(toName)) return false;
  if (binding.scope.hasBinding(toName)) return false;
  const refs = [...binding.referencePaths, ...binding.constantViolations];
  if (refs.some((ref) => ref.scope.hasBinding(toName))) return false;
  return true;
}

function applyUnitPropertyRenames(ast, propMap) {
  if (!propMap || !Object.keys(propMap).length) return 0;
  let changed = 0;
  traverse(ast, {
    'MemberExpression|OptionalMemberExpression'(path) {
      const n = path.node;
      if (!n.computed && n.property.type === 'Identifier' && Object.prototype.hasOwnProperty.call(propMap, n.property.name)) {
        n.property.name = propMap[n.property.name];
        changed++;
      } else if (n.computed && n.property.type === 'StringLiteral' && Object.prototype.hasOwnProperty.call(propMap, n.property.value)) {
        n.property.value = propMap[n.property.value];
        changed++;
      }
    },
    'ObjectProperty|ObjectMethod|ClassMethod|ClassProperty'(path) {
      const n = path.node;
      if (n.computed) {
        if (n.key.type === 'StringLiteral' && Object.prototype.hasOwnProperty.call(propMap, n.key.value)) {
          n.key.value = propMap[n.key.value];
          changed++;
        }
        return;
      }
      if (n.key.type === 'Identifier' && Object.prototype.hasOwnProperty.call(propMap, n.key.name)) {
        if (n.shorthand) n.shorthand = false;
        n.key.name = propMap[n.key.name];
        changed++;
      } else if (n.key.type === 'StringLiteral' && Object.prototype.hasOwnProperty.call(propMap, n.key.value)) {
        n.key.value = propMap[n.key.value];
        changed++;
      }
    },
  });
  return changed;
}

/**
 * Selectively merge model Pass-1 names + gold fixes on bad bindings (and mangled property keys)
 * onto `orig_code` -> `proven` JS.
 */
export function selectiveFixupMerge({ orig_code, cand_code, gold_code, unit_id = 'unit', renamable_keys = null }) {
  const origCode = String(orig_code || '');
  const candCode = String(cand_code || '');
  const goldCode = String(gold_code || '');

  const origAst = parseAst(origCode);
  const origTokens = lexJs(origCode);
  if (!origAst || !origTokens) {
    return { ok: false, reason: 'orig_unparseable' };
  }

  const candAssess = assessUnit(origCode, candCode, { allowTested: false });
  const goldAssess = goldCode ? assessUnit(origCode, goldCode, { allowTested: false }) : { prop_proposals: {} };
  const rejectedOrigNames = new Set(Object.keys(candAssess.rejected_names || {}).filter((k) => k !== '*'));

  const { bindings, atOffset, freeGlobals } = indexBindings(origAst, origCode);
  const candVotes = voteNames(origTokens, candCode, atOffset);
  const goldVotes = voteNames(origTokens, goldCode, atOffset);

  const keptFromModel = {};
  const fixedFromGold = {};
  const keptPropsFromModel = {};
  const fixedPropsFromGold = {};
  const skipped = {};

  // Pass 1: plan choices per binding; apply kept good model names FIRST so gold upgrades never collide with them.
  const keepPlan = [];
  const goldPlan = [];

  for (const info of bindings) {
    const cv = candVotes.get(info.id) || null;
    const gv = goldVotes.get(info.id) || null;
    const isRej = rejectedOrigNames.has(info.name) || (cv && !canSafelyRename(info.binding, cv.name, freeGlobals) && cv.name !== info.name);
    const badReason = isBadCandidateName(info.name, cv, gv, isRej);

    if (!badReason && cv && cv.name !== info.name) {
      keepPlan.push({ info, target: cv.name, support: cv.support });
    } else if (badReason && gv && !gv.ambiguous && gv.name !== info.name && isUsableName(gv.name)) {
      goldPlan.push({ info, target: gv.name, reason: badReason, replaced: cv?.name || info.name, support: gv.support });
    } else if (badReason) {
      skipped[info.name] = { reason: badReason, cand: cv?.name || null, gold: gv?.name || null };
    }
  }

  let restoredProgramName = null;

  const recordKey = (map, info) => (Object.prototype.hasOwnProperty.call(map, info.name) ? `${info.name}@${info.start}` : info.name);

  for (const item of keepPlan.sort((a, b) => b.support - a.support)) {
    const { info, target } = item;
    if (canSafelyRename(info.binding, target, freeGlobals)) {
      info.binding.scope.rename(info.name, target);
      keptFromModel[recordKey(keptFromModel, info)] = target;
      if (info.kind === 'program' && !restoredProgramName) restoredProgramName = target;
    } else {
      // Model's name collided with another binding; see if gold has a safe alternative
      const gv = goldVotes.get(info.id);
      if (gv && !gv.ambiguous && gv.name !== info.name && canSafelyRename(info.binding, gv.name, freeGlobals)) {
        info.binding.scope.rename(info.name, gv.name);
        fixedFromGold[recordKey(fixedFromGold, info)] = { from: target, to: gv.name, reason: 'collision_fallback' };
        if (info.kind === 'program' && !restoredProgramName) restoredProgramName = gv.name;
      } else {
        skipped[recordKey(skipped, info)] = { reason: 'rename_unsafe', proposed: target };
      }
    }
  }

  for (const item of goldPlan.sort((a, b) => b.support - a.support)) {
    const { info, target, reason, replaced } = item;
    if (canSafelyRename(info.binding, target, freeGlobals)) {
      info.binding.scope.rename(info.name, target);
      fixedFromGold[recordKey(fixedFromGold, info)] = { from: replaced, to: target, reason };
      if (info.kind === 'program' && !restoredProgramName) restoredProgramName = target;
    } else {
      skipped[recordKey(skipped, info)] = { reason: 'gold_rename_unsafe', proposed: target, bad_reason: reason };
    }
  }

  // Selectively merge mangled property-key renames (`prop_proposals`): keep good model names,
  // pull gold property names only where the model missed or emitted a placeholder/short stub.
  const candProps = candAssess.prop_proposals || {};
  const goldProps = goldAssess.prop_proposals || {};
  const allowedPropSet = Array.isArray(renamable_keys) ? new Set(renamable_keys) : null;
  const mergedProps = {};
  const usedPropTargets = new Set();
  const candidateKeys = new Set([...Object.keys(goldProps), ...Object.keys(candProps)]);
  for (const origKey of candidateKeys) {
    if (!looksMangledProp(origKey)) continue;
    const gProp = goldProps[origKey];
    const cProp = candProps[origKey];
    // Never invent property renames for keys not in gold AND not explicitly listed as renamable.
    if (!gProp && (!allowedPropSet || !allowedPropSet.has(origKey))) continue;
    const cGood = Boolean(
      cProp
      && cProp !== origKey
      && isUsableName(cProp)
      && !PLACEHOLDER_NAMES.has(cProp.toLowerCase())
      && !(cProp.length <= 2 && gProp && gProp.length >= 4)
      && !usedPropTargets.has(cProp)
    );
    if (cGood) {
      mergedProps[origKey] = cProp;
      keptPropsFromModel[origKey] = cProp;
      usedPropTargets.add(cProp);
    } else if (gProp && gProp !== origKey && isUsableName(gProp) && !usedPropTargets.has(gProp)) {
      mergedProps[origKey] = gProp;
      fixedPropsFromGold[origKey] = { from: cProp || origKey, to: gProp, reason: cProp ? 'weak_prop_name' : 'missed_prop' };
      usedPropTargets.add(gProp);
    }
  }
  if (Object.keys(mergedProps).length) {
    applyUnitPropertyRenames(origAst, mergedProps);
  }

  const mergedCode = printAst(origAst);
  const verified = assessUnit(origCode, mergedCode, { allowTested: false });
  const effTier = verified.tier === 'proven' && verified.proof === 'partial' ? 'partial' : verified.tier;
  const totalApplied = Object.keys(keptFromModel).length + Object.keys(fixedFromGold).length
    + Object.keys(keptPropsFromModel).length + Object.keys(fixedPropsFromGold).length;

  return {
    ok: effTier === 'proven' && totalApplied > 0,
    tier: effTier,
    proof: verified.proof || null,
    code: mergedCode,
    restored_name: restoredProgramName,
    kept_from_model: keptFromModel,
    fixed_from_gold: fixedFromGold,
    kept_props_from_model: keptPropsFromModel,
    fixed_props_from_gold: fixedPropsFromGold,
    skipped,
    stats: {
      unit_id,
      kept_count: Object.keys(keptFromModel).length,
      gold_fixed_count: Object.keys(fixedFromGold).length,
      kept_prop_count: Object.keys(keptPropsFromModel).length,
      gold_fixed_prop_count: Object.keys(fixedPropsFromGold).length,
      skipped_count: Object.keys(skipped).length,
    },
  };
}

// NDJSON stdin/stdout runner when invoked directly
const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('selective_fixup_merge.mjs');
if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed);
      const res = selectiveFixupMerge(req);
      process.stdout.write(JSON.stringify(res) + '\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({ ok: false, reason: String(err?.message || err) }) + '\n');
    }
  });
}
