import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { exportSpaWorkspace, buildSpaWorkspace } from '../src/spa_workspace.mjs';
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import { applyScopedRenames } from '../../../service/src/structural_rename.mjs';
const traverse = traverseModule.default || traverseModule;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemedic-spa-workspace-'));
try {
  const capture = path.join(root, 'capture'), project = path.join(root, 'project');
  fs.mkdirSync(path.join(capture, 'chunks'), { recursive: true });
  // Entry module is not the last key. Modules form a cycle, capture an outer
  // value, call runtime helpers, and choose a dependency ID dynamically.
  const code = `(function(){
    const outer=7, cache={};
    const modules={
      99(m,e,r){e.value='unused'},
      1(m,e,r){e.label='alpha';const other=r(2);e.read=()=>e.label+':'+other.label+':'+outer},
      2(m,e,r){const other=r(1);r.d(e,{label:()=> 'beta',first:()=>other.label})},
      3(m,e,r){const id=1;m.exports=r(id)}
    };
    function r(id){if(cache[id])return cache[id].exports;if(!modules[id])throw Error('missing '+id);
      const m=cache[id]={exports:{}};modules[id](m,m.exports,r);return m.exports}
    r.d=(object,values)=>{for(const key of Object.keys(values))Object.defineProperty(object,key,{get:values[key]})};
    globalThis.result=[r(3).read(),r(2).first];
    const queue=globalThis.webpackChunkFixture=[];
    queue.push=(payload)=>{Object.assign(modules,payload[1]);globalThis.lazyResult=r(9).value};
  })();`;
  const lazy = `(globalThis.webpackChunkFixture).push([[9],{9(m,e,r){e.value=r(1).read()+':lazy'}}]);`;
  fs.writeFileSync(path.join(capture, 'app.js'), code);
  fs.writeFileSync(path.join(capture, 'chunks/lazy.js'), lazy);
  fs.writeFileSync(path.join(capture, 'index.html'), '<script src="app.js"></script>');
  fs.writeFileSync(path.join(capture, 'style.css'), 'body{color:red}');
  fs.writeFileSync(path.join(capture, 'kernel.wasm'), Buffer.from([0,97,115,109,1,0,0,0]));
  fs.writeFileSync(path.join(capture, 'oracle.js.map'), '{"sourcesContent":["secret evaluator labels"]}');
  const manifest = exportSpaWorkspace({ captureDir: capture, projectDir: project });
  assert.equal(manifest.recovered, false, 'Packaging alone must never claim semantic recovery');
  assert.equal(manifest.files.find(f => f.output === 'app.js').fragments.length, 4);
  assert.equal(manifest.files.find(f => f.output === 'chunks/lazy.js').fragments.length, 1);
  buildSpaWorkspace(project);
  for (const file of manifest.files) assert.deepEqual(fs.readFileSync(path.join(project, 'dist', file.output)),
    fs.readFileSync(path.join(capture, file.output)), 'Unedited recovery must reproduce every deployed byte');
  assert.equal(fs.existsSync(path.join(project, 'dist/oracle.js.map')), false);

  const run = directory => {
    const context = vm.createContext({});
    for (const file of ['app.js', 'chunks/lazy.js']) vm.runInContext(fs.readFileSync(path.join(directory, file), 'utf8'), context, { timeout: 500 });
    return JSON.parse(JSON.stringify({ result: context.result, lazy: context.lazyResult }));
  };
  const before = run(capture);
  assert.deepEqual(before, { result: ['alpha:beta:7', 'alpha'], lazy: 'alpha:beta:7:lazy' });
  assert.deepEqual(run(path.join(project, 'dist')), before);

  // Actually edit factory sources with the production renamer: every binding gets a new name.
  for (const file of manifest.files) for (const fragment of file.fragments || []) {
    const filename = path.join(project, fragment.source);
    const original = fs.readFileSync(filename, 'utf8');
    const proposals = [];
    traverse(parse(original, { sourceType: 'unambiguous', errorRecovery: true }), { Scopable(p) {
      for (const [name, binding] of Object.entries(p.scope.bindings)) {
        if (binding.scope === p.scope && !proposals.some((x) => x.anchor === binding.identifier.start)) {
          proposals.push({ key: String(proposals.length), from: name, to: 'recoveredValue' + proposals.length, anchor: binding.identifier.start });
        }
      }
    } });
    const result = applyScopedRenames(original, proposals);
    assert.equal(result.ok, true);
    assert.ok(Object.keys(result.applied).length > 0 && result.code !== original, 'bindings were renamed');
    fs.writeFileSync(filename, result.code);
  }
  buildSpaWorkspace(project);
  assert.deepEqual(run(path.join(project, 'dist')), before, 'Cycles, closures, runtime helpers and lazy registration must survive renaming');

  // Source fragments are parsed, never imported or executed by the builder.
  const fragment = manifest.files[0].fragments[0];
  const filename = path.join(project, fragment.source);
  const valid = fs.readFileSync(filename, 'utf8');
  fs.writeFileSync(filename, valid + '\nthrow new Error("must never execute on host");');
  assert.throws(() => buildSpaWorkspace(project), /invalid_factory_fragment/);
  fs.writeFileSync(filename, valid);
  fs.rmSync(filename); fs.symlinkSync(path.join(capture, 'app.js'), filename);
  assert.throws(() => buildSpaWorkspace(project), /symlink_in_workspace/);
  assert.throws(() => exportSpaWorkspace({ captureDir: capture, projectDir: path.join(root, 'budget'), maxJavaScriptBytes: 1 }), /budget/);
  assert.throws(() => exportSpaWorkspace({ captureDir: capture, projectDir: path.join(capture, 'nested') }), /disjoint/);
  console.log('PASS byte-faithful deployment, edited factories, cycles, dynamic requires, captured bindings, lazy chunks, assets, and builder boundaries');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
