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

// Callbacks passed to stubs (e.g. `(n[e_1] || n.Dorian).map(cb)` in b2-synth-sequencer shared-chunk.js)
// MUST be probed: a broken or infinitely-recursive callback must never be certified as equivalent.
{
  const sOrig = [
    'function s(t_2, e_1) {',
    '  return (n[e_1] || n.Dorian).map(e_2 => function (t_3, e_3 = 440) {',
    '    return Number((e_3 * Math.pow(2, (t_3 - 69) / 12)).toFixed(2));',
    '  }(t_2 + e_2));',
    '}',
  ].join('\n');
  const sRecursive = 'function s(rootMidi, scaleName) { return (n[scaleName] || n.Dorian).map(interval => s(rootMidi + interval)); }';
  const sBadMath = 'function s(rootMidi, scaleName) { return (n[scaleName] || n.Dorian).map(interval => rootMidi + interval); }';
  const sGoodRefactor = [
    'function s(rootMidi, scaleName) {',
    '  const intervals = n[scaleName] || n.Dorian;',
    '  return intervals.map(interval => {',
    '    const midiNote = rootMidi + interval;',
    '    return Number((440 * Math.pow(2, (midiNote - 69) / 12)).toFixed(2));',
    '  });',
    '}',
  ].join('\n');
  const rRec = verifyUnitDifferential(sOrig, sRecursive, { functions: ['s'], stubs: ['n'] });
  assert.equal(rRec.ok, false, `recursive callback inside stub.map must fail: ${JSON.stringify(rRec)}`);
  assert.equal(rRec.reason, 'behaviour_differs');
  const rMath = verifyUnitDifferential(sOrig, sBadMath, { functions: ['s'], stubs: ['n'] });
  assert.equal(rMath.ok, false, `changed callback body inside stub.map must fail: ${JSON.stringify(rMath)}`);
  assert.equal(rMath.reason, 'behaviour_differs');
  const rGood = verifyUnitDifferential(sOrig, sGoodRefactor, { functions: ['s'], stubs: ['n'] });
  assert.equal(rGood.ok, true, `equivalent refactored callback inside stub.map must still pass: ${JSON.stringify(rGood)}`);
}

// A dropped side effect inside an event-listener callback passed to a stub is caught.
{
  const evOrig = 'function wire(el) { el.addEventListener("click", () => { state.count = state.count + 1; render(); }); return true; }';
  const evDropped = 'function wire(el) { el.addEventListener("click", () => { render(); }); return true; }';
  const evRes = verifyUnitDifferential(evOrig, evDropped, { functions: ['wire'], stubs: ['state', 'render'] });
  assert.equal(evRes.ok, false, `dropped side effect inside callback must fail: ${JSON.stringify(evRes)}`);
}

// A returned closure whose behaviour differs is caught.
{
  const clOrig = 'function make(base) { return (delta) => base + delta; }';
  const clBad = 'function make(base) { return (delta) => base - delta; }';
  const clGood = 'function make(base) { return function (delta) { const out = base + delta; return out; }; }';
  assert.equal(verifyUnitDifferential(clOrig, clBad, { functions: ['make'], stubs: [] }).ok, false);
  assert.equal(verifyUnitDifferential(clOrig, clGood, { functions: ['make'], stubs: [] }).ok, true);
}

// A candidate that reproducibly hangs (infinite loop) where the original completes is rejected.
{
  const hangRes = verifyUnitDifferential('function f(x) { return x + 1; }', 'function f(x) { while (true) {} }', { functions: ['f'], stubs: [], timeoutMs: 80 });
  assert.equal(hangRes.ok, false, `reproducible candidate timeout must fail: ${JSON.stringify(hangRes)}`);
  assert.equal(hangRes.reason, 'behaviour_differs');
}

console.log('PASS unit differential compares calls, mutations, callbacks, timeouts and results');

// What a promise or generator produces is not compared, so it never counts as tested. Without
// Bubblewrap the comparison does not run, and nothing is tested either.
for (const [a, b] of [
  ['async function f(x){return x+1}', 'async function f(x){return x+2}'],
  ['function* f(x){yield x+1}', 'function* f(x){yield x+2}'],
  ['reg(async()=>1);function f(x){return x+1}', 'reg(async()=>2);function f(x){return x+1}'],
]) {
  const r = verifyUnitDifferential(a, b, { functions: ['f'], stubs: ['reg'] });
  assert.equal(r.ok, false, a);
  if (r.reason !== 'sandbox_unavailable') assert.equal(r.reason, 'not_exercised', JSON.stringify(r));
}
console.log('PASS unread promises and generators are not tested');
