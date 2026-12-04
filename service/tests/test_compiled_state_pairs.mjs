import assert from 'node:assert/strict';
import { deterministicPreName, applyUseStatePairing } from '../src/deterministic_prenamer.mjs';

const code = 'function component(){const [a,b]=(0,React.useState)("text");return [a,b]}';
const pairs = deterministicPreName(code).use_state_pairs;
assert.equal(pairs.length, 1);
assert.equal(applyUseStatePairing({ [pairs[0].state_key]: 'searchMode' }, pairs)[pairs[0].setter_key], 'setSearchMode');
console.log('PASS compiler-emitted sequence calls retain state/setter coupling');
