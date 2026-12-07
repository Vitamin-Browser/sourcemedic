// Structural fingerprints, the pluggable index of known units, bottom-up matching, name transfer,
// library indexes and module cutting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transformSync } from 'esbuild';
import {
  fingerprint, similarity, embeddingSimilarity, FingerprintIndex, makeEntry, matchUnits, transferBindingNames, cutUnits, priorResolver,
  fileResolver, serveLookup, serveFiles, remoteResolver, wireCandidates, nestedFunctions, adoptNames, fileKey,
} from '../src/unit_fingerprint.mjs';
import { libraryModuleMap, lexJs, alignTokens, packPos, unpackPos } from '../src/source_map_tools.mjs';
import { indexPackage, liftForUnits, entryPoints, buildIndex } from '../src/library_index.mjs';
import { assessUnit } from '../src/structural_rename.mjs';
import { BundleContextEngine, discoverUnits } from '../src/bundle_explorer.mjs';
import { partitionBundle, moduleWrappers, segmentRun, evaluatePartitionMetrics, exportMaps } from '../src/bundle_partitioner.mjs';
import { parse } from '@babel/parser';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-fp-'));

// Levels of invariance.
{
  const readable = 'function debounce(fn, wait){let timer=null;return function(...args){if(timer)clearTimeout(timer);timer=setTimeout(()=>{timer=null;fn.apply(this,args)},wait)}}';
  const renamed = 'function d(e,t){let n=null;return function(...r){if(n)clearTimeout(n);n=setTimeout(()=>{n=null;e.apply(this,r)},t)}}';
  const minified = 'function d(e,t){let n=null;return function(...r){n&&clearTimeout(n),n=setTimeout(()=>{n=null,e.apply(this,r)},t)}}';
  const other = 'function d(e,t){let n=null;return function(...r){n&&clearInterval(n),n=setInterval(()=>{n=null,e.call(this,r)},t)}}';
  const [a, b, c, o] = [readable, renamed, minified, other].map(fingerprint);
  assert.equal(a.exact, b.exact);
  assert.equal(a.alpha, b.alpha);
  assert.notEqual(a.alpha, c.alpha);
  assert.equal(a.canon, c.canon, 'a minifier rewrite is the same canonical form');
  assert.ok(similarity(a, o) >= 0.3 && similarity(a, o) < 1);
  // Free names other than built-ins are numbered, built-ins and property keys kept.
  assert.equal(fingerprint('function f(a){return g(a).x}').alpha, fingerprint('function q(z){return h(z).x}').alpha);
  assert.notEqual(fingerprint('function f(a){return g(a).x}').alpha, fingerprint('function f(a){return g(a).y}').alpha);
  assert.notEqual(fingerprint('function f(a){return document.title}').alpha, fingerprint('function f(a){return window.title}').alpha);
  // A unit cut from a `var` declaration parses.
  assert.ok(fingerprint('a = function (x) { return x + 1 }'));
  console.log('PASS fingerprints survive renaming, formatting and minifier rewrites, and keep what code means');
}

