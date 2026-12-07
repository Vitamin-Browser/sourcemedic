#!/usr/bin/env node
// Build or extend a library index (JSONL, gzipped when the name ends in .gz) for `--library-index`.
//
//   node scripts/build_library_index.mjs -o libs.jsonl.gz --package node_modules/preact --package ./vendor/lib
//   node scripts/build_library_index.mjs -o libs.jsonl.gz --install react@18.3.1 --install lodash-es@4.17.21
//   node scripts/build_library_index.mjs -o libs.jsonl.gz --node-modules path/to/node_modules
//
// `--quick` builds 4 variants per entry point instead of 18.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildIndex, installPackages, DEFAULT_VARIANTS } from '../src/library_index.mjs';

const { values } = parseArgs({
  options: {
    out: { type: 'string', short: 'o' },
    package: { type: 'string', multiple: true, default: [] },
    install: { type: 'string', multiple: true, default: [] },
    'node-modules': { type: 'string', multiple: true, default: [] },
    quick: { type: 'boolean', default: false },
    fresh: { type: 'boolean', default: false },
  },
});
if (!values.out) { console.error('usage: build_library_index.mjs -o <index.jsonl[.gz]> [--package dir]... [--install name@ver]... [--node-modules dir]...'); process.exit(64); }
const dirs = values.package.map((p) => path.resolve(p));
for (const nm of values['node-modules']) {
  for (const name of fs.readdirSync(nm)) {
    if (name.startsWith('.')) continue;
    const full = path.join(nm, name);
    if (name.startsWith('@')) for (const sub of fs.readdirSync(full)) dirs.push(path.join(full, sub));
    else dirs.push(full);
  }
}
if (values.install.length) dirs.push(...installPackages(values.install));
const variants = values.quick ? DEFAULT_VARIANTS.filter((v) => v.target !== 'es2020' && v.format !== 'cjs') : DEFAULT_VARIANTS;
const res = await buildIndex(dirs.filter((d) => fs.existsSync(path.join(d, 'package.json'))), values.out, {
  variants, append: !values.fresh,
  onPackage: (s) => console.error(`${s.package}@${s.version ?? '?'}: ${s.added} new entries from ${s.builds ?? 0} builds${s.error ? ` (${s.error})` : ''}`),
});
console.log(JSON.stringify({ index: values.out, entries: res.entries, packages: res.packages.length }));
