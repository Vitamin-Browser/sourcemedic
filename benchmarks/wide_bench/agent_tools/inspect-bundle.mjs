#!/usr/bin/env node
/**
 * inspect-bundle.mjs — Context-safe inspector for minified/obfuscated JS + index.html.
 * Usage:
 *   node tools/inspect-bundle.mjs <file.js> [--html index.html]
 *   node tools/inspect-bundle.mjs <file.js> --fn fnA,fnB
 *   node tools/inspect-bundle.mjs <file.js> --chunk 1/4 [--max-chars 6000]
 */
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const req = createRequire(new URL('../package.json', import.meta.url));
const resolveDep = (pkg) => {
  try { return req(pkg); } catch {
    return createRequire(new URL(process.cwd() + '/package.json', 'file:///'))(pkg);
  }
};

const { parse } = resolveDep('@babel/parser');
const traverseMod = resolveDep('@babel/traverse');
const generateMod = resolveDep('@babel/generator');
const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: true,
  plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'decorators-legacy'],
};

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    html: { type: 'string', default: '' },
    fn: { type: 'string', default: '' },
    chunk: { type: 'string', default: '' },
    'max-chars': { type: 'string', default: '6000' },
  },
});

const filePath = positionals[0];
if (!filePath) {
  console.error('Usage: node tools/inspect-bundle.mjs <file.js> [--html index.html] [--fn a,b] [--chunk 1/4]');
  process.exit(1);
}

const code = await fs.readFile(filePath, 'utf8');
const ast = parse(code, PARSE_OPTS);
const lines = code.split('\n');
const maxChars = Math.max(1000, Number(flags['max-chars']) || 6000);

