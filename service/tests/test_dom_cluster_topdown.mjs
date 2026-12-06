import test from 'node:test';
import assert from 'node:assert/strict';

import {BundleContextEngine} from '../src/bundle_explorer.mjs';
import {DomEventGraph} from '../src/dom_event_graph.mjs';
import {anchorPriority, GlobalBeliefPropagator} from '../src/global_propagator.mjs';

const CHECKOUT_HTML = `<!DOCTYPE html>
<html>
<head><title>Acme Checkout</title></head>
<body>
  <h1>Shopping Cart</h1>
  <form id="checkout-form">
    <input id="coupon-input" placeholder="Promo code" />
    <button id="checkout-btn" class="primary cta" aria-label="Place Order">Complete Purchase</button>
    <button id="help-btn" onclick="h0(event)">Need Help</button>
  </form>
</body>
</html>`;

const FULL_UI_APP_JS = `
function m1(item) {
  return item.unitPrice * item.qty;
}
function v1(cart) {
  return cart.items.map(m1).reduce((a, b) => a + b, 0) - (cart.discount || 0);
}
function h0(ev) {
  return ev.type;
}
function h1(cart) {
  const total = v1(cart);
  if (total <= 0) throw new Error("Empty checkout cart");
  return { total, currency: cart.currency };
}
function h2() {
  return "csv-exported";
}
function h3(id) {
  return id;
}
function h4(ev) {
  ev.preventDefault();
  return h1({ items: [], discount: 0, currency: "USD" });
}
function App(props) {
  const btn = document.querySelector("#checkout-btn");
  btn.addEventListener("click", h1);
  const exp = document.createElement("button");
  exp.id = "export-csv";
  exp.textContent = "Export CSV";
  exp.onclick = h2;
  const handlers = { onValidate: v1 };
  const delBtn = jsx("button", { onClick: h3, "aria-label": "Delete Item", children: "Delete" });
  const formEl = <form id="quick-form" onSubmit={e => h4(e)}><button>Quick Pay</button></form>;
  return { handlers, delBtn, formEl };
}
`;

const FAKE_SCREENSHOT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('DomEventGraph links HTML inline attrs, querySelector+addEventListener, createElement+onclick, compiled jsx(), and source JSX to functions', () => {
  const deg = new DomEventGraph({
    html: CHECKOUT_HTML,
    screenshotDataUrl: FAKE_SCREENSHOT,
  }).indexFiles({'app.jsx': FULL_UI_APP_JS});

  // 1. HTML inline onclick="h0(event)"
  const t0 = deg.triggersForSymbol('h0');
  assert.equal(t0.length, 1);
  assert.equal(t0[0].source, 'html_inline_attr');
  assert.equal(t0[0].event, 'click');
  assert.equal(t0[0].label, 'Need Help');

  // 2. querySelector('#checkout-btn').addEventListener('click', h1) joined with HTML <button>
  const t1 = deg.triggersForSymbol('h1');
  assert.ok(t1.some(t => t.source === 'addEventListener' && t.event === 'click' && t.selector === '#checkout-btn' && t.label === 'Place Order'));

  // 3. createElement('button') + .textContent = 'Export CSV' + .onclick = h2
  const t2 = deg.triggersForSymbol('h2');
  assert.ok(t2.some(t => t.source === 'dom_prop_assignment' && t.event === 'click' && t.label === 'Export CSV'));

  // 4. Compiled jsx("button", { onClick: h3, "aria-label": "Delete Item", children: "Delete" })
  const t3 = deg.triggersForSymbol('h3');
  assert.ok(t3.some(t => t.source === 'compiled_jsx_prop' && t.event === 'click' && t.label === 'Delete Item'));

  // 5. Source JSX <form onSubmit={e => h4(e)}>
  const t4 = deg.triggersForSymbol('h4');
  assert.ok(t4.some(t => t.source === 'jsx_attribute' && t.event === 'submit' && t.direct === false));

  // Multimodal AppContextHeader carries page UI context + screenshot
  const header = deg.getAppContextHeader();
  assert.equal(header.ui_context.title, 'Acme Checkout');
  assert.equal(header.ui_context.has_live_screenshot, true);
  assert.equal(header.screenshot.present, true);
  assert.equal(header.screenshot.data_url, FAKE_SCREENSHOT);
});

test('BundleContextEngine indexes ALL invocation/callback/JSX/handler/listener contexts and inherited DOM triggers', () => {
  const engine = new BundleContextEngine({'app.jsx': FULL_UI_APP_JS}, {
    html: CHECKOUT_HTML,
    screenshotDataUrl: FAKE_SCREENSHOT,
  });

  // m1 is passed as a callback to items.map(m1)
  const m1Ctx = engine.buildRichUnitContext(engine.byName.get('m1')[0], {includeAllCallers: true});
  assert.ok(m1Ctx.caller_sites.some(cs => cs.kind === 'callback_arg' && cs.enclosing_call === 'map'));

  // v1 has BOTH a direct_call from h1 AND an object_handler site `{ onValidate: v1 }` AND inherited DOM trigger from h1!
  const v1Ctx = engine.buildRichUnitContext(engine.byName.get('v1')[0], {includeAllCallers: true});
  assert.ok(v1Ctx.caller_sites.some(cs => cs.kind === 'direct_call' && cs.caller === 'h1'));
  assert.ok(v1Ctx.caller_sites.some(cs => cs.kind === 'object_handler' && cs.prop_key === 'onValidate'));
  assert.ok(v1Ctx.inherited_dom_triggers.some(tr => tr.via_caller === 'h1' && tr.label === 'Place Order'));
  assert.equal(v1Ctx.app_context_header?.screenshot?.present, true);

  // h3 has a jsx_prop caller site
  const h3Ctx = engine.buildRichUnitContext(engine.byName.get('h3')[0], {includeAllCallers: true});
  assert.ok(h3Ctx.caller_sites.some(cs => cs.kind === 'jsx_prop' && cs.prop_key === 'onClick'));

  // h1 has an event_listener caller site; v1, called from it, inherits the DOM trigger.
  const h1Ctx = engine.buildRichUnitContext(engine.byName.get('h1')[0], {includeAllCallers: true});
  assert.ok(h1Ctx.caller_sites.some(cs => cs.kind === 'event_listener' && cs.event === 'click'));
  const v1Inherited = engine.buildRichUnitContext(engine.byName.get("v1")[0]);
  assert.ok((v1Inherited.inherited_dom_triggers || []).length >= 1, JSON.stringify(Object.keys(v1Inherited)));
});

