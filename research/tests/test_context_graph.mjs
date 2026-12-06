import assert from 'node:assert/strict';
import {indexAsset, disposition} from '../context_graph.mjs';
import {indexCompiledContext} from '../compiled_context.mjs';
// A chunk with an import, a program-level helper, a shadowed name, nested closures and unknown globals.
const chunk = `import{j as jsx}from"./runtime.js";
const table=["a","b"];
function decode(i){return table[i]}
function shadow(table){return table.length}
function view(props){const label=props.label;return jsx("p",{onClick:()=>decode(label.length)+table.length})}
function leaf(x){return Math.max(x,window.limit)}
function remote(x){return app.invoke(x)}
function inner(){let held=1;return function(){return held+decode(0)}}
`;
const at = name => { const s = chunk.indexOf('function ' + name); let e = chunk.indexOf('\nfunction ', s + 1); if (e < 0) e = chunk.indexOf('\n', s + 1); return {start: s, end: e < 0 ? chunk.length : e}; };
const index = indexAsset(chunk), collect = indexCompiledContext(chunk);
const cat = name => index.analyze([at(name)]);

// Ambient names only: standalone.
assert.equal(cat('leaf').counts.builtin, 1); assert.equal(cat('leaf').counts.browser, 1);
assert.equal(disposition({analysis: cat('leaf')}).disposition, 'supported_local');
// A shadowing parameter resolves inside the supplied unit; it must not bind to the program-level `table`.
assert.equal(cat('shadow').omittedLocal.length, 0);
// Import interface, omitted program-level definitions (decode, table) closed by the dependency expansion.
const view = cat('view');
assert.equal(view.counts.importInterface, 1); assert.deepEqual(view.imports.map(i => i.source), ['./runtime.js']);
assert.deepEqual(view.omittedLocal.map(x => x.name).sort(), ['decode', 'table']);
assert.ok(view.omittedLocal.every(x => x.scope === 'program'));
const closure = collect([{...at('view')}]);
assert.equal(closure.ok, true);
assert.equal(disposition({analysis: view, closure}).disposition, 'linkable');
assert.equal(disposition({analysis: view, closure: {ok: false, reason: 'complete_dependency_context_bound'}}).disposition, 'staged_graph');
// Unknown runtime name: never treated as ambient.
const remote = cat('remote');
assert.deepEqual(remote.unknownGlobals.map(x => x.name), ['app']);
assert.equal(disposition({analysis: remote}).disposition, 'needs_interface');
// An enclosing function's local is an omitted definition with function scope, not program scope.
const inner = index.analyze([{start: chunk.indexOf('function(){return held'), end: chunk.indexOf('}\n', chunk.indexOf('function(){return held')) + 1}]);
assert.ok(inner.omittedLocal.some(x => x.name === 'held' && x.scope === 'function'));
// Unknown names left in a closure keep the context from being called complete.
assert.equal(disposition({analysis: view, closure: {ok: true, unboundGlobals: ['ApiClient']}}).disposition, 'needs_interface');
assert.equal(disposition({analysis: view, closure: {ok: true, unboundGlobals: ['document']}}).disposition, 'linkable');
assert.throws(() => indexAsset('const x = ;'), /asset_parse_failed/);
assert.throws(() => indexAsset('x', {maxBytes: 0}), /asset_index_bound/);
console.log('context graph: binding identity, shadowing, imports, ambient/unknown separation and dispositions passed');
