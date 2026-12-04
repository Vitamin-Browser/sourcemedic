/** Runtime-preserving source workspace for a complete deployed frontend tree.
 * Factory files are build-time source fragments. The original loader, closure,
 * entry points, chunk registration, asset paths, and execution order stay intact.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import * as t from '@babel/types';
import { createSemanticSourceView, compileSemanticSourceView } from './semantic_source_view.mjs';

const traverse = traverseModule.default || traverseModule;
const parserOptions = { sourceType: 'unambiguous', allowReturnOutsideFunction: false,
  plugins: ['jsx', 'classProperties', 'topLevelAwait', 'importAttributes'] };
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const require = createRequire(import.meta.url);

function safeRead(root, relative) {
  const resolved = within(root, relative);
  let current = path.resolve(root);
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('symlink_in_workspace');
  }
  return fs.readFileSync(resolved);
}

export function within(root, relative) {
  if (typeof relative !== 'string' || relative.includes('\\') || path.isAbsolute(relative)
      || relative.split('/').some(part => !part || part === '..' || part === '.')) {
    throw new Error('invalid_project_path');
  }
  const resolved = path.resolve(root, relative);
  if (!resolved.startsWith(path.resolve(root) + path.sep)) throw new Error('project_path_escape');
  return resolved;
}

function filesIn(root, prefix = '') {
  const output = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isSymbolicLink()) throw new Error('symlink_in_capture: ' + relative);
    if (entry.isDirectory()) output.push(...filesIn(root, relative));
    else if (entry.isFile()) output.push(relative);
    else throw new Error('unsupported_capture_entry: ' + relative);
  }
  return output.sort();
}

function propertyId(property) {
  if (property.computed || !('key' in property)) return null;
  if (t.isStringLiteral(property.key) || t.isNumericLiteral(property.key)) return String(property.key.value);
  return null;
}

function factoryKind(property) {
  if (t.isObjectMethod(property) && property.kind === 'method') return 'ObjectMethod';
  if (t.isObjectProperty(property) && (t.isFunctionExpression(property.value) || t.isArrowFunctionExpression(property.value))) {
    return property.value.type;
  }
  return null;
}

export function findFactoryMaps(code) {
  const ast = parse(code, parserOptions);
  const factories = [];
  traverse(ast, {
    ObjectExpression(p) {
      const properties = p.node.properties;
      const numeric = properties.filter(property => propertyId(property) !== null && factoryKind(property));
      // These are candidate factory maps. Extraction makes no semantic edits and
      // does not claim that every map is an independently authored source module.
      const ids = numeric.map(propertyId);
      const webpackLike = ids.every(id => /^\d+$/.test(id) || id.includes('/') || id.endsWith('.js'));
      const inChunk = p.parentPath.isArrayExpression() && p.parentPath.parentPath?.isCallExpression();
      if (!numeric.length || numeric.length !== properties.length || !webpackLike
          || (numeric.length < 2 && !inChunk)) return;
      for (const property of numeric) {
        factories.push({ id: propertyId(property), start: property.start, end: property.end,
          kind: factoryKind(property), source: code.slice(property.start, property.end) });
      }
      p.skip(); // Never create overlapping fragments from a nested module table.
    },
  });
  return factories;
}

export function exportSpaWorkspace({ captureDir, projectDir, maxJavaScriptBytes = 32 * 1024 * 1024 }) {
  const capture = path.resolve(captureDir), project = path.resolve(projectDir);
  if (capture === project || project.startsWith(capture + path.sep) || capture.startsWith(project + path.sep)) {
    throw new Error('capture_and_project_must_be_disjoint');
  }
  if (fs.existsSync(project) && fs.readdirSync(project).length) throw new Error('project_directory_not_empty');
  const inputs = filesIn(capture);
  const javascriptBytes = inputs.filter(name => /\.(?:m?js|cjs)$/.test(name))
    .reduce((sum, name) => sum + fs.statSync(within(capture, name)).size, 0);
  if (javascriptBytes > maxJavaScriptBytes) throw new Error('capture_exceeds_javascript_budget');
  fs.mkdirSync(project, { recursive: true });
  const manifest = { schema: 'sourcemedic.spa-workspace.v1', recovered: false,
    representation: 'Original deployment runtime with editable factory and chunk sources',
    sourceMapsUsed: false, javaScriptBytes: javascriptBytes, files: [], limitations: [
      'No original TypeScript, comments, or architecture is inferred by packaging alone.',
      'Factory fragments are reinserted into their original lexical closures at build time.',
      'Build success is not a behavior or semantic-quality certificate.',
      'Backend implementations are outside the frontend capture.',
    ] };
  const put = (relative, value) => {
    const target = within(project, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, value);
  };
  for (const relative of inputs) {
    if (relative.endsWith('.map')) continue; // Evaluator-only labels are never copied into recovery input.
    if (relative.split('/').some(part => part.startsWith('.'))) throw new Error('hidden_capture_file: ' + relative);
    const bytes = fs.readFileSync(within(capture, relative));
    const entry = { output: relative, inputSha256: sha(bytes), bytes: bytes.length };
    if (/\.(?:m?js|cjs)$/.test(relative)) {
      const code = bytes.toString('utf8');
      let factories;
      try { factories = findFactoryMaps(code); }
      catch (error) { throw new Error('capture_javascript_parse_error: ' + relative + ': ' + error.message); }
      entry.fragments = [];
      let template = code;
      for (const fragment of [...factories].reverse()) {
        const token = '/*__SOURCEMEDIC_FACTORY_' + sha(relative + ':' + fragment.start).slice(0, 24) + '__*/';
        if (code.includes(token)) throw new Error('fragment_marker_collision');
        const source = 'src/factories/' + sha(relative).slice(0, 12) + '/' +
          fragment.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) + '_' + fragment.start + '.js';
        put(source, 'export default {\n' + fragment.source + '\n};\n');
        template = template.slice(0, fragment.start) + token + template.slice(fragment.end);
        entry.fragments.unshift({ id: fragment.id, kind: fragment.kind, source, token });
      }
      entry.source = (factories.length ? 'src/runtime/' : 'src/chunks/') + relative + (factories.length ? '.template' : '');
      put(entry.source, template);
      entry.mode = factories.length ? 'factory-template' : 'whole-chunk';
    } else {
      entry.source = 'assets/' + relative;
      entry.mode = 'asset';
      put(entry.source, bytes);
    }
    manifest.files.push(entry);
  }
  put('recovery.json', JSON.stringify(manifest, null, 2));
  put('scripts/build.mjs', fs.readFileSync(fileURLToPath(import.meta.url)));
  put('scripts/semantic_source_view.mjs', fs.readFileSync(new URL('./semantic_source_view.mjs', import.meta.url)));
  put('package.json', JSON.stringify({ name: 'recovered-frontend', version: '0.0.0', private: true, type: 'module',
    scripts: { build: 'node scripts/build.mjs --build .' },
    devDependencies: Object.fromEntries(['@babel/parser', '@babel/traverse', '@babel/types', '@babel/generator', 'magic-string']
      .map(name => [name, require(name + '/package.json').version])) }, null, 2));
  return manifest;
}

