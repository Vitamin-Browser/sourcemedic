import assert from 'node:assert/strict';
import {indexCompiledContext} from '../compiled_context.mjs';
const code=`function table(){return table.values || (table.values=['b','a'])}
(function(values){values().reverse()})(table);
function decode(i){return table()[i]}
function recover(x){return decode(0)+x}
function unrelated(){return 'irrelevant'}
`;
const start=code.indexOf('function recover'),end=code.indexOf('\nfunction unrelated');
const collect=indexCompiledContext(code),context=collect([{start,end,kind:'primary_function_carrier'}]);
assert.equal(context.ok,true);
const joined=context.units.map(u=>u.code).join('\n');
assert.ok(joined.includes('function table'));assert.ok(joined.includes('function decode'));assert.ok(joined.includes('.reverse()'));
assert.ok(!joined.includes('function unrelated'));
assert.equal(collect([{start,end}],{maxChars:30}).ok,false);
const shadowed='const x=1; function f(x){return x+1}';
const local=indexCompiledContext(shadowed)([{start:shadowed.indexOf('function'),end:shadowed.length}]);
assert.equal(local.units.length,1);
const recursive='const a=n=>n<=0?0:a(n-1)+1;';
const closure=indexCompiledContext(recursive)([{start:6,end:recursive.length-1,kind:'variable_declarator'}]);
assert.equal(closure.ok,true);assert.equal(closure.units.length,1);
console.log('Compiled lexical context includes decoder/bootstrap dependencies, respects shadowing and bounds');
