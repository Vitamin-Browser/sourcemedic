#!/usr/bin/env node
/**
 * Persistent line-delimited JSON-RPC helper for building Athelas v2.3 dual-mode
 * (`rewrite` + `rename_manifest`) training & eval datasets directly against live
 * `service/src/structural_rename.mjs`.
 */
import readline from 'node:readline';
import {
  assessUnit,
  extractUnitIdentifiers,
  applyUnitRenameManifest,
  elideLongLiterals,
} from '../../service/src/structural_rename.mjs';
import { lexJs } from '../../service/src/source_map_tools.mjs';

function elideGoldUsingOrigMap(goldCode, elideMap) {
  if (!goldCode || !elideMap || !Object.keys(elideMap).length) return { code: goldCode, ok: true };
  let out = String(goldCode);
  let allMatched = true;
  for (const [token, entry] of Object.entries(elideMap)) {
    if (!entry || typeof entry.raw !== 'string') continue;
    const raw = entry.raw;
    const replacement = entry.kind === 'string' ? JSON.stringify(token) : token;
    if (out.includes(raw)) {
      out = out.split(raw).join(replacement);
    } else {
      allMatched = false;
    }
  }
  return { code: out, ok: allMatched };
}

/**
 * Extract the exact `{ origBinding: goldBinding }` local/param/top-binding rename map
 * between an alpha-equivalent (or canonical-proven) `origCode` and `goldCode`.
 */
function extractBindingBijection(origCode, goldCode, origIds, assess) {
  const renames = {};
  const origBindings = (origIds?.ordered_bindings || []).map((b) => b.id);
  if (!origBindings.length || !goldCode) return renames;

  // 1) Primary: exact AST declaration-order bijection on `assess.code` (rebound gold) or `goldCode`
  const candIds = extractUnitIdentifiers(assess?.code || goldCode);
  const candBindings = (candIds?.ordered_bindings || []).map((b) => b.id);
  if (origBindings.length === candBindings.length) {
    for (let i = 0; i < origBindings.length; i++) {
      const o = origBindings[i];
      const c = candBindings[i];
      if (o && c && o !== c) renames[o] = c;
    }
    if (Object.keys(renames).length) return renames;
  }

  // 2) Fallback: token-aligned identifier correspondence when canonical rewrites shifted bindings
  try {
    const oToks = lexJs(origCode);
    const cToks = lexJs(assess?.code || goldCode);
    const origSet = new Set(origBindings);
    const votes = new Map();
    if (oToks.length === cToks.length) {
      for (let i = 0; i < oToks.length; i++) {
        const ot = oToks[i];
        const ct = cToks[i];
        if (ot.type === 'ident' && ct.type === 'ident' && origSet.has(ot.text) && ot.text !== ct.text) {
          let m = votes.get(ot.text);
          if (!m) { m = new Map(); votes.set(ot.text, m); }
          m.set(ct.text, (m.get(ct.text) || 0) + 1);
        }
      }
      for (const [o, m] of votes.entries()) {
        const best = [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        if (best) renames[o] = best;
      }
    }
  } catch { /* ignore */ }

  // Merge any local_renames directly reported by assessUnit
  for (const [k, v] of Object.entries(assess?.local_renames || {})) {
    if (k && v && k !== v && !renames[k]) renames[k] = v;
  }
  return renames;
}

function handle(req) {
  const { method, params = {} } = req || {};
  if (method === 'ping') return { ok: true };
  if (method === 'inspect-unit') {
    const origCode = String(params.orig_code || '');
    const goldCode = String(params.gold_code || '');
    const identifiers = extractUnitIdentifiers(origCode);
    const elided = elideLongLiterals(origCode);
    const goldElided = goldCode ? elideGoldUsingOrigMap(goldCode, elided.map) : { code: '', ok: true };
    const assess = goldCode
      ? assessUnit(origCode, goldCode, { allowTested: false })
      : null;
    const extracted_local_renames = (goldCode && assess)
      ? extractBindingBijection(origCode, goldCode, identifiers, assess)
      : {};
    return {
      ok: true,
      identifiers,
      elided_code: Object.keys(elided.map).length ? elided.code : null,
      elide_map: elided.map,
      literal_previews: elided.previews,
      gold_elided_code: goldElided.ok && Object.keys(elided.map).length ? goldElided.code : null,
      assess,
      extracted_local_renames,
    };
  }
  if (method === 'verify-manifest') {
    const origCode = String(params.orig_code || '');
    const manifest = params.manifest || {};
    const applied = applyUnitRenameManifest(origCode, manifest);
    return { ok: true, ...applied };
  }
  return { ok: false, error: `unknown method: ${method}` };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let id = null;
  try {
    const req = JSON.parse(line);
    id = req.id ?? null;
    const res = handle(req);
    process.stdout.write(JSON.stringify({ id, ...res }) + '\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ id, ok: false, error: String(err?.message || err) }) + '\n');
  }
});
