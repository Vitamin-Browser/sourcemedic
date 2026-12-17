import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHITECT_SCHEMA_VERSION,
  ARCHITECT_RESPONSE_SCHEMA,
  applyPriorModulePlan,
  deriveBundleStem,
  sanitizeModulePath,
  rebalanceModuleGroups,
  buildArchitectMessages,
  runModuleArchitect,
} from '../src/module_architect.mjs';
import { dispatch } from '../src/ast_rpc_daemon.mjs';
import { MapService } from '../src/map_service.mjs';

test('deriveBundleStem and sanitizeModulePath produce clean .js paths without traversal', () => {
  assert.equal(deriveBundleStem('dist/s/player/1ba5f3ca/base.js'), 'player-base');
  assert.equal(deriveBundleStem('dist/assets/feed-grid.a1b2c3d4.js'), 'feed-grid');

  const used = new Set();
  const p1 = sanitizeModulePath('webpack:///../player/Controls.ts', { ext: '.js', usedPaths: used });
  const p2 = sanitizeModulePath('src/player/Controls.ts', { ext: '.js', usedPaths: used });
  assert.equal(p1, 'src/player/Controls.js');
  assert.equal(p2, 'src/player/Controls-2.js');

  const lib = sanitizeModulePath('node_modules/react/index.js', { ext: '.js', usedPaths: used });
  assert.equal(lib, 'src/vendor/react/index.js');
});

test('rebalanceModuleGroups splits oversized modules and merges tiny 1-function shards', () => {
  const units = new Map();
  const unitIds = [];
  for (let i = 0; i < 30; i++) {
    const id = `u_${i}`;
    unitIds.push(id);
    units.set(id, { id, name: `fn_${i}`, code: 'x'.repeat(1200), strings: [`topic_${i % 3}`] });
  }
  const tinyId = 'u_tiny';
  units.set(tinyId, { id: tinyId, name: 'tiny', code: 'function tiny(){return 1;}', strings: [] });
  const engine = { units, exports: new Map() };

  const balanced = rebalanceModuleGroups([
    { id: 'mod_0', path: 'src/big.js', unitIds, exports: [], strings: [], latentTypes: [] },
    { id: 'mod_1', path: 'src/tiny.js', unitIds: [tinyId], exports: [], strings: [], latentTypes: [] },
  ], engine, { maxUnitsPerModule: 12, maxCharsPerModule: 15000, minUnitsToKeep: 2, minCharsToKeep: 1400 });

  assert.ok(balanced.length >= 3, `expected big module to split into >= 3 chunks, got ${balanced.length}`);
  assert.ok(balanced.every((m) => m.unitIds.length <= 12), 'no module exceeds maxUnitsPerModule');
  const allUnits = balanced.flatMap((m) => m.unitIds);
  assert.ok(allUnits.includes(tinyId), 'tiny shard was merged rather than dropped');
});

test('runModuleArchitect renames, merges, and splits modules via mocked client', async () => {
  assert.equal(ARCHITECT_SCHEMA_VERSION, 'sourcemedic.architect.v1');
  assert.ok(ARCHITECT_RESPONSE_SCHEMA.properties.rename);

  const mods = [
    { id: 'mod_0', path: 'src/part-1.js', unitIds: ['u1', 'u2'], exports: ['playVideo'], strings: ['video-player', 'captions'], latentTypes: [], domTriggers: ['click on Play'] },
    { id: 'mod_1', path: 'src/part-2.js', unitIds: ['u3'], exports: [], strings: ['captions'], latentTypes: [], domTriggers: [] },
    { id: 'mod_2', path: 'src/part-3.js', unitIds: ['u4', 'u5'], exports: ['fetchFeed'], strings: ['innertube', 'recommendations'], latentTypes: [], domTriggers: [] },
  ];
  const msgs = buildArchitectMessages(mods, { filename: 'dist/base.js', pageUrl: 'https://www.youtube.com/' });
  assert.equal(msgs.length, 2);
  assert.match(msgs[1].content, /video-player/);

  const mockClient = {
    async generate() {
      return {
        text: JSON.stringify({
          rename: {
            mod_0: { path: 'src/player/playback-controls.js', summary: 'Controls video playback and captions.' },
            mod_2: { path: 'src/feed/recommendations-api.js', summary: 'Fetches homepage recommendations from Innertube.' },
          },
          merge: [['mod_0', 'mod_1']],
          split: [],
        }),
      };
    },
  };

  const out = await runModuleArchitect(mockClient, mods, { filename: 'dist/base.js' });
  assert.equal(out.applied, true);
  assert.equal(out.modules.length, 2);
  assert.equal(out.modules[0].path, 'src/player/playback-controls.js');
  assert.deepEqual(out.modules[0].unitIds, ['u1', 'u2', 'u3']);
  assert.equal(out.modules[1].path, 'src/feed/recommendations-api.js');
});