// The index: hash levels, similarity, persistence, dedup of identical code.
{
  const idx = new FingerprintIndex();
  const libFn = 'function clamp(value, min, max){if(value<min)return min;if(value>max)return max;return value}';
  idx.add(makeEntry(libFn, libFn, { ref: { package: 'clampy', version: '1.0.0', file: 'index.js', line: 1 } }));
  const big = 'function parseQuery(search){const out={};for(const part of search.replace(/^\\?/,"").split("&")){if(!part)continue;const [k,v]=part.split("=");out[decodeURIComponent(k)]=decodeURIComponent(v||"")}return out}';
  idx.add(makeEntry(big, big, { ref: { package: 'qs-lite', version: '2.0.0', file: 'parse.js', line: 3 } }));
  const hit = idx.lookup(fingerprint('function c(e,t,n){return e<t?t:e>n?n:e}'));
  assert.equal(hit[0]?.level, 'canon');
  assert.equal(hit[0].entry.ref.package, 'clampy');
  const near = idx.lookup(fingerprint('function p(e){const t={};for(const n of e.replace(/^\\?/,"").split("&")){if(!n)continue;const[r,o]=n.split("=");t[decodeURIComponent(r)]=decodeURIComponent(o||"")}return t.extra=1,t}'));
  assert.ok(['fuzzy', 'embed'].includes(near[0]?.level), near[0]?.level);
  assert.equal(near[0].entry.ref.file, 'parse.js');
  for (const name of ['i.jsonl', 'i.jsonl.gz']) {
    idx.save(path.join(tmp, name));
    assert.equal(FingerprintIndex.load(path.join(tmp, name)).size, 2);
  }
  assert.equal(wireCandidates(hit)[0].origin, 'library');
  console.log('PASS the index finds units by hash and by similarity, and persists as JSONL');
}

// Matching settles ambiguous small units by their neighbourhood.
{
  const idx = new FingerprintIndex();
  // The same tiny helper in two packages; its neighbours only in one.
  const helper = 'function isObj(x){return x!==null&&typeof x==="object"}';
  idx.add(makeEntry(helper, helper, { ref: { package: 'alpha', version: '1', file: 'util.js' } }));
  idx.add(makeEntry(helper, helper.replace('isObj', 'isObject'), { ref: { package: 'beta', version: '1', file: 'is.js' } }));
  const n1 = 'function mergeDeep(target,source){for(const key of Object.keys(source)){const v=source[key];if(isObj(v)){target[key]=mergeDeep(target[key]||{},v)}else target[key]=v}return target}';
  const n2 = 'function cloneDeep(value){if(!isObj(value))return value;const out=Array.isArray(value)?[]:{};for(const key of Object.keys(value))out[key]=cloneDeep(value[key]);return out}';
  idx.add(makeEntry(n1, n1, { ref: { package: 'beta', version: '1', file: 'is.js' } }));
  idx.add(makeEntry(n2, n2, { ref: { package: 'beta', version: '1', file: 'is.js' } }));
  const shipped = 'function a(e){return e!==null&&typeof e==="object"}function b(e,t){for(const n of Object.keys(t)){const r=t[n];if(a(r)){e[n]=b(e[n]||{},r)}else e[n]=r}return e}function c(e){if(!a(e))return e;const t=Array.isArray(e)?[]:{};for(const n of Object.keys(e))t[n]=c(e[n]);return t}';
  const units = cutUnits(shipped);
  const res = await matchUnits(units, [idx]);
  assert.equal(res.stats.matched, 3);
  assert.equal(res.matches[units[0].id][0].ref.package, 'beta', 'the neighbours decide between identical helpers');
  assert.equal(Object.keys(res.anchors).length, 3);
  // A candidate is a proposal: the assessor proves it.
  const a = assessUnit(units[1].code, res.matches[units[1].id][0].code, { allowTested: false });
  assert.equal(a.tier, 'proven');
  console.log('PASS matching settles ambiguous helpers by their neighbourhood, and candidates are proven');
}

