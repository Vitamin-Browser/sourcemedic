/**
 * Structure agreement of restored code (plan section 15.9): how close the control-flow and expression structure of a candidate is to a reference,
 * independent of identifier names, literal values, formatting, comments and TypeScript types.
 *
 * Profile: the multiset of "parentType>childType" pairs of the Babel AST, with
 *   - identifier names, literal values and every TypeScript type position erased (type annotations, type parameters, `declare`, interfaces, type aliases),
 *   - transparent wrappers removed (parenthesized expressions, `as`/`satisfies`/non-null assertions, export wrappers),
 *   - function bodies kept as they are: an if/else chain and a nested conditional expression have different profiles; so do `return (a, b)` and two statements.
 * Agreement: F1 of two profiles (multiset overlap), in [0, 1]; null when a side does not parse or is empty.
 *
 * `structureReport({candidate, authored, compiled, language})` gives {vsAuthored, vsCompiled}: a candidate that only renames the compiled code has vsCompiled near 1;
 * a restoration that recovers the authored structure has vsAuthored higher than vsCompiled. Supporting diagnostic and optional training signal; never a case-selection input.
 */
import {VISITOR_KEYS} from '@babel/types';
import {parseFor} from './restoration.mjs';

const TRANSPARENT = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TypeCastExpression', 'ExportNamedDeclaration', 'ExportDefaultDeclaration']);
const SKIP_KEYS = new Set(['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'superTypeParameters', 'superTypeArguments', 'implements', 'predicate', 'decorators', 'definite', 'optional']);
const SKIP_TYPES = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration', 'TSDeclareFunction', 'TSDeclareMethod', 'TSModuleDeclaration', 'TSEnumDeclaration', 'TSImportEqualsDeclaration', 'TSExportAssignment',
  'InterpreterDirective', 'Directive', 'DirectiveLiteral', 'EmptyStatement']);

function unwrap(node) {
  while (node && TRANSPARENT.has(node.type)) node = node.expression ?? node.declaration;
  return node;
}

function profile(code, language) {
  let ast;
  try { ast = parseFor(code, language); } catch { return null; }
  const counts = new Map();
  const visit = (raw, parentType) => {
    const node = unwrap(raw);
    if (!node || typeof node.type !== 'string' || SKIP_TYPES.has(node.type) || (node.type.startsWith('TS') && !TRANSPARENT.has(node.type))) return;
    if (parentType !== null) counts.set(parentType + '>' + node.type, (counts.get(parentType + '>' + node.type) ?? 0) + 1);
    for (const key of VISITOR_KEYS[node.type] ?? []) {
      if (SKIP_KEYS.has(key)) continue;
      const child = node[key];
      if (Array.isArray(child)) for (const item of child) visit(item, node.type);
      else if (child) visit(child, node.type);
    }
  };
  visit(ast.program, null);
  let total = 0;
  for (const v of counts.values()) total += v;
  return total ? {counts, total} : null;
}

function f1(a, b) {
  let overlap = 0;
  for (const [k, v] of a.counts) overlap += Math.min(v, b.counts.get(k) ?? 0);
  if (!overlap) return 0;
  const p = overlap / a.total, r = overlap / b.total;
  return 2 * p * r / (p + r);
}

export function structureAgreement(candidate, reference, {candidateLanguage = 'js', referenceLanguage = 'js'} = {}) {
  const a = profile(candidate, candidateLanguage), b = profile(reference, referenceLanguage);
  return a && b ? f1(a, b) : null;
}

export function structureReport({candidate, authored, compiled, language = 'js', authoredLanguage = language, compiledLanguage = 'js'}) {
  const round = v => (v === null ? null : Math.round(v * 10000) / 10000);
  return {
    vsAuthored: authored ? round(structureAgreement(candidate, authored, {candidateLanguage: language, referenceLanguage: authoredLanguage})) : null,
    vsCompiled: compiled ? round(structureAgreement(candidate, compiled, {candidateLanguage: language, referenceLanguage: compiledLanguage})) : null,
  };
}
