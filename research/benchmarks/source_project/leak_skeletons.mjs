/**
 * Authored-source skeletons for the prompt-leak check. String, template and
 * regular-expression literal contents are blanked: the compiler preserves them
 * verbatim, so sharing them with a prompt is not leakage. Comments, identifiers
 * and structure remain, and those are what a leaked authored body would carry.
 * Literals are found from the AST (not token labels), so template continuations
 * after `${...}` and JSX text are covered.
 *   node leak_skeletons.mjs CASES_JSONL  ->  {id: skeleton}
 */
import fs from 'node:fs';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
const traverse = traverseModule.default || traverseModule;
const [file] = process.argv.slice(2);
const out = {};
for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
  if (!line) continue;
  const c = JSON.parse(line), src = c.oracle.authoredSource, language = c.oracle.authoredLanguage ?? 'js';
  const spans = [];
  for (const text of [src, `(${src}\n)`]) {
    const offset = text === src ? 0 : 1;
    try {
      const ast = parse(text, {sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: true,
        plugins: ['typescript', 'decorators-legacy', ...(['jsx', 'tsx'].includes(language) ? ['jsx'] : [])]});
      traverse(ast, {
        StringLiteral(p) { spans.push([p.node.start - offset, p.node.end - offset, '""']); },
        DirectiveLiteral(p) { spans.push([p.node.start - offset, p.node.end - offset, '""']); },
        TemplateElement(p) { spans.push([p.node.start - offset, p.node.end - offset, '']); },
        RegExpLiteral(p) { spans.push([p.node.start - offset, p.node.end - offset, '/ /']); },
        JSXText(p) { spans.push([p.node.start - offset, p.node.end - offset, '']); },
      });
      break;
    } catch { spans.length = 0; }
  }
  let skeleton = '', at = 0;
  for (const [s, e, blank] of spans.sort((a, b) => a[0] - b[0])) { if (s < at) continue; skeleton += src.slice(at, s) + blank; at = e; }
  skeleton += src.slice(at);
  out[c.id] = skeleton;
}
process.stdout.write(JSON.stringify(out));