// Resolvers: files that publish, a hosted index, a previous build.
{
  const file = path.join(tmp, 'cache.jsonl');
  const r = fileResolver(file, { publish: true, origin: 'cache' });
  const code = 'function z(e){return e.map(t=>t*2).filter(Boolean)}';
  assert.equal(await r.publish([makeEntry(code, 'function doubled(list){return list.map(x=>x*2).filter(Boolean)}')]), 1);
  assert.equal((await r.lookup([fingerprint(code)]))[0][0].entry.origin, 'cache');
  const served = await serveLookup([file], [fingerprint(code), null, { v: 0 }]);
  assert.equal(served[0][0].level, 'exact');
  assert.deepEqual(served.slice(1), [[], []]);
  let sent = null;
  const remote = remoteResolver('https://index.example', { apiKey: 'k', namespaces: ['public', 't1'],
    fetch: async (url, init) => { sent = { url, init }; return Response.json({ results: served }); } });
  const got = await remote.lookup([fingerprint(code)]);
  assert.equal(sent.url, 'https://index.example/v1/index/lookup');
  assert.equal(sent.init.headers.Authorization, 'Bearer k');
  assert.ok(!JSON.parse(sent.init.body).fingerprints[0].code, 'only fingerprints leave for a lookup');
  assert.equal(got[0][0].entry.code.includes('doubled'), true);
  // A previous build: its units paired with what its map points at.
  const authored = 'export function totalPrice(items){return items.reduce((sum,item)=>sum+item.price*item.qty,0)}\nexport function label(n){return "Total: "+n}\n';
  const built = transformSync(authored, { minify: true, sourcemap: 'external', sourcefile: 'cart.js', format: 'esm' });
  const prior = priorResolver({ code: built.code, source_map: built.map }, { transform: liftForUnits });
  assert.equal(prior.units, 2);
  const next = cutUnits(liftForUnits(built.code));
  const pm = await matchUnits(next, [prior]);
  assert.match(pm.matches[next[0].id][0].code, /totalPrice\(items\)/);
  assert.equal(pm.matches[next[0].id][0].origin, 'prior');
  console.log('PASS resolvers: published caches, hosted lookups (fingerprints only), previous builds');
}

// Names carried between two versions of a program without a map.
{
  const v1 = 'function a(b){var c=b+1;return c*2}function d(e){return a(e)}';
  const v2 = 'function q(z){return x(z)}function x(y){var w=y+1;return w*2}var extra=1;';
  const res = transferBindingNames(v1, { 's0:a': 'double', 's0:d': 'run', 's1:b': 'amount', 's1:c': 'next', 's2:e': 'value' }, v2);
  assert.deepEqual(res.pinned_bindings, { 's0:q': 'run', 's0:x': 'double', 's1:z': 'value', 's2:y': 'amount', 's2:w': 'next' });
  // A parameter spelled like a property elsewhere still pairs with its renamed counterpart.
  const c1 = 'class Cart {\n  constructor(owner) {\n    this.owner = owner;\n  }\n}';
  const c2 = 'class Cart {\n  constructor(t) {\n    this.owner = t;\n  }\n}';
  assert.deepEqual(transferBindingNames(c1, { 's2:owner': 'owner' }, c2).pinned_bindings, { 's2:t': 'owner' });
  console.log('PASS binding names follow functions across reordering and edits');
}