function summarizeHtml(html) {
  if (!html) return null;
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
  const headings = [...html.matchAll(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/gi)]
    .map((m) => m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 12);
  const ids = [...new Set([...html.matchAll(/\bid=["']([^"']+)["']/gi)].map((m) => m[1]))].slice(0, 40);
  const controls = [...html.matchAll(/<(button|input|select|textarea|form)\b([^>]*)>([\s\S]*?)(?:<\/\1>)?/gi)]
    .map((m) => {
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      const id = attrs.match(/\bid=["']([^"']+)["']/i)?.[1] || '';
      const aria = attrs.match(/\baria-label=["']([^"']+)["']/i)?.[1] || '';
      const ph = attrs.match(/\bplaceholder=["']([^"']+)["']/i)?.[1] || '';
      const dt = attrs.match(/\bdata-test=["']([^"']+)["']/i)?.[1] || '';
      const text = (m[3] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
      return `${tag}${id ? '#' + id : ''}${dt ? `[data-test=${dt}]` : ''}${aria ? `(${aria})` : ''}${ph ? `[${ph}]` : ''}${text ? ` "${text}"` : ''}`;
    }).slice(0, 35);
  return { title, headings, ids, controls };
}

function collectFunctions() {
  const fns = [];
  let anonIdx = 0;
  traverse(ast, {
    'FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod'(p) {
      if (p.node.loc == null || p.node.end == null || p.node.start == null) return;
      let name = p.node.id?.name || (p.node.key?.name || p.node.key?.value) || '';
      if (!name && p.parentPath?.isVariableDeclarator() && p.parentPath.node.id?.name) name = p.parentPath.node.id.name;
      if (!name && p.parentPath?.isAssignmentExpression()) {
        const l = p.parentPath.node.left;
        if (l.type === 'Identifier') name = l.name;
        else if (l.type === 'MemberExpression' && l.property?.name) name = l.property.name;
      }
      if (!name) name = `<anon_${anonIdx++}>`;
      const size = p.node.end - p.node.start;
      // Skip tiny 1-line inline callbacks under 45 chars unless top-level
      if (size < 45 && !p.parentPath?.isProgram()) return;
      const calls = new Set();
      const strings = new Set();
      const props = new Set();
      p.traverse({
        CallExpression(cp) {
          const cal = cp.node.callee;
          if (cal.type === 'Identifier') calls.add(cal.name);
          else if (cal.type === 'MemberExpression' && cal.property?.name) calls.add(cal.property.name);
        },
        StringLiteral(sp) {
          if (sp.node.value.length >= 2 && sp.node.value.length <= 45) strings.add(sp.node.value);
        },
        MemberExpression(mp) {
          if (!mp.node.computed && mp.node.property?.type === 'Identifier') {
            props.add(mp.node.property.name);
          }
        },
      });
      const params = p.node.params.map((pr) => (pr.type === 'Identifier' ? pr.name : generate(pr).code));
      const locals = Object.keys(p.scope?.bindings || {}).filter((n) => !params.includes(n));
      fns.push({
        idx: fns.length,
        name,
        line: p.node.loc.start.line,
        endLine: p.node.loc.end.line,
        chars: size,
        params,
        locals: locals.slice(0, 20),
        calls: [...calls].slice(0, 12),
        props: [...props].slice(0, 12),
        strings: [...strings].slice(0, 8),
        node: p.node,
      });
    },
  });
  return fns;
}

const fns = collectFunctions();

if (flags.fn) {
  const wanted = new Set(flags.fn.split(',').map((s) => s.trim()).filter(Boolean));
  const picked = fns.filter((f) => wanted.has(f.name) || wanted.has(String(f.idx)));
  let out = '';
  for (const f of picked) {
    const snippet = generate(f.node, { compact: false, jsescOption: { minimal: true } }).code;
    const block = `// [${f.idx}] ${f.name} (L${f.line}-L${f.endLine}) params=[${f.params.join(',')}] locals=[${f.locals.join(',')}]\n${snippet}\n\n`;
    if (out.length + block.length > maxChars && out.length > 0) {
      out += `... (truncated remaining functions; query smaller batches)\n`;
      break;
    }
    out += block;
  }
  console.log(out || 'No matching functions found.');
  process.exit(0);
}

if (flags.chunk) {
  const [partStr, totalStr] = flags.chunk.split('/');
  const part = Math.max(1, Number(partStr) || 1);
  const total = Math.max(1, Number(totalStr) || 1);
  const per = Math.ceil(lines.length / total);
  const start = (part - 1) * per;
  const end = Math.min(lines.length, start + per);
  let text = lines.slice(start, end).map((ln, i) => `L${start + i + 1}: ${ln}`).join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars) + '\n... (chunk clipped; use higher --chunk denominator)';
  console.log(`=== Chunk ${part}/${total} (lines ${start + 1}-${end} of ${lines.length}) ===\n${text}`);
  process.exit(0);
}

// Default: compact summary + HTML context + function inventory
const htmlText = flags.html ? await fs.readFile(flags.html, 'utf8').catch(() => '') : '';
const obfHints = {
  hex_0x: (code.match(/_0x[0-9a-f]{4,}/gi) || []).length,
  cff_while_switch: /while\s*\(\s*(?:!!\s*\[\s*\]|true|1)\s*\)\s*\{?\s*switch\s*\(/i.test(code),
  webpack: /__webpack_require__|\.d\([a-zA-Z_$][\w$]*,\s*\{/.test(code),
  js_confuser: /&\s*8191\s*\)\s*>\s*88\s*\?\s*13\s*:\s*14/.test(code),
  swc_es5: /_class_call_check|_async_to_generator|_create_class|_sliced_to_array/.test(code),
};

let topBindings = [];
traverse(ast, {
  Program(p) {
    topBindings = Object.keys(p.scope?.bindings || {}).slice(0, 60);
    p.stop();
  },
});

console.log(JSON.stringify({
  file: filePath,
  bytes: code.length,
  lines: lines.length,
  obfuscation_hints: obfHints,
  html_context: summarizeHtml(htmlText),
  top_bindings: topBindings,
  functions_count: fns.length,
  functions: fns.slice(0, 80).map(({ node, ...rest }) => rest),
}, null, 2).slice(0, maxChars));
