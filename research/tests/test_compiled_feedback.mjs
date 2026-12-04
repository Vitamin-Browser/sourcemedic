import assert from 'node:assert/strict';
import {checkCompiled} from '../benchmarks/oss_source/compiled_check.mjs';
const unit={unit_kind:'function',requested_language:'js',compiled_units:[{code:'a=(x,y)=>x+x*y'}]};
const candidate={unit_kind:'function',language:'js',path:'price.js',suggested_name:'addTax',source:'function addTax(amount, rate){return amount+amount*rate}'};
assert.equal(checkCompiled(unit,candidate).accepted,true);
const wrong=checkCompiled(unit,{...candidate,source:'(amount,rate)=>amount-amount*rate'});
assert.equal(wrong.accepted,false);assert.equal(wrong.eligible,true);assert.ok(wrong.feedback.counterexamples.length);
assert.equal(checkCompiled({...unit,compiled_units:[{code:'a=x=>unknown(x)'}]},candidate).eligible,false);
assert.equal(checkCompiled(unit,candidate,{seed:97,feedback:false}).accepted,true);
const contextual={unit_kind:'function',requested_language:'js',compiled_units:[
 {asset:'asset-1.js',primary:true,kind:'primary_function_carrier',emission_order:2,code:'function f(x){return decode(0)+x}'},
 {asset:'asset-1.js',primary:false,kind:'FunctionDeclaration',emission_order:0,code:'function table(){return table.v||(table.v=["B","A"])}'},
 {asset:'asset-1.js',primary:false,kind:'compiler_bootstrap',emission_order:1,code:'(function(a){a().reverse()})(table);'},
 {asset:'asset-1.js',primary:false,kind:'FunctionDeclaration',emission_order:3,code:'function decode(n){return table()[n]}'},
]};
assert.equal(checkCompiled(contextual,{...candidate,source:'x=>"A"+x'}).accepted,true);
console.log('Compiled-only feedback accepts equivalent source, supplies counterexamples, excludes missing dependencies');