// A library index from a package: units with the package's names and where they come from.
{
  const pkg = path.join(tmp, 'node_modules', 'tiny-fmt');
  fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'tiny-fmt', version: '1.2.3', module: 'src/index.js' }));
  fs.writeFileSync(path.join(pkg, 'src/index.js'), "export { formatBytes } from './bytes.js';\nexport function padLeft(text, width, fill = ' ') { let out = String(text); while (out.length < width) out = fill + out; return out; }\n");
  fs.writeFileSync(path.join(pkg, 'src/bytes.js'), "const UNITS = ['B', 'KB', 'MB', 'GB'];\nexport function formatBytes(bytes, digits = 1) { let size = bytes; let unit = 0; while (size >= 1024 && unit < UNITS.length - 1) { size /= 1024; unit++; } return size.toFixed(unit ? digits : 0) + ' ' + UNITS[unit]; }\n");
  assert.deepEqual(entryPoints(pkg).map((f) => path.basename(f)), ['index.js']);
  const { entries, stats } = await indexPackage(pkg, { variants: [{ format: 'iife', target: 'es2015', minifySyntax: true }, { format: 'esm', target: 'esnext', minifySyntax: false }] });
  assert.equal(stats.builds, 2);
  assert.ok(entries.every((e) => typeof e.pos === 'string' && unpackPos(e.pos).length >= 3), 'every entry places its tokens');
  const sample = [0, 1, 0, 1, 1, 9, 2, 1, 4, 5, 3, 2, 7, 3, 0];
  assert.deepEqual(unpackPos(packPos(sample)), sample);
  const byFile = new Set(entries.map((e) => `${e.ref.package}@${e.ref.version}/${e.ref.file}`));
  assert.ok(byFile.has('tiny-fmt@1.2.3/src/bytes.js') && byFile.has('tiny-fmt@1.2.3/src/index.js'));
  // A site's minified build of the package matches, and the candidate is proven.
  const idx = new FingerprintIndex(entries);
  const site = transformSync(fs.readFileSync(path.join(pkg, 'src/bytes.js'), 'utf8').replace('export ', ''), { minify: true, target: 'es2015' }).code;
  const units = cutUnits(liftForUnits(site)).filter((u) => u.code.includes('1024'));
  const m = await matchUnits(units, [idx]);
  const cand = m.matches[units[0].id][0];
  assert.equal(cand.ref.file, 'src/bytes.js');
  assert.equal(assessUnit(units[0].code, cand.code, { allowTested: false }).tier, 'proven');
  assert.match(cand.code, /formatBytes\(bytes/);
  // Built gently: a shard per package in a child process; an existing index is kept, a built
  // package is not built again, and the merged index has both.
  const out = path.join(tmp, 'gentle.jsonl.gz');
  new FingerprintIndex([makeEntry('function a(b){return b*2}', 'function double(value){return value*2}')]).save(out);
  const variants = [{ format: 'esm', target: 'esnext', minifySyntax: true }];
  const first = await buildIndex([pkg], out, { variants, minFreeMb: 0 });
  assert.ok(first.packages[0].entriesAdded > 0 && !first.packages[0].error, JSON.stringify(first.packages));
  assert.deepEqual(fs.readdirSync(`${out}.shards`).sort(), ['_existing.jsonl.gz', 'tiny-fmt@1.2.3.jsonl.gz']);
  const second = await buildIndex([pkg], out, { variants, minFreeMb: 0 });
  assert.equal(second.packages[0].resumed, true);
  assert.equal(second.entries, first.entries);
  const merged = FingerprintIndex.load(out);
  assert.equal(merged.size, first.entries);
  assert.ok(merged.entries.some((e) => e.code.includes('double')));
  assert.match(merged.file('tiny-fmt@1.2.3/src/bytes.js'), /export function formatBytes/);
  console.log('PASS library indexes are built from packages and match minified builds of them');
}

