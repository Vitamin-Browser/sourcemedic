import assert from 'node:assert/strict';
import {transform}from'esbuild';
import{extractPairs,sha}from'../oss_pairs.mjs';
const source=`export function computeBasketTotal(amounts: number[], discount: number) {
  const subtotal = amounts.reduce((total, amount) => total + amount, 0);
  const discounted = subtotal * (1 - discount);
  return Math.max(0, discounted);
}
`;
const built=await transform(source,{loader:'ts',minify:true,format:'esm',sourcemap:'external',sourcefile:'src/cart.ts'});
const map=JSON.parse(built.map),inventory=new Map([[sha(source),[{path:'src/cart.ts'}]]]);
const result=extractPairs({code:built.code,map,sourceByHash:inventory,chunk:'assets/a.js'});
assert.ok(result.pairs.some(p=>p.unitKind==='function'&&p.source.includes('amounts.reduce')));
assert.ok(result.pairs.some(p=>p.unitKind==='module'&&p.source===source));
for(const p of result.pairs){
 assert.equal(p.compiled[0].code,built.code.slice(p.compiled[0].start,p.compiled[0].end));
 assert.equal(p.runtimeVerified,false);assert.equal(p.rlEligible,false);
}
assert.equal(extractPairs({code:built.code,map,sourceByHash:new Map(),chunk:'a.js'}).pairs.length,0);
assert.equal(extractPairs({code:built.code,map,sourceByHash:new Map([[sha(source),[{path:'a.ts'},{path:'b.ts'}]]]),chunk:'a.js'}).pairs.length,0);
const bounds=extractPairs({code:built.code,map,sourceByHash:inventory,chunk:'a.js',limits:{maxTarget:10}});
assert.equal(bounds.pairs.length,0);
console.log('PASS real compiled/source body alignment, emitted export aliases, pinned-source identity, ambiguity rejection and context bounds');
