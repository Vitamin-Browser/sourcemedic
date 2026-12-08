// Deterministic, behaviour-preserving readability rewrites of shipped JavaScript, with an exact
// map back to the input: the `normalized` map origin when no model is configured.
import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import MagicString from 'magic-string';
import beautify from 'js-beautify';
import { decode, encode } from '@jridgewell/sourcemap-codec';
import { protectedRenameBindings } from './rename_hazards.mjs';

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

function parseJsSafe(code) {
  const opts = {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    errorRecovery: false,
    plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy'],
  };
  return parser.parse(code, opts);
}

/**
 * Stage 1: Deterministic structural JS normalization (100% behaviorally equivalent).
 * Expands !0 -> true, !1 -> false, void 0 -> undefined, obj["prop"] -> obj.prop,
 * statement-level `a && b()` -> `if (a) { b(); }`, `a ? b() : c()` -> `if (a) { b(); } else { c(); }`,
 * multi-declarator `var a = 1, b = 2;` splitting, 1e3 -> 1000, and comma sequences.
 * When `sourceMap: true`, emits an exact Stage-1 Source Map v3 for `@jridgewell/remapping` chaining!
 */
export function normalizeJs(code, { sourceMap = false, sourceFileName = 'original.min.js' } = {}) {
  if (!code || !code.trim()) return { ok: true, code: code || '', sourcemap: null };
  try {
    const ast = parseJsSafe(code);
    const unchanged = () => ({ ok: true, code, sourcemap: sourceMap
      ? new MagicString(code).generateMap({ source: sourceFileName, includeContent: true, hires: true }) : null });
    // Source text the program reads (a stringified function) is printed exactly as shipped; the
    // rest is normalized around it.
    const hazards = protectedRenameBindings(ast);
    const held = hazards.sourceSensitive ? holdRegions(ast, code, hazards.sourceRegions) : [];
    if (!held) return unchanged();
    const heldNodes = new Set(held.map((h) => h.node));
    traverse(ast, {
      enter(path) { if (heldNodes.has(path.node)) path.skip(); },
      UnaryExpression(path) {
        const { operator, argument } = path.node;
        if (operator === '!' && t.isNumericLiteral(argument)) {
          if (argument.value === 0) {
            path.replaceWith(t.booleanLiteral(true));
          } else if (argument.value === 1) {
            path.replaceWith(t.booleanLiteral(false));
          }
        } else if (operator === 'void' && t.isNumericLiteral(argument, { value: 0 })) {
          if (!path.scope.hasBinding('undefined')) {
            path.replaceWith(t.identifier('undefined'));
          }
        }
      },
      MemberExpression(path) {
        // `obj["foo"] -> obj.foo` when the key is an identifier name. Any IdentifierName is a valid
        // dotted property since ES5, reserved words included (`o.class`, `o.default`).
        if (path.node.computed && t.isStringLiteral(path.node.property)) {
          const prop = path.node.property.value;
          if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(prop)) {
            path.node.computed = false;
            path.node.property = t.identifier(prop);
          }
        }
      },
      VariableDeclaration(path) {
        // Split comma-chained `var a = 1, b = 2;` at block/program level (never inside `for (...)`!)
        if (
          path.node.declarations.length >= 2 &&
          (t.isBlockStatement(path.parent) || t.isProgram(path.parent) || t.isSwitchCase(path.parent))
        ) {
          path.replaceWithMultiple(
            path.node.declarations.map((d) => t.variableDeclaration(path.node.kind, [d])),
          );
        }
      },
      ExpressionStatement(path) {
        const inBlock = t.isBlockStatement(path.parent) || t.isProgram(path.parent) || t.isSwitchCase(path.parent);
        if (!inBlock) return;
        const expr = path.node.expression;
        if (t.isSequenceExpression(expr) && expr.expressions.length >= 2) {
          path.replaceWithMultiple(expr.expressions.map((e) => t.expressionStatement(e)));
        } else if (t.isLogicalExpression(expr) && expr.operator === '&&' && !t.isAssignmentExpression(expr.left)) {
          path.replaceWith(t.ifStatement(expr.left, t.blockStatement([t.expressionStatement(expr.right)])));
        } else if (t.isConditionalExpression(expr)) {
          path.replaceWith(
            t.ifStatement(
              expr.test,
              t.blockStatement([t.expressionStatement(expr.consequent)]),
              t.blockStatement([t.expressionStatement(expr.alternate)]),
            ),
          );
        }
      },
      ReturnStatement(path) {
        if (t.isSequenceExpression(path.node.argument)) {
          const exprs = path.node.argument.expressions;
          if (exprs.length >= 2 && (t.isBlockStatement(path.parent) || t.isSwitchCase(path.parent))) {
            const initStmts = exprs.slice(0, -1).map((e) => t.expressionStatement(e));
            const lastRet = t.returnStatement(exprs[exprs.length - 1]);
            path.replaceWithMultiple([...initStmts, lastRet]);
          }
        }
      },
      StringLiteral(path) {
        if (path.node.extra && typeof path.node.extra.raw === 'string' && /\\x[0-9a-f]{2}|\\u[0-9a-f]{4}/i.test(path.node.extra.raw)) {
          delete path.node.extra;
        }
      },
      NumericLiteral(path) {
        // Normalize hex (0x1a -> 26) and integer scientific notation (1e3 -> 1000)
        if (
          path.node.extra &&
          typeof path.node.extra.raw === 'string' &&
          (/^0x[0-9a-f]+$/i.test(path.node.extra.raw) || (/^\d+e\+?\d+$/i.test(path.node.extra.raw) && Number.isSafeInteger(path.node.value)))
        ) {
          delete path.node.extra;
        }
      },
    });
    if (held.length && !placeHeld(ast, held)) return unchanged();
    const genRes = generate(ast, {
      comments: true,
      compact: false,
      concise: false,
      retainLines: false,
      sourceMaps: Boolean(sourceMap),
      sourceFileName,
      jsescOption: { minimal: true },
    }, code);
    if (sourceMap && genRes.map) {
      // Keep Babel's exact line/column layout so Stage-1 Source Map v3 stays 100% coordinate-exact for chaining!
      if (!held.length) return { ok: true, code: genRes.code, sourcemap: genRes.map };
      const spliced = spliceHeld(genRes.code, genRes.map, held);
      return spliced ? { ok: true, ...spliced } : unchanged();
    }
    if (held.length) {
      const spliced = spliceHeld(beautify.js(genRes.code, { indent_size: 2, e4x: true, preserve_newlines: true, max_preserve_newlines: 2, end_with_newline: false }), null, held);
      return spliced ? { ok: true, code: spliced.code, sourcemap: null } : unchanged();
    }
    const pretty = beautify.js(genRes.code, {
      indent_size: 2,
      e4x: true,
      space_in_empty_paren: false,
      preserve_newlines: true,
      max_preserve_newlines: 2,
      end_with_newline: false,
    });
    return { ok: true, code: pretty, sourcemap: null };
  } catch (err) {
    try {
      return {
        ok: false,
        error: String(err.message || err).slice(0, 140),
        code: beautify.js(code, { indent_size: 2, preserve_newlines: true, max_preserve_newlines: 2 }),
        sourcemap: null,
      };
    } catch {
      return { ok: false, error: String(err.message || err).slice(0, 140), code, sourcemap: null };
    }
  }
}