test('structural-skeleton RPC and MapService.skeletonAsset return clean multi-module skeleton immediately', async () => {
  const sampleBundle = `
    (function() {
      function a(x) { console.log("player-seek", "captions-track"); return b(x + 1); }
      function b(y) { console.log("player-volume", "captions-track"); return y * 2; }
      function c(z) { console.log("feed-card", "recommendations-grid"); return d(z); }
      function d(w) { console.log("feed-card", "recommendations-sort"); return w.filter(Boolean); }
      window.Player = { seek: a, volume: b };
      window.Feed = { render: c, filter: d };
    })();
  `;
  const skel = await dispatch('structural-skeleton', { code: sampleBundle, filename: 'dist/youtube/base.js' });
  assert.equal(skel.ok, true);
  assert.ok(Array.isArray(skel.modules) && skel.modules.length >= 1);
  for (const m of skel.modules) {
    assert.ok(m.path.startsWith('src/'), `module path starts with src/: ${m.path}`);
    assert.ok(m.path.endsWith('.js'), `module path keeps .js extension: ${m.path}`);
    assert.equal(m.status, 'skeleton');
    assert.ok(m.code.includes('[sourcemedic: skeleton'));
    assert.ok(Array.isArray(m.slots) && m.slots.length > 0);
  }

  const svc = new MapService({ mockMode: true });
  const httpSkel = await svc.skeletonAsset({ code: sampleBundle, filename: 'dist/youtube/base.js' });
  assert.equal(httpSkel.ok, true);
  assert.ok(httpSkel.modules.length >= 1);

  // Locking Phase-1 module_plan into Phase-2 mapAsset keeps the exact locked filenames (0% drift)
  // even if the cluster model proposes a different module_path, and accepts priority_module_id.
  const lockedPlan = httpSkel.modules.map((m, idx) => ({
    id: m.id,
    path: `src/locked/custom-slot-${idx}.js`,
    summary: `Locked module ${idx}`,
    unitIds: m.unitIds || [],
  }));
  const mockClusterClient = {
    async generate() {
      throw new Error('runModuleArchitect should NOT be called when locked module_plan is supplied');
    },
    async sampleJson() {
      return [{
        parsed: {
          module_path: 'src/drifted/should-be-ignored.js',
          summary: 'Attempted drift',
          units: {},
          bindings: {},
          prop_renames: {},
        },
        raw_text: '{}',
      }];
    },
  };
  const recoveringSvc = new MapService({ getClient: async () => mockClusterClient, mockMode: false });
  const mapped = await recoveringSvc.mapAsset({
    code: sampleBundle,
    filename: 'dist/youtube/base.js',
    cluster_mode: 'rename_manifest',
    module_plan: lockedPlan,
    priority_module_id: lockedPlan[0].id,
  });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.origin, 'recovered');
  assert.ok(Array.isArray(mapped.modules) && mapped.modules.length >= 1, 'recovered response includes split modules');
  const mappedPaths = mapped.modules.map((m) => m.virtualPath || m.path);
  for (const entry of lockedPlan) {
    assert.ok(mappedPaths.includes(entry.path), `locked path ${entry.path} preserved in Phase 2 (got ${mappedPaths.join(', ')})`);
  }
  assert.ok(!mappedPaths.includes('src/drifted/should-be-ignored.js'), 'cluster module_path did not drift locked path');

  // Carrying forward prior_module_plan across upstream deploys preserves filenames with 0 LLM tokens!
  const carried = applyPriorModulePlan(
    [{ id: 'mod_new_0', path: 'src/generic-0.js', unitIds: ['u_x'], exports: ['seek', 'volume'], strings: ['player-seek', 'captions-track'], clues: { endpoints: ['/api/player'] } }],
    [{ id: 'mod_old_0', path: 'src/player/controls.js', summary: 'Video controls', exports: ['seek', 'volume'], strings: ['player-seek'], clues: { endpoints: ['/api/player'] } }],
  );
  assert.equal(carried.matchedCount, 1);
  assert.equal(carried.unmatchedCount, 0);
  assert.equal(carried.modules[0].path, 'src/player/controls.js');

  const priorSkelPlan = httpSkel.modules.map((m, idx) => ({
    id: m.id,
    path: `src/deploy-stable/mod-${idx}.js`,
    summary: `Deploy stable ${idx}`,
    unitIds: m.unitIds || [],
    exports: m.exports || [],
    strings: m.strings || [],
    clues: m.clues || {},
  }));
  const noLlmClient = {
    async generate() {
      throw new Error('runModuleArchitect should NOT be called when 100% of modules carry forward from prior_module_plan');
    },
  };
  const carrySvc = new MapService({ getClient: async () => noLlmClient, mockMode: false });
  const carriedSkel = await carrySvc.skeletonAsset({
    code: sampleBundle,
    filename: 'dist/youtube/base.v2.js',
    prior_module_plan: priorSkelPlan,
  });
  assert.equal(carriedSkel.ok, true);
  assert.equal(carriedSkel.carried_forward, priorSkelPlan.length);
  assert.equal(carriedSkel.architect_applied, false);
  for (const entry of priorSkelPlan) {
    assert.ok(carriedSkel.modules.some((m) => m.path === entry.path), `carried path ${entry.path} kept across deploy`);
  }
});
