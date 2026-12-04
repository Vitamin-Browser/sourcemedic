import assert from 'node:assert/strict';
import {normalizeInput} from '../benchmarks/oss_source/normalize_input.mjs';
const unit={unit_kind:'function',requested_language:'js',compiled_units:[{code:'a=(x,y)=>x+x*y'}]};
const result=await normalizeInput(unit);
assert.equal(result.changed,true);assert.equal(result.originalCompiledParityVerified,true);assert.equal(result.privateSourceOrMapsUsed,false);
const unresolved=await normalizeInput({...unit,compiled_units:[{code:'a=x=>unknown(x)'}]});
assert.equal(unresolved.changed,false);
console.log('Mechanical normalization is gated by parity against original compiled input');
