// DOM trigger evidence respects scope: an element variable in one function never resolves to the
// element another function stored under the same name, and ambiguous handler names are not reported.
import assert from 'node:assert/strict';
import { DomEventGraph } from '../src/dom_event_graph.mjs';

const html = '<nav><a class="nav-link" href="/">Home</a></nav><button id="delete" aria-label="Delete account">x</button>';
const code = [
  'function h(){location.reload()}',
  'function k(){alert(1)}',
  'function g(){const e=document.querySelector(".nav-link");e.addEventListener("click",h)}',
  'function f(){const e=document.getElementById("delete");e.addEventListener("click",k)}',
  'function m(){function t(){}document.getElementById("delete").addEventListener("keydown",t)}',
  'function n(){function t(){}}',
].join('\n');
const graph = new DomEventGraph({ html }).indexFiles({ 'app.js': code });
const triggers = graph.compactTriggers();
assert.ok(triggers.h.every((t) => !t.includes('Delete account')), JSON.stringify(triggers));
assert.ok(triggers.h.some((t) => t.includes('nav-link')), JSON.stringify(triggers));
assert.ok(triggers.k.some((t) => t.includes('Delete account')), JSON.stringify(triggers));
assert.equal(triggers.t, undefined, 'a name declared in two scopes identifies no single function');
console.log('dom event scope tests passed');