// ---- observed source text ----------------------------------------------------------------------
// The functions and classes whose text the program reads, as `{node, text, placeholder}`; null when
// one cannot be held (a method, an exported declaration).
function holdRegions(ast, code, regions) {
  if (regions.some(([, end]) => end === Infinity)) return null;
  const wanted = new Set(regions.map(([a, b]) => `${a}:${b}`));
  const held = [];
  let ok = true;
  const tag = Math.random().toString(36).slice(2, 8);
  traverse(ast, {
    'Function|Class'(p) {
      if (!wanted.has(`${p.node.start}:${p.node.end}`)) return;
      const declaration = p.isFunctionDeclaration() || p.isClassDeclaration();
      if (!(declaration || p.isFunctionExpression() || p.isArrowFunctionExpression() || p.isClassExpression())
          || (declaration && (p.parentPath.isExportNamedDeclaration() || p.parentPath.isExportDefaultDeclaration()))) { ok = false; p.stop(); return; }
      held.push({ node: p.node, declaration, text: code.slice(p.node.start, p.node.end), loc: p.node.loc, placeholder: `__sm_held_${tag}_${held.length}__` });
      p.skip(); // a region inside it is held with it
    },
  });
  return ok ? held : null;
}

// Put a placeholder identifier where each held node is (wherever normalization moved it).
function placeHeld(ast, held) {
  const byNode = new Map(held.map((h) => [h.node, h]));
  let found = 0;
  traverse(ast, {
    enter(p) {
      const h = byNode.get(p.node);
      if (!h) return;
      const id = t.identifier(h.placeholder);
      id.loc = h.loc;
      // A declaration stands where a statement does.
      p.replaceWith(h.declaration ? t.expressionStatement(id) : id);
      p.skip();
      found++;
    },
  });
  return found === held.length;
}

// Replace each placeholder in `gen` with its held text, and (given `map`, gen -> original) map
// the held text to itself, token by token.
function spliceHeld(gen, map, held) {
  const byName = new Map(held.map((h) => [h.placeholder, h]));
  const pattern = new RegExp(held.map((h) => h.placeholder).join('|') + '', 'g');
  const lines = gen.split('\n');
  const mappings = map ? decode(map.mappings) : null;
  const outLines = [];
  const outMappings = [];
  const tokens = (s) => [...s.matchAll(/[A-Za-z_$][\w$]*|\d+|\S/g)].map((m) => m.index);
  let seen = 0;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const segs = mappings ? mappings[li] || [] : [];
    let cur = '';
    let curSegs = [];
    let col = 0;
    let shift = 0;
    const copy = (to) => {
      cur += line.slice(col, to);
      for (const sg of segs) if (sg[0] >= col && sg[0] < to) curSegs.push([sg[0] + shift, ...sg.slice(1)]);
    };
    pattern.lastIndex = 0;
    for (let m; (m = pattern.exec(line));) {
      const h = byName.get(m[0]);
      copy(m.index);
      let end = m.index + m[0].length;
      if (h.declaration && line[end] === ';') end++;
      const textLines = h.text.split('\n');
      textLines.forEach((tl, i) => {
        if (i > 0) { outLines.push(cur); outMappings.push(curSegs); cur = ''; curSegs = []; }
        const base = cur.length;
        const origCol = i === 0 ? h.loc.start.column : 0;
        for (const k of tokens(tl)) curSegs.push([base + k, 0, h.loc.start.line - 1 + i, origCol + k]);
        cur += tl;
      });
      col = end;
      shift = cur.length - col;
      seen++;
    }
    copy(line.length);
    outLines.push(cur);
    outMappings.push(curSegs);
  }
  if (seen !== held.length) return null;
  const code = outLines.join('\n');
  if (!map) return { code, sourcemap: null };
  return { code, sourcemap: { ...map, mappings: encode(outMappings.map((sgs) => sgs.sort((a, b) => a[0] - b[0]))) } };
}
