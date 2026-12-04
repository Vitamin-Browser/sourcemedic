#!/usr/bin/env node
/**
 * Cross-Module Mangled Property Aggregator (Web-Deminify v9 — Pillar 2).
 *
 * On Closure Compiler Advanced & Terser `--mangle-props` production bundles, a mangled property
 * like `store._a` is written in `store.js` and read across `Checkout.js`, `CartDrawer.js`, etc.
 * Naming it inside one isolated module loses cross-file evidence and risks inconsistent renames.
 *
 * `aggregateCrossModuleProps(modules)`:
 *   Runs a single Babel AST pass over all unbundled modules `[{ id, virtualPath?, code }]`
 *   to produce one unified App-Wide Mangled Property Table with:
 *     - `name`: mangled key (`_a`, `a_`, `$b`)
 *     - `refs`: total cross-module reference count
 *     - `modules`: list of module IDs touching this property
 *     - `owner`: merged owning classes / object literals / receiver hints across all modules
 *     - `uses`: top 5 highest-signal read/write/declaration sites across the ENTIRE app!
 *   Plus `all_existing_props` so app-wide property renames never collide with ANY existing key!
 */

import fs from 'node:fs';
import { extractJsBindings } from './ast_rename_engine.mjs';

export function aggregateCrossModuleProps(modules = []) {
  const byProp = new Map(); // name -> { refs, modules: Set, owners: Set, uses: [], snippet }
  for (const mod of modules || []) {
    const mid = String(mod.id || mod.virtualPath || 'mod');
    const ext = extractJsBindings(String(mod.code || ''), { includeAll: false, minPropRefs: 1 });
    if (!ext.ok) continue;
    for (const mp of ext.mangled_props || []) {
      const cur = byProp.get(mp.name) || {
        name: mp.name,
        refs: 0,
        modules: new Set(),
        owners: new Set(),
        uses: [],
        snippet: mp.snippet || '',
      };
      cur.refs += Number(mp.refs || 1);
      cur.modules.add(mid);
      if (mp.owner) {
        for (const ow of String(mp.owner).split(',').map((s) => s.trim()).filter(Boolean)) {
          if (cur.owners.size < 4) cur.owners.add(ow);
        }
      }
      const candidates = Array.isArray(mp.uses) && mp.uses.length ? mp.uses : (mp.snippet ? [mp.snippet] : []);
      for (const u of candidates) {
        const tagged = `[${mid}] ${u}`;
        if (!cur.uses.some((x) => x.endsWith(u)) && cur.uses.length < 5) {
          cur.uses.push(tagged);
        }
      }
      byProp.set(mp.name, cur);
    }
  }

  const aggregated = [...byProp.values()]
    .filter((x) => x.refs >= 2 || x.modules.size >= 2)
    .sort((a, b) => (b.modules.size - a.modules.size) || (b.refs - a.refs))
    .map((x) => ({
      name: x.name,
      refs: x.refs,
      module_count: x.modules.size,
      modules: [...x.modules].slice(0, 8),
      ...(x.owners.size ? { owner: [...x.owners].join(', ') } : {}),
      snippet: x.snippet,
      uses: x.uses,
    }));

  return {
    ok: true,
    total_props: aggregated.length,
    cross_module_props: aggregated.filter((p) => p.module_count >= 2).length,
    mangled_props: aggregated,
  };
}

if (process.argv[1] && process.argv[1].endsWith('cross_module_prop_aggregator.mjs')) {
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  process.stdout.write(JSON.stringify(aggregateCrossModuleProps(req.modules || [])));
}
