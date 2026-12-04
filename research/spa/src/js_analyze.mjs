#!/usr/bin/env node
/**
 * Acorn-based JavaScript AST analyzer for web-deminify.
 * Reads JSON from stdin: { "scripts": ["...", ...] }
 * Outputs JSON to stdout with syntax validity, declared identifiers,
 * meaningful identifier ratio, semantic word tokens, and terser artifact counts.
 */

import * as acorn from 'acorn';
import fs from 'node:fs';

const LOOP_OK = new Set(['i', 'j', 'k', 'x', 'y', 'z', 'n', 'r', 'g', 'b', 'a', 't', 'e', 'd', 'w', 'h', 'p', 'v', 's', 'm']);
const MANGLED_RE = /^(?:[a-zA-Z]|_[a-zA-Z0-9]|[a-zA-Z][0-9]|__[a-z0-9])$/;

function splitSemanticWords(name) {
  if (!name || name.length < 2) return [];
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-]+/g, ' ')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w));
  return parts;
}

function collectPatternNames(node, out) {
  if (!node) return;
  switch (node.type) {
    case 'Identifier':
      out.push(node.name);
      break;
    case 'AssignmentPattern':
      collectPatternNames(node.left, out);
      break;
    case 'RestElement':
      collectPatternNames(node.argument, out);
      break;
    case 'ArrayPattern':
      for (const el of node.elements) collectPatternNames(el, out);
      break;
    case 'ObjectPattern':
      for (const prop of node.properties) {
        if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
        else collectPatternNames(prop.value, out);
      }
      break;
    default:
      break;
  }
}

function walk(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === 'string') walk(item, visitor);
      }
    } else if (val && typeof val.type === 'string') {
      walk(val, visitor);
    }
  }
}

function parseScript(code) {
  for (const sourceType of ['script', 'module']) {
    try {
      return {
        ok: true,
        ast: acorn.parse(code, {
          ecmaVersion: 'latest',
          sourceType,
          allowHashBang: true,
          allowReturnOutsideFunction: false,
        }),
        error: null,
      };
    } catch (err) {
      if (sourceType === 'module') {
        return { ok: false, ast: null, error: String(err.message || err) };
      }
    }
  }
  return { ok: false, ast: null, error: 'parse failed' };
}

function analyzeScripts(scripts) {
  let allOk = true;
  const errors = [];
  const declared = [];
  const loopDeclared = new Set();
  let terserVoid0 = 0;
  let terserBool = 0;
  let terserSeqChains = 0;

  for (let idx = 0; idx < scripts.length; idx++) {
    const code = String(scripts[idx] || '').trim();
    if (!code) continue;
    const res = parseScript(code);
    if (!res.ok) {
      allOk = false;
      errors.push(`script[${idx}]: ${res.error}`);
      continue;
    }

    walk(res.ast, (node) => {
      if (node.type === 'ForStatement' && node.init && node.init.type === 'VariableDeclaration') {
        for (const decl of node.init.declarations) {
          const names = [];
          collectPatternNames(decl.id, names);
          for (const nm of names) loopDeclared.add(nm);
        }
      }
      if (node.type === 'VariableDeclarator') {
        collectPatternNames(node.id, declared);
      } else if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
        if (node.id && node.id.name) declared.push(node.id.name);
        for (const p of node.params || []) collectPatternNames(p, declared);
      } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
        if (node.id && node.id.name) declared.push(node.id.name);
      } else if (node.type === 'CatchClause' && node.param) {
        collectPatternNames(node.param, declared);
      } else if (node.type === 'UnaryExpression') {
        if (node.operator === 'void' && node.argument && node.argument.type === 'Literal' && node.argument.value === 0) {
          terserVoid0 += 1;
        }
        if (node.operator === '!' && node.argument && node.argument.type === 'Literal' && (node.argument.value === 0 || node.argument.value === 1)) {
          terserBool += 1;
        }
      } else if (node.type === 'SequenceExpression' && Array.isArray(node.expressions) && node.expressions.length >= 3) {
        terserSeqChains += 1;
      }
    });
  }

  // Deduplicate identifiers while tracking how many are meaningful vs mangled
  const uniqueIds = [...new Set(declared)];
  let meaningful = 0;
  let counted = 0;
  let singleLetterBudget = 2; // allow up to 2 short loop/coord vars (i, j, e, x, y)
  const semanticWordSet = new Set();

  for (const id of uniqueIds) {
    if (id.startsWith('$') && id.length >= 2) {
      meaningful += 1;
      counted += 1;
      for (const w of splitSemanticWords(id.slice(1))) semanticWordSet.add(w);
      continue;
    }
    const isShortAllowed = (loopDeclared.has(id) || LOOP_OK.has(id)) && id.length === 1;
    if (isShortAllowed && singleLetterBudget > 0) {
      singleLetterBudget -= 1;
      continue;
    }
    counted += 1;
    if (!MANGLED_RE.test(id) && id.length >= 2) {
      meaningful += 1;
      for (const w of splitSemanticWords(id)) semanticWordSet.add(w);
    }
  }

  const meaningfulRatio = counted === 0 ? 1.0 : meaningful / counted;
  return {
    syntax_ok: allOk,
    errors,
    script_count: scripts.filter((s) => String(s || '').trim().length > 0).length,
    total_declared: declared.length,
    unique_declared: uniqueIds.length,
    counted_ids: counted,
    meaningful_ids: meaningful,
    meaningful_ratio: Number(meaningfulRatio.toFixed(4)),
    semantic_words: [...semanticWordSet].sort(),
    terser_artifacts: {
      void0: terserVoid0,
      bang_bool: terserBool,
      seq_chains: terserSeqChains,
      total: terserVoid0 + terserBool + terserSeqChains,
    },
  };
}

const raw = fs.readFileSync(0, 'utf8');
const payload = JSON.parse(raw || '{}');
const result = analyzeScripts(Array.isArray(payload.scripts) ? payload.scripts : []);
process.stdout.write(JSON.stringify(result));
