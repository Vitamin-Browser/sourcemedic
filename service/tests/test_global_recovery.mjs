import test from 'node:test';
import assert from 'node:assert/strict';

import {BundleContextEngine} from '../src/bundle_explorer.mjs';
import {LatentTypeRegistry} from '../src/type_registry.mjs';
import {partitionBundle, evaluatePartitionMetrics} from '../src/bundle_partitioner.mjs';
import {GlobalBeliefPropagator, anchorPriority} from '../src/global_propagator.mjs';

const TWO_MODULE_BUNDLE = `
const sA = new Map();
function a1(u) {
  if (!u.token || !u.userId) throw new Error("Missing auth session token");
  sA.set(u.userId, u.token);
  return { userId: u.userId, token: u.token, role: u.role };
}
function a2(x) {
  const rec = a1(x);
  return sA.get(rec.userId) === rec.token;
}
function a3(x) {
  return a2(x) ? x.role : "guest";
}

const sB = [];
function b1(inv) {
  if (inv.subtotal < 0) throw new Error("Negative invoice subtotal");
  const total = inv.subtotal + inv.tax;
  sB.push(total);
  return { invoiceId: inv.invoiceId, subtotal: inv.subtotal, tax: inv.tax, total };
}
function b2(inv) {
  const r = b1(inv);
  return r.total > 0 ? r.invoiceId : null;
}
function b3() {
  return sB.reduce((acc, v) => acc + v, 0);
}

export { a3 as getAuthRole, b2 as submitInvoice, b3 as sumInvoices };
`;

const PROPAGATION_BUNDLE = `
function b2(s) {
  return s.modified_ ? s.copy_ : s.base_;
}
function a1(s, k, v) {
  if (!s.modified_) {
    s.copy_ = Object.assign({}, s.base_);
    s.modified_ = true;
  }
  s.copy_[k] = v;
  return b2(s);
}
function e0(base, fn) {
  const st = { base_: base, copy_: null, modified_: false, parent_: null };
  fn(st);
  return a1(st, "done", true);
}
function c3(x) {
  if (x.modified_ && x.parent_) {
    return x.copy_;
  }
  return x.base_;
}
export { e0 as produce, c3 as inspectState };
`;

test('LatentTypeRegistry clusters shared property shapes and supports monotonic naming', () => {
  const engine = new BundleContextEngine(TWO_MODULE_BUNDLE);
  const reg = new LatentTypeRegistry().extractFromEngine(engine);
  const stats = reg.stats();
  assert.ok(stats.total_types >= 2, `expected >=2 latent types, got ${stats.total_types}`);
  assert.ok(stats.shared_across_units >= 2, 'expected shared structs across units');

  const a1Id = engine.byName.get('a1')[0];
  const a1Types = reg.typesForUnit(a1Id);
  assert.ok(a1Types.length >= 1);
  const authType = a1Types[0];
  assert.ok(authType.fields.includes('token') && authType.fields.includes('userId'));
  assert.match(authType.ts_interface, /^interface LatentType_\d+ \{/);

  // Monotonic naming: name at 0.85 succeeds, lower confidence 0.5 rejected, higher 0.95 succeeds
  assert.equal(reg.nameType(authType.id, {name: 'AuthSession', summary: 'User auth session', confidence: 0.85}), true);
  assert.equal(reg.nameType(authType.id, {name: 'WeakGuess', confidence: 0.5}), false);
  assert.equal(reg.typesForUnit(a1Id)[0].display_name, 'AuthSession');
  assert.equal(reg.nameType(authType.id, {name: 'VerifiedAuthSession', confidence: 0.95}), true);
  assert.equal(reg.typesForUnit(a1Id)[0].display_name, 'VerifiedAuthSession');

  // Lateral neighbors exist for units sharing the same struct
  const neighbors = reg.lateralNeighbors(a1Id);
  assert.ok(neighbors.length >= 1, 'expected lateral neighbors sharing auth struct');
});

test('partitionBundle separates cohesive modules cleanly and supports Agentic Architect actions', async () => {
  const engine = new BundleContextEngine(TWO_MODULE_BUNDLE);
  const reg = new LatentTypeRegistry().extractFromEngine(engine);

  const part = await partitionBundle(engine, {typeRegistry: reg, resolution: 1.0});
  assert.equal(part.modules.length, 2, `expected 2 modules, got ${part.modules.length}`);
  assert.ok(part.modularity > 0.3, `expected strong modularity, got ${part.modularity}`);

  // Build exact ground-truth map (a* + sA -> auth.ts, b* + sB -> billing.ts)
  const truth = {};
  const pred = {};
  for (const u of engine.units.values()) {
    truth[u.id] = (u.name.startsWith('a') || u.name === 'sA') ? 'src/auth.ts' : 'src/billing.ts';
    pred[u.id] = part.unitToModule.get(u.id);
  }
  const metrics = evaluatePartitionMetrics(pred, truth);
  assert.equal(metrics.ari, 1.0);
  assert.equal(metrics.nmi, 1.0);
  assert.equal(metrics.v_measure, 1.0);

  // Test Agentic Architect rename + merge hook
  const refined = await partitionBundle(engine, {
    typeRegistry: reg,
    resolution: 1.0,
    architect: async ({modules}) => ({
      rename: {
        [modules[0].id]: {path: 'src/auth/session.ts', summary: 'Auth session store'},
        [modules[1].id]: {path: 'src/billing/invoice.ts', summary: 'Invoice math'},
      },
    }),
  });
  const paths = refined.modules.map(m => m.path).sort();
  assert.deepEqual(paths, ['src/auth/session.ts', 'src/billing/invoice.ts']);
  assert.equal(refined.architectActions.length, 2);
});

test('evaluatePartitionMetrics computes accurate partial clustering scores', () => {
  const truth = {u1: 'A', u2: 'A', u3: 'B', u4: 'B'};
  const perfect = evaluatePartitionMetrics({u1: '0', u2: '0', u3: '1', u4: '1'}, truth);
  assert.equal(perfect.ari, 1.0);
  assert.equal(perfect.v_measure, 1.0);

  const split = evaluatePartitionMetrics({u1: '0', u2: '1', u3: '2', u4: '2'}, truth);
  assert.equal(split.homogeneity, 1.0);
  assert.ok(split.completeness < 1.0 && split.completeness > 0.5);
  assert.ok(split.ari > 0 && split.ari < 1.0);
});

