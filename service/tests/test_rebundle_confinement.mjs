// Model-proposed virtual paths and imports must never reach outside the rebundle stage.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAndRebundleVirtualRepo } from '../src/rebundle_verifier.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemedic-rebundle-test-'));
try {
  const secret = path.join(root, 'host_secret.json');
  fs.writeFileSync(secret, '{"token":"TOPSECRET"}');

  const traversal = await writeAndRebundleVirtualRepo({ bundler: 'rollup_vite_dag', outDir: path.join(root, 'a', 'stage'),
    modules: [{ id: 'chunk_0', virtualPath: 'src/....//....//....//escaped.mjs', code: 'console.log(1)' },
      { id: 'chunk_1', virtualPath: '/abs/../../x', code: 'console.log(2)' }] });
  assert.equal(traversal.ok, true);
  for (const file of traversal.written_files) assert.ok(!file.split('/').includes('..'), file);
  assert.deepEqual(fs.readdirSync(path.join(root, 'a')), ['stage']);
  console.log('PASS virtual paths stay inside the stage');

  for (const bundler of ['rollup_vite_dag', 'webpack5']) {
    for (const spec of [secret, path.relative(path.join(root, bundler, 'src'), secret)]) {
      const leaked = await writeAndRebundleVirtualRepo({ bundler, outDir: path.join(root, bundler),
        modules: [{ id: '1', virtualPath: 'src/a.js', code: `const s = require(${JSON.stringify(spec)}); console.log(s);` }] });
      assert.equal(leaked.ok, false, `${bundler} ${spec}`);
      assert.match(leaked.error, /import_outside_stage/);
      assert.doesNotMatch(leaked.rebundled_code || '', /TOPSECRET/);
    }
  }
  console.log('PASS host files outside the stage are never bundled');

  const external = await writeAndRebundleVirtualRepo({ bundler: 'rollup_vite_dag', outDir: path.join(root, 'ext'),
    modules: [{ id: 'chunk_0', virtualPath: 'src/a.js', code: 'import x from "lodash"; console.log(x);' }] });
  assert.deepEqual(external.external_imports, ['lodash']);
  console.log('PASS bare imports stay external for the caller to reject');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
