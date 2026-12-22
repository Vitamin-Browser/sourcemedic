// Held source regions: functions and classes whose text the program reads (`f.toString()`) are
// printed exactly as shipped while the code around them is normalized, and mapped onto themselves.
import * as t from '@babel/types';
import { decode, encode } from '@jridgewell/sourcemap-codec';
import { traverse, splitJsLines, toJsLines } from './parse.js';

/**
 * The functions and classes covering `regions` (`[start, end]` offsets), as
 * `{ node, declaration, text, loc, placeholder }`; null when one cannot be held: a region is
 * unbounded or not a whole function/class expression or declaration (a method, an exported
 * declaration), or a region lies outside every held node.
 */
export function holdRegions(ast, code, regions) {
  if (!Array.isArray(regions) || !regions.length) return null;
  if (regions.some((r) => !Array.isArray(r) || !Number.isFinite(r[0]) || !Number.isFinite(r[1]))) return null;
  const wanted = new Set(regions.map(([a, b]) => `${a}:${b}`));
  const held = [];
  let ok = true;
  const tag = Math.random().toString(36).slice(2, 8);
  traverse(ast, {
    noScope: true,
    'Function|Class'(p) {
      if (!wanted.has(`${p.node.start}:${p.node.end}`)) return;
      const declaration = p.isFunctionDeclaration() || p.isClassDeclaration();
      if (!(declaration || p.isFunctionExpression() || p.isArrowFunctionExpression() || p.isClassExpression())
          || (declaration && (p.parentPath.isExportNamedDeclaration() || p.parentPath.isExportDefaultDeclaration()))) {
        ok = false;
        p.stop();
        return;
      }
      held.push({ node: p.node, declaration, text: code.slice(p.node.start, p.node.end), loc: p.node.loc, placeholder: `__js_ast_held_${tag}_${held.length}__` });
      p.skip(); // a region inside it is held with it
    },
  });
  if (!ok) return null;
  // Every region must sit inside something held: one that matched no node would be reprinted.
  const covered = ([a, b]) => held.some((h) => h.node.start <= a && b <= h.node.end);
  return regions.every(covered) ? held : null;
}

/** Put a placeholder identifier where each held node is (wherever normalization moved it). */
export function placeHeld(ast, held) {
  const byNode = new Map(held.map((h) => [h.node, h]));
  let found = 0;
  traverse(ast, {
    noScope: true,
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

/**
 * Replace each placeholder in the printed code `gen` with its held text and, given `map`
 * (gen -> original), map the held text onto itself token by token. Null when a placeholder is missing.
 */
export function spliceHeld(gen, map, held) {
  const byName = new Map(held.map((h) => [h.placeholder, h]));
  const pattern = new RegExp(held.map((h) => h.placeholder).join('|'), 'g');
  const lines = splitJsLines(gen);
  const mappings = map ? toJsLines(decode(map.mappings), gen) : null;
  const outLines = []; // each with its terminator
  const outMappings = [];
  const tokens = (s) => [...s.matchAll(/[A-Za-z_$][\w$]*|\d+|\S/g)].map((m) => m.index);
  let seen = 0;
  for (let li = 0; li < lines.length; li++) {
    const [line, lineEnd] = lines[li];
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
      const textLines = splitJsLines(h.text);
      textLines.forEach(([tl], i) => {
        if (i > 0) {
          outLines.push(cur + textLines[i - 1][1]);
          outMappings.push(curSegs);
          cur = '';
          curSegs = [];
        }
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
    outLines.push(cur + lineEnd);
    outMappings.push(curSegs);
  }
  if (seen !== held.length) return null;
  const code = outLines.join('');
  if (!map) return { code, sourcemap: null };
  return { code, sourcemap: { ...map, mappings: encode(outMappings.map((sgs) => sgs.sort((a, b) => a[0] - b[0]))) } };
}