// Module cutting: wrappers, anchors, contiguous segments; IIFE-wrapped bundles are cut inside.
{
  const iife = 'var Lib=(()=>{function a(x){return x+1}function b(y){return a(y)*2}return {b}})();';
  assert.deepEqual(discoverUnits(parse(iife)).units.map((u) => u.name), ['a', 'b']);
  const webpack = '(()=>{var m={1:(e,t,n)=>{function f(){return 1}t.f=f},2:(e,t,n)=>{function g(){return n(1).f()}t.g=g}};})();';
  assert.equal(moduleWrappers(webpack).length, 2);
  const esb = 'var c=(e,t)=>()=>(t||e((t={exports:{}}).exports,t),t.exports);var r1=c((e,t)=>{function one(){return 1}t.exports=one});var r2=c((e,t)=>{function two(){return 2}t.exports=two});';
  assert.equal(moduleWrappers(esb).length, 2);
  const lazyPaths = 'var r1=__commonJS({"node_modules/x/a.js"(e,t){function one(){}}});var r2=__commonJS({"node_modules/x/b.js"(e,t){function two(){}}});';
  assert.deepEqual(moduleWrappers(lazyPaths).map((w) => w.path), ['node_modules/x/a.js', 'node_modules/x/b.js']);
  const engine = new BundleContextEngine(webpack);
  const part = await partitionBundle(engine);
  const truth = {}; const pred = {};
  for (const u of engine.units.values()) { truth[u.id] = u.name === 'f' ? 1 : 2; pred[u.id] = part.unitToModule.get(u.id); }
  assert.equal(evaluatePartitionMetrics(pred, truth).ari, 1);
  // Anchors name library modules.
  const lib = new BundleContextEngine('function a(){return 1}function b(){return a()}function c(){return 3}');
  const ids = [...lib.units.values()].map((u) => u.id);
  const anchored = await partitionBundle(lib, { anchors: { [ids[0]]: { package: 'p', file: 'x.js' }, [ids[1]]: { package: 'p', file: 'x.js' } } });
  assert.deepEqual(anchored.modules.map((m) => m.path).sort()[0], 'node_modules/p/x.js');
  assert.equal(anchored.modules.find((m) => m.path === 'node_modules/p/x.js').unitIds.length, 2);
  // Segments are contiguous.
  const adj = new Map([['a', new Map([['b', 5]])], ['b', new Map([['a', 5]])], ['c', new Map([['d', 5]])], ['d', new Map([['c', 5]])]]);
  const degree = new Map([['a', 5], ['b', 5], ['c', 5], ['d', 5]]);
  assert.deepEqual(segmentRun(['a', 'b', 'c', 'd'], adj, { twoM: 20, degree, density: 0.5 }), [['a', 'b'], ['c', 'd']]);
  console.log('PASS modules are cut by wrappers, library anchors and contiguous segments');
}

// Embeddings: code shaped the same way is close even when n-grams differ (statements reordered,
// expressions split), and different code is not.
{
  const a = fingerprint('function f(e){const t=e.items.length;const n=e.items.map(r=>r.price);if(!t)return 0;return n.reduce((r,o)=>r+o,0)/t}');
  const b = fingerprint('function g(x){const prices=x.items.map(p=>p.price);const count=x.items.length;if(count===0){return 0}const total=prices.reduce((s,v)=>s+v,0);return total/count}');
  const c = fingerprint('function h(el){el.classList.toggle("open");document.body.style.overflow=el.classList.contains("open")?"hidden":"";return el}');
  assert.ok(embeddingSimilarity(a, b) > embeddingSimilarity(a, c) + 0.2, `${embeddingSimilarity(a, b)} vs ${embeddingSimilarity(a, c)}`);
  assert.ok(embeddingSimilarity(a, b) >= 0.82);
  // Small units are matched on similarity too.
  const idx = new FingerprintIndex();
  const small = 'function clampIndex(index, length){if(index<0)return 0;return index>=length?length-1:index}';
  idx.add(makeEntry(small, small, { ref: { package: 'p', version: '1', file: 'i.js' } }));
  const near = idx.lookup(fingerprint('function c(e,t){if(e<0)return 0;if(e>=t)return t-1;return e}'));
  assert.ok(near.length && ['canon', 'fuzzy', 'embed'].includes(near[0].level), JSON.stringify(near.map((n) => n.level)));
  console.log('PASS embeddings bring close code that n-grams miss; small units match on similarity');
}

// Bottom-up: a site's own wrapper around known helpers gets the helpers' names; a candidate that
// does not verify still lends its names.
{
  const helper = 'function formatPrice(amount, currency){const rounded=Math.round(amount*100)/100;return currency+rounded.toFixed(2)}';
  const unit = 'function z(q){const e=function(t,n){const r=Math.round(t*100)/100;return n+r.toFixed(2)};return q.map(o=>e(o.p,"$")).join(", ")}';
  const nested = nestedFunctions(unit);
  assert.equal(nested.length, 1, 'the unit itself and tiny arrows are not looked up');
  const inner = nested.find((n) => n.code.startsWith('function(t,n)'));
  assert.equal(fingerprint(inner.lookup).canon, fingerprint(helper).canon);
  const named = adoptNames(unit, helper, { start: inner.start, end: inner.end });
  assert.match(named.code, /function \(amount, ?currency\)|function\(amount,currency\)/);
  assert.match(named.code, /rounded/);
  assert.equal(fingerprint(named.code).alpha, fingerprint(unit).alpha, 'only renames');
  // Whole-unit salvage from a similar (not equivalent) candidate.
  const changed = 'function a(b,c){const d=Math.round(b*100)/100;return c+d.toFixed(3)}';
  const salvaged = adoptNames(changed, helper);
  assert.match(salvaged.code, /function formatPrice\(amount, ?currency\)/);
  assert.match(salvaged.code, /toFixed\(3\)/);
  console.log('PASS names are adopted bottom-up from nested matches and from similar candidates');
}

