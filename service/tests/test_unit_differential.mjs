// The unit differential compares calls into other units, mutations and results, and only counts
// inputs on which the original ran.
import assert from 'node:assert/strict';
import { verifyUnitDifferential } from '../src/unit_differential.mjs';

const orig = 'function a(b){if(!b)return 0;c.log(b.id);b.seen=!0;return b.id*2}';
const run = (cand, extra = {}) => verifyUnitDifferential(orig, cand, { functions: ['a'], stubs: ['c'], ...extra });

const equivalent = run('function a(item){ if (item) { c.log(item.id); item.seen = true; return item.id * 2; } return 0; }');
// `x + x` is not `x * 2` for strings and objects: found without a hint.
assert.equal(run('function a(item){if(!item)return 0;c.log(item.id);item.seen=true;return item.id+item.id}').ok, false);
if (equivalent.reason === 'sandbox_unavailable') { console.log('SKIP unit differential: no Bubblewrap'); process.exit(0); }
assert.equal(equivalent.ok, true, JSON.stringify(equivalent));

// A dropped side effect through another unit is caught (the old differential saw two ReferenceErrors).
const noLog = run('function a(item){if(!item)return 0;item.seen=true;return item.id*2}');
assert.equal(noLog.ok, false);
assert.equal(noLog.reason, 'behaviour_differs');
assert.ok(noLog.functions[0].counterexample.original.calls.length > noLog.functions[0].counterexample.yours.calls.length);

// A dropped mutation of an argument is caught.
assert.equal(run('function a(item){if(!item)return 0;c.log(item.id);return item.id*2}').ok, false);
// A changed result is caught, with the arguments that show it.
const off = run('function a(item){if(!item)return 0;c.log(item.id);item.seen=true;return item.id*2+1}');
assert.equal(off.ok, false);
assert.ok(Array.isArray(off.functions[0].counterexample.args));

// A function that only ever throws in the sandbox is not counted as tested.
const thrower = verifyUnitDifferential('function a(){return document.body.x.y.z()}', 'function a(){return 1}', { functions: ['a'], stubs: [] });
assert.equal(thrower.ok, false);
console.log('PASS unit differential compares calls, mutations and results');
