#!/usr/bin/env node
/**
 * Acorn AST-based static JS chunker & top-level symbol inventory extractor.
 * Splits minified JS (including IIFE wrappers and Webpack module bundles) strictly at
 * valid AST statement boundaries into balanced ~2.5-5KB chunks for parallel de-minification.
 *
 * Stdin JSON:  { "code": "...", "max_chunk_chars": 4000 }
 * Stdout JSON: { "ok": true, "wrapper_prefix": "", "wrapper_suffix": "", "chunks": ["..."], "top_symbols": [...] }
 */

import * as acorn from 'acorn';
import fs from 'node:fs';

function parseAny(code) {
  for (const sourceType of ['script', 'module']) {
    try {
      return acorn.parse(code, { ecmaVersion: 'latest', sourceType, allowHashBang: true });
    } catch {}
  }
  return null;
}

function unwrapSingleIife(ast, code) {
  if (!ast || ast.body.length !== 1) return null;
  const stmt = ast.body[0];
  let expr = null;
  if (stmt.type === 'ExpressionStatement') {
    expr = stmt.expression;
    if (expr.type === 'UnaryExpression' && (expr.operator === '!' || expr.operator === 'void' || expr.operator === '+')) {
      expr = expr.argument;
    }
  }
  if (!expr || expr.type !== 'CallExpression' || expr.arguments.length !== 0) return null;
  const callee = expr.callee;
  if (!callee || (callee.type !== 'ArrowFunctionExpression' && callee.type !== 'FunctionExpression')) return null;
  if (!callee.body || callee.body.type !== 'BlockStatement' || callee.body.body.length < 2) return null;
  const block = callee.body;
  return {
    wrapper_prefix: code.slice(0, block.start + 1),
    wrapper_suffix: code.slice(block.end - 1),
    stmts: block.body,
  };
}

function collectDeclNames(node, out) {
  if (!node) return;
  if (node.type === 'Identifier') out.push(node.name);
  else if (node.type === 'AssignmentPattern') collectDeclNames(node.left, out);
  else if (node.type === 'RestElement') collectDeclNames(node.argument, out);
  else if (node.type === 'ArrayPattern') node.elements.forEach((e) => collectDeclNames(e, out));
  else if (node.type === 'ObjectPattern') {
    for (const p of node.properties) {
      if (p.type === 'RestElement') collectDeclNames(p.argument, out);
      else collectDeclNames(p.value, out);
    }
  }
}

function chunkJs(code, maxChunkChars = 4000) {
  const ast = parseAny(code);
  if (!ast) {
    return { ok: false, wrapper_prefix: '', wrapper_suffix: '', chunks: [code], top_symbols: [] };
  }

  let wrapper_prefix = '';
  let wrapper_suffix = '';
  let stmts = ast.body;

  const unwrapped = unwrapSingleIife(ast, code);
  if (unwrapped && code.length > maxChunkChars) {
    wrapper_prefix = unwrapped.wrapper_prefix;
    wrapper_suffix = unwrapped.wrapper_suffix;
    stmts = unwrapped.stmts;
  }

  // Extract top-level declared symbols + short context snippets for Global Symbol-Map planning
  const topSymbols = [];
  const seenSym = new Set();
  for (const st of stmts) {
    const names = [];
    if (st.type === 'FunctionDeclaration' && st.id?.name) names.push(st.id.name);
    else if (st.type === 'ClassDeclaration' && st.id?.name) names.push(st.id.name);
    else if (st.type === 'VariableDeclaration') {
      for (const d of st.declarations) collectDeclNames(d.id, names);
    }
    const snippet = code.slice(st.start, Math.min(st.end, st.start + 110)).replace(/\s+/g, ' ');
    for (const nm of names) {
      if (!seenSym.has(nm) && nm.length <= 4) {
        seenSym.add(nm);
        topSymbols.push({ name: nm, snippet });
      }
    }
  }

  // Group consecutive AST statements into balanced chunks <= maxChunkChars
  const chunks = [];
  let curStart = null;
  let curEnd = null;
  for (const st of stmts) {
    if (curStart === null) {
      curStart = st.start;
      curEnd = st.end;
      continue;
    }
    if (st.end - curStart > maxChunkChars && curEnd > curStart) {
      chunks.push(code.slice(curStart, curEnd));
      curStart = st.start;
      curEnd = st.end;
    } else {
      curEnd = st.end;
    }
  }
  if (curStart !== null && curEnd !== null) {
    chunks.push(code.slice(curStart, curEnd));
  }

  return {
    ok: true,
    wrapper_prefix,
    wrapper_suffix,
    chunks: chunks.length ? chunks : [code],
    top_symbols: topSymbols.slice(0, 60),
  };
}

const raw = fs.readFileSync(0, 'utf8');
const payload = JSON.parse(raw || '{}');
const res = chunkJs(String(payload.code || ''), Number(payload.max_chunk_chars) || 4000);
process.stdout.write(JSON.stringify(res));
