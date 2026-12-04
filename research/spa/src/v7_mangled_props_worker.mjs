#!/usr/bin/env node
/**
 * Mangled-Properties (`--mangle-props` / Closure `_a`, `a_`, `$a`) & Runtime CSS-Module Map Compiler (v7).
 */

import fs from 'node:fs';
import * as esbuild from 'esbuild';
import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
import MagicString from 'magic-string';
import { minify as terserMinify } from 'terser';
import { extractJsBindings, RESERVED_AND_BUILTINS } from './ast_rename_engine.mjs';
import { alignBindingsFromSourceMap } from './sourcemap_binding_aligner.mjs';
import { buildDisplayContextPack } from './ui_context_pack.mjs';

const traverse = traverseMod.default || traverseMod;
const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait'],
};

const BUILTIN_PROPS = new Set([
  'constructor', 'prototype', 'length', 'value', 'name', 'type', 'target', 'style', 'className',
  'children', 'props', 'state', 'render', 'toString', 'valueOf', 'then', 'catch', 'finally',
  'push', 'pop', 'shift', 'unshift', 'map', 'filter', 'forEach', 'reduce', 'slice', 'splice',
  'indexOf', 'includes', 'keys', 'values', 'entries', 'size', 'get', 'set', 'has', 'delete',
  'clear', 'add', 'bind', 'call', 'apply', 'addEventListener', 'removeEventListener',
  'preventDefault', 'stopPropagation', 'querySelector', 'querySelectorAll', 'getElementById',
  'appendChild', 'removeChild', 'setAttribute', 'getAttribute', 'classList', 'textContent',
  'innerHTML', 'focus', 'blur', 'click', 'default', 'exports', 'module', 'data', 'error', 'status',
  'headers', 'body', 'json', 'text', 'id', 'key', 'ref', 'src', 'href', 'title', 'label', 'disabled',
  'checked', 'selected', 'hidden', 'width', 'height', 'top', 'left', 'right', 'bottom', 'color',
]);

function mangleInternalProps(cleanJs, styleIdx) {
  let ast;
  try { ast = parser.parse(cleanJs, PARSE_OPTS); } catch { return null; }

  const candProps = new Map();
  const bump = (nm, weight = 1) => {
    if (!nm || nm.length < 4 || nm.length > 36 || BUILTIN_PROPS.has(nm) || RESERVED_AND_BUILTINS.has(nm)) return;
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(nm)) return;
    candProps.set(nm, (candProps.get(nm) || 0) + weight);
  };

  traverse(ast, {
    ClassMethod(p) { if (!p.node.computed && t.isIdentifier(p.node.key)) bump(p.node.key.name, 2); },
    ClassProperty(p) { if (!p.node.computed && t.isIdentifier(p.node.key)) bump(p.node.key.name, 2); },
    ObjectProperty(p) {
      if (!p.node.computed && !p.node.shorthand && t.isIdentifier(p.node.key)) bump(p.node.key.name, 1);
    },
    MemberExpression(p) {
      if (!p.node.computed && t.isThisExpression(p.node.object) && t.isIdentifier(p.node.property)) {
        bump(p.node.property.name, 2);
      } else if (!p.node.computed && t.isIdentifier(p.node.property)) {
        // Count member reads so properties appearing in both ObjectProperty & MemberExpression rank highest!
        if (candProps.has(p.node.property.name)) bump(p.node.property.name, 1);
      }
    },
  });

  const chosen = [...candProps.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k)
    .slice(0, 16);
  if (chosen.length < 2) return null;

  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const origToMangled = new Map();
  const mangledToOrig = {};
  chosen.forEach((orig, idx) => {
    const ch = letters[idx % 26] + (idx >= 26 ? String(Math.floor(idx / 26)) : '');
    const mName = styleIdx % 3 === 0 ? `_${ch}` : (styleIdx % 3 === 1 ? `${ch}_` : `$${ch}`);
    origToMangled.set(orig, mName);
    mangledToOrig[mName] = orig;
  });

  const ms = new MagicString(cleanJs);
  const touched = new Set();
  const rep = (idNode) => {
    if (!idNode || !t.isIdentifier(idNode) || typeof idNode.start !== 'number') return;
    const mName = origToMangled.get(idNode.name);
    if (!mName || touched.has(idNode.start)) return;
    touched.add(idNode.start);
    ms.overwrite(idNode.start, idNode.end, mName);
  };
  traverse(ast, {
    MemberExpression(p) { if (!p.node.computed && t.isIdentifier(p.node.property)) rep(p.node.property); },
    ObjectProperty(p) { if (!p.node.computed && !p.node.shorthand && t.isIdentifier(p.node.key)) rep(p.node.key); },
    ClassMethod(p) { if (!p.node.computed && t.isIdentifier(p.node.key)) rep(p.node.key); },
    ClassProperty(p) { if (!p.node.computed && t.isIdentifier(p.node.key)) rep(p.node.key); },
  });
  return { code: ms.toString(), prop_renames: mangledToOrig };
}

const inPath = process.argv[2];
const outPath = process.argv[3];
const lines = fs.readFileSync(inPath, 'utf8').split('\n').filter((l) => l.trim());
const out = fs.createWriteStream(outPath, { encoding: 'utf8' });
let emitted = 0;

for (let i = 0; i < lines.length; i++) {
  try {
    const job = JSON.parse(lines[i]);
    const tr = esbuild.transformSync(job.source_code, {
      loader: 'tsx', format: 'esm', jsx: 'automatic', target: 'es2022', sourcefile: job.virtual_path,
    });
    const mp = mangleInternalProps(tr.code, i);
    if (!mp) continue;
    const min = await terserMinify(
      { [job.virtual_path]: mp.code },
      { module: true, compress: { passes: 2, dead_code: false, unused: false }, mangle: { toplevel: true }, sourceMap: { includeSources: true } },
    );
    if (!min.code || !min.map) continue;
    const aligned = alignBindingsFromSourceMap(min.code, min.map);
    if (!aligned || !aligned.ok) continue;
    const ext = extractJsBindings(aligned.normalized_code);
    if (!ext.ok) continue;
    const detectedProps = new Set((ext.mangled_props || []).map((p) => p.name));
    const gtProps = {};
    for (const [mk, orig] of Object.entries(mp.prop_renames)) {
      if (detectedProps.has(mk)) gtProps[mk] = orig;
    }
    if (Object.keys(gtProps).length < 2) continue;
    const gtB = aligned.gt_bindings || {};
    const invB = (aligned.bindings_inventory || []).filter((b) => Object.prototype.hasOwnProperty.call(gtB, b.key)).slice(0, 75);
    const keepB = new Set(invB.map((b) => b.key));
    const trimmedB = Object.fromEntries(Object.entries(gtB).filter(([k]) => keepB.has(k)));
    const invP = (ext.mangled_props || []).filter((p) => Object.prototype.hasOwnProperty.call(gtProps, p.name));
    out.write(JSON.stringify({
      id: job.id,
      repo: job.repo,
      split: job.split,
      virtual_path: job.virtual_path,
      normalized_code: aligned.normalized_code,
      ui_context: buildDisplayContextPack('', null, aligned.normalized_code),
      bindings_inventory: invB,
      mangled_props: invP,
      gt_bindings: trimmedB,
      gt_prop_renames: gtProps,
    }) + '\n');
    emitted++;
  } catch {}
}
out.end();
await new Promise((r) => out.on('finish', r));
process.stdout.write(JSON.stringify({ ok: true, jobs: lines.length, emitted }) + '\n');