export function buildSpaWorkspace(projectDir) {
  const root = path.resolve(projectDir);
  const manifest = JSON.parse(safeRead(root, 'recovery.json').toString('utf8'));
  if (manifest.schema !== 'sourcemedic.spa-workspace.v1' || !Array.isArray(manifest.files)) throw new Error('invalid_workspace_manifest');
  const dist = path.join(root, 'dist');
  if (fs.existsSync(dist)) fs.rmSync(dist, { recursive: true });
  fs.mkdirSync(dist);
  const outputs = new Set();
  for (const entry of manifest.files) {
    if (outputs.has(entry.output)) throw new Error('duplicate_output_path');
    outputs.add(entry.output);
    let bytes = safeRead(root, entry.source);
    if (entry.mode === 'semantic-chunk') {
      const original=safeRead(root,entry.semanticView.original).toString('utf8');
      if(sha(original)!==entry.semanticView.originalSha256)throw new Error('semantic_compiler_input_changed');
      const aliases=JSON.parse(safeRead(root,entry.semanticView.aliases).toString('utf8'));
      if(sha(JSON.stringify(aliases))!==entry.semanticView.aliasesSha256)throw new Error('semantic_alias_map_changed');
      bytes=Buffer.from(compileSemanticSourceView(original,bytes.toString('utf8'),aliases,{allowEdits:true}).code);
    } else if (entry.mode === 'initializer-template') {
      let code=bytes.toString('utf8');const imports=[];
      for(const fragment of entry.fragments){
        const source=safeRead(root,fragment.source).toString('utf8');
        const ast=parse(source,parserOptions),body=ast.program.body;
        const exported=body.filter(node=>!t.isImportDeclaration(node));
        if(exported.length!==1||!t.isExportDefaultDeclaration(exported[0])||exported[0].declaration.type!==fragment.kind)
          throw new Error('invalid_initializer_fragment: '+fragment.source);
        const node=exported[0].declaration;
        if((node.id?.name||null)!==fragment.functionName)throw new Error('initializer_function_name_changed');
        if(code.split(fragment.token).length!==2)throw new Error('missing_or_duplicate_initializer_marker');
        code=code.replace(fragment.token,()=>source.slice(node.start,node.end));
        for(const statement of body.filter(node=>t.isImportDeclaration(node))){
          const output=resolveSourceImport(manifest,fragment.source,entry.output,statement.source.value);
          imports.push(source.slice(statement.start,statement.source.start)+JSON.stringify(output)+source.slice(statement.source.end,statement.end));
        }
      }
      code=[...new Set(imports)].join('\n')+(imports.length?'\n':'')+code;
      parse(code,parserOptions);bytes=Buffer.from(code);
    } else if(entry.mode==='source-module'){
      let code=bytes.toString('utf8');const ast=parse(code,parserOptions),edits=[];
      for(const statement of ast.program.body)if(statement.source){
        const output=resolveSourceImport(manifest,entry.source,entry.output,statement.source.value);
        edits.push({start:statement.source.start,end:statement.source.end,value:JSON.stringify(output)});
      }
      for(const edit of edits.reverse())code=code.slice(0,edit.start)+edit.value+code.slice(edit.end);
      bytes=Buffer.from(code);
    } else if (entry.mode === 'factory-template') {
      let code = bytes.toString('utf8');
      for (const fragment of entry.fragments) {
        const source = safeRead(root, fragment.source).toString('utf8');
        const ast = parse(source, parserOptions);
        const statements = ast.program.body;
        const node = statements[0];
        if (statements.length !== 1 || !t.isExportDefaultDeclaration(node) || !t.isObjectExpression(node.declaration)
            || node.declaration.properties.length !== 1) throw new Error('invalid_factory_fragment: ' + fragment.source);
        const property = node.declaration.properties[0];
        if (propertyId(property) !== fragment.id || factoryKind(property) !== fragment.kind) {
          throw new Error('factory_abi_changed: ' + fragment.source);
        }
        if (code.split(fragment.token).length !== 2) throw new Error('missing_or_duplicate_fragment_marker');
        code = code.replace(fragment.token, () => source.slice(property.start, property.end));
      }
      if (/\/\*__SOURCEMEDIC_FACTORY_[a-f0-9]+__\*\//.test(code)) throw new Error('unresolved_factory_fragment');
      parse(code, parserOptions);
      bytes = Buffer.from(code);
    } else if (entry.mode === 'whole-chunk') parse(bytes.toString('utf8'), parserOptions);
    else if (entry.mode !== 'asset') throw new Error('unknown_workspace_file_mode');
    const target = within(dist, entry.output);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
  return { built: true, behaviorVerified: false, files: outputs.size, dist };
}

function resolveSourceImport(manifest,sourceFile,outputFile,specifier){
  if(!specifier.startsWith('.'))throw new Error('workspace_module_requires_relative_import: '+specifier);
  const resolved=path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile),specifier));
  const target=manifest.files.find(file=>file.source===resolved);
  if(!target||!['source-module','whole-chunk'].includes(target.mode))throw new Error('workspace_import_target_missing: '+resolved);
  const relative=path.posix.relative(path.posix.dirname(outputFile),target.output);
  return relative.startsWith('.')?relative:'./'+relative;
}

