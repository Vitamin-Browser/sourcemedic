import assert from'node:assert/strict';
import vm from'node:vm';
import{createSemanticSourceView,compileSemanticSourceView,extractSemanticViewBindings}from'../src/semantic_source_view.mjs';

const original='function f( a ){ return a * 2; }\nglobalThis.result=[f(3),f.toString()];';
const bindings=extractSemanticViewBindings(original);
const mapping=Object.fromEntries(bindings.filter(b=>['f','a'].includes(b.name)).map(b=>[b.key,b.name==='f'?'calculateTotal':'quantity']));
const view=createSemanticSourceView(original,mapping);
assert.ok(view.code.includes('calculateTotal'));
assert.ok(view.code.includes('quantity'));
const built=compileSemanticSourceView(original,view.code,view.aliases);
assert.equal(built.code,original,'Baseline compilation must preserve reflected function source byte-for-byte');
function run(code){const context=vm.createContext({});vm.runInContext(code,context,{timeout:100});return JSON.parse(JSON.stringify(context.result))}
assert.deepEqual(run(built.code),[6,'function f( a ){ return a * 2; }']);
const edited=view.code.replace('quantity * 2','quantity * 3');
assert.throws(()=>compileSemanticSourceView(original,edited,view.aliases),/behavior_edits/);
const lowered=compileSemanticSourceView(original,edited,view.aliases,{allowEdits:true});
assert.equal(lowered.code,original.replace('a * 2','a * 3'));
assert.equal(run(lowered.code)[0],9);
assert.equal(run(lowered.code)[1],'function f( a ){ return a * 3; }');
const opEdited=view.code.replace('quantity * 2','quantity + 2');
assert.equal(compileSemanticSourceView(original,opEdited,view.aliases,{allowEdits:true}).code,original.replace('a * 2','a + 2'));
const shorthand='const a=3;globalThis.result={a};';
const alias=createSemanticSourceView(shorthand,{'s0:a':'amount'});
assert.equal(compileSemanticSourceView(shorthand,alias.code,alias.aliases).code,shorthand);
const unsafe='const a=1;function f(){return amount+a}';
assert.throws(()=>createSemanticSourceView(unsafe,{'s0:a':'amount'}),/binding_graph_changed/);
assert.throws(()=>compileSemanticSourceView(original,view.code.replace('quantity * 2','(()=>quantity)()'),view.aliases,{allowEdits:true}),/structural_edit|scope_changed/);
console.log('PASS readable source aliases, byte-identical reflection, scalar feature edits, shorthand, capture rejection and structural-edit limits');
