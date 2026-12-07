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

// Semantic HTML page summary (meta description, table columns, form fields/options, nav/tabs, body excerpt).
const richHtml = `<!doctype html><html><head>
  <title>Release Train Planner</title>
  <meta name="description" content="Track release readiness, canary rollouts, and incident budgets across services.">
</head><body>
  <nav><a href="/trains">Trains</a><a href="/incidents">Incidents</a></nav>
  <div role="tab">Approvals</div>
  <table><thead><tr><th>Service</th><th>Error Budget</th><th>Owner</th></tr></thead></table>
  <form><legend>Rollout Policy</legend>
    <input name="canaryPercent" placeholder="Canary %">
    <select name="riskTier"><option>Low</option><option>Critical</option></select>
  </form>
  <p>Pause deployments automatically whenever error budget burn exceeds threshold.</p>
</body></html>`;
const richGraph = new DomEventGraph({ html: richHtml });
const ui = richGraph.getAppContextHeader().ui_context;
assert.equal(ui.title, 'Release Train Planner');
assert.match(ui.meta_description, /canary rollouts/i);
assert.deepEqual(ui.table_columns, ['Service', 'Error Budget', 'Owner']);
assert.ok(ui.form_fields.includes('canaryPercent') && ui.form_fields.includes('Rollout Policy'));
assert.deepEqual(ui.select_options, ['Low', 'Critical']);
assert.ok(ui.nav_and_sections.includes('Trains') && ui.nav_and_sections.includes('Approvals'));
assert.match(ui.page_text_excerpt, /error budget burn/i);

console.log('dom event scope tests passed');