/** Recover a component initializer into an editable file while retaining its
 * captured module context. The builder parses this fragment; it never imports it.
 */
export function extractChunkInitializer(projectDir,outputFile,bindingName,sourceFile){
  const root=path.resolve(projectDir),manifest=JSON.parse(safeRead(root,'recovery.json').toString('utf8'));
  const entry=manifest.files.find(file=>file.output===outputFile);
  if(!entry||entry.mode!=='whole-chunk')throw new Error('initializer_extraction_requires_whole_chunk');
  buildSpaWorkspace(root);
  const code=safeRead(path.join(root,'dist'),outputFile).toString('utf8'),ast=parse(code,parserOptions);
  if(ast.program.sourceType!=='module')throw new Error('initializer_extraction_requires_esm');
  let initializer;
  traverse(ast,{VariableDeclarator(p){
    if(p.scope.path.isProgram()&&t.isIdentifier(p.node.id,{name:bindingName})&&
       (t.isFunctionExpression(p.node.init)||t.isArrowFunctionExpression(p.node.init)||t.isClassExpression(p.node.init)))initializer=p.node.init;
  }});
  if(!initializer)throw new Error('initializer_not_found');
  const token='/*__SOURCEMEDIC_INITIALIZER_'+sha(outputFile+':'+bindingName).slice(0,24)+'__*/';
  if(code.includes(token))throw new Error('initializer_marker_collision');
  const template=code.slice(0,initializer.start)+token+code.slice(initializer.end);
  const put=(relative,value)=>{const target=within(root,relative);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,value)};
  put(sourceFile,'// Recovered initializer; surrounding module bindings are supplied at build time.\nexport default '+code.slice(initializer.start,initializer.end)+';\n');
  const old=entry.source;entry.source='src/runtime/'+outputFile+'.template';entry.mode='initializer-template';
  entry.fragments=[{source:sourceFile,token,kind:initializer.type,functionName:initializer.id?.name||null,bindingName}];
  put(entry.source,template);put('recovery.json',JSON.stringify(manifest,null,2));
  put('scripts/build.mjs',fs.readFileSync(fileURLToPath(import.meta.url)));
  if(old!==entry.source)fs.rmSync(within(root,old));
  return{source:sourceFile,moduleContext:entry.source,bindingName};
}