// Export maps: esbuild, webpack 5 and 4, and ES export lists name their locals.
{
  const esb = 'var ns={};__export(ns,{formatPrice:()=>o,parseQuery:()=>p});function o(){}function p(){}';
  assert.deepEqual(exportMaps(esb)[0].locals, [{ local: 'o', exported: 'formatPrice' }, { local: 'p', exported: 'parseQuery' }]);
  const wp5 = '(()=>{var r={12:(e,t,n)=>{n.d(t,{A:()=>o,cartTotal:()=>c});function o(){}function c(){}}}})();';
  assert.deepEqual(exportMaps(wp5)[0].locals.map((l) => l.exported), ['A', 'cartTotal']);
  const wp4 = 'function m(e,t,n){n.d(t,"debounce",function(){return d});n.d(t,"throttle",function(){return h});function d(){}function h(){}}';
  assert.deepEqual(exportMaps(wp4)[0].locals, [{ local: 'd', exported: 'debounce' }, { local: 'h', exported: 'throttle' }]);
  assert.deepEqual(exportMaps('function o(){}export{o as formatPrice};')[0].locals, [{ local: 'o', exported: 'formatPrice' }]);
  const engine = new BundleContextEngine('function x(){return 1}function o(a){return a+x()}function p(a){return a*2}__export(ns,{formatPrice:()=>o,parseQuery:()=>p});');
  const part = await partitionBundle(engine);
  const ids = Object.fromEntries([...engine.units.values()].map((u) => [u.name, u.id]));
  assert.equal(part.exportNames[ids.o], 'formatPrice');
  assert.equal(part.unitToModule.get(ids.o), part.unitToModule.get(ids.p), 'one export map, one module');
  console.log('PASS export maps group their locals into one module and name them');
}

// A library module is shown as the file it was matched to: the map places each shipped token at
// its position in the package's source.
{
  const source = 'export function clamp(value, min, max) {\n  if (value < min) return min;\n  return value > max ? max : value;\n}\n';
  const entry = 'function clamp(value,min,max){if(value<min)return min;return value>max?max:value}';
  const et = lexJs(entry); const st = lexJs(source);
  const pos = alignTokens(et, st).flatMap(([i, j]) => [i, st[j].line, st[j].column]);
  const lifted = 'var q=1;function c(e,t,n){if(e<t)return t;return e>n?n:e}c(q,0,2);';
  const start = lifted.indexOf('function c'); const end = lifted.indexOf('c(q');
  const { map, mapped } = libraryModuleMap(source, lifted, [{ start, end, code: entry, pos }], { path: 'node_modules/p/clamp.js' });
  assert.ok(mapped >= 20, String(mapped));
  assert.deepEqual(map.sourcesContent, [lifted]);
  const idx = new FingerprintIndex([], [{ package: 'p', version: '1', path: 'clamp.js', source }]);
  idx.save(path.join(tmp, 'files.jsonl.gz'));
  assert.equal((await serveFiles([path.join(tmp, 'files.jsonl.gz')], [fileKey('p', '1', 'clamp.js')]))[fileKey('p', '1', 'clamp.js')], source);
  console.log('PASS library files are kept in the index and mapped token by token');
}

fs.rmSync(tmp, { recursive: true, force: true });