export function addWorkspaceSourceModule(projectDir,{source,output,code}){
 const root=path.resolve(projectDir),manifest=JSON.parse(safeRead(root,'recovery.json').toString('utf8'));
 within(root,source);within(path.join(root,'dist'),output);parse(code,parserOptions);
 if(manifest.files.some(file=>file.source===source||file.output===output))throw new Error('duplicate_workspace_module');
 const target=within(root,source);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,code);
 manifest.files.push({source,output,mode:'source-module',authoredFeatureModule:true,bytes:Buffer.byteLength(code),inputSha256:null});
 fs.writeFileSync(within(root,'recovery.json'),JSON.stringify(manifest,null,2));
 fs.writeFileSync(within(root,'scripts/build.mjs'),fs.readFileSync(fileURLToPath(import.meta.url)));
 return{source,output};
}

export function setChunkSemanticView(projectDir,outputFile,bindingMap){
  const root=path.resolve(projectDir);
  const manifest=JSON.parse(safeRead(root,'recovery.json').toString('utf8'));
  const entry=manifest.files.find(file=>file.output===outputFile);
  if(!entry||!['factory-template','whole-chunk'].includes(entry.mode))throw new Error('unsupported_semantic_view_target');
  buildSpaWorkspace(root);
  const original=safeRead(path.join(root,'dist'),outputFile).toString('utf8');
  const view=createSemanticSourceView(original,bindingMap);
  const identity=sha(outputFile).slice(0,20);
  const originalPath='compiler/originals/'+identity+'.js',aliasesPath='compiler/aliases/'+identity+'.json';
  const source='src/semantic/'+outputFile;
  const put=(relative,value)=>{const target=within(root,relative);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,value)};
  put(originalPath,original);put(aliasesPath,JSON.stringify(view.aliases));put(source,view.code);
  const oldSources=[entry.source,...(entry.fragments||[]).map(fragment=>fragment.source)];
  entry.mode='semantic-chunk';entry.source=source;
  entry.semanticView={original:originalPath,aliases:aliasesPath,...view.certificate};
  delete entry.fragments;
  manifest.semanticViews=(manifest.semanticViews||0)+1;
  manifest.semanticRecoveryComplete=false;
  put('recovery.json',JSON.stringify(manifest,null,2));
  put('scripts/build.mjs',fs.readFileSync(fileURLToPath(import.meta.url)));
  put('scripts/semantic_source_view.mjs',fs.readFileSync(new URL('./semantic_source_view.mjs',import.meta.url)));
  const pkg=JSON.parse(safeRead(root,'package.json').toString('utf8'));
  for(const name of ['@babel/generator','magic-string'])pkg.devDependencies[name]=require(name+'/package.json').version;
  put('package.json',JSON.stringify(pkg,null,2));
  for(const relative of oldSources)fs.rmSync(within(root,relative));
  return{source,aliases:view.aliases.length,certificate:view.certificate};
}

/** Install recovered code while retaining the complete original loader/chunk.
 * Repartitioning authored modules is a separate, unverified recovery task.
 */
export function setChunkRecoveredCode(projectDir, outputFile, code, evidence = {}) {
  const root=path.resolve(projectDir);
  const manifest=JSON.parse(safeRead(root,'recovery.json').toString('utf8'));
  const entry=manifest.files.find(file=>file.output===outputFile);
  if(!entry||!['factory-template','whole-chunk'].includes(entry.mode))throw new Error('unsupported_recovered_chunk_target');
  parse(code,parserOptions);
  const oldSources=[entry.source,...(entry.fragments||[]).map(fragment=>fragment.source)];
  entry.source='src/chunks/'+outputFile;
  fs.mkdirSync(path.dirname(within(root,entry.source)),{recursive:true});
  fs.writeFileSync(within(root,entry.source),code);
  entry.mode='whole-chunk';delete entry.fragments;
  (entry.recoveryPasses||=[]).push({...evidence,outputSha256:sha(code),behaviorVerified:false});
  manifest.recovered=false;
  fs.writeFileSync(within(root,'recovery.json'),JSON.stringify(manifest,null,2));
  for(const old of oldSources)if(old!==entry.source)fs.rmSync(within(root,old));
  return{source:entry.source,outputSha256:sha(code)};
}

if (process.argv[2] === '--build') console.log(JSON.stringify(buildSpaWorkspace(process.argv[3] || '.')));
