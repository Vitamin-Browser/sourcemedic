import assert from 'node:assert/strict';
import {genericPlaceholderRate, nameAgreement} from '../benchmarks/source_project/restoration.mjs';
import {extractCallerContext} from '../benchmarks/source_project/caller_context.mjs';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };

test('D1: genericPlaceholderRate distinguishes domain names from vague placeholder names', () => {
  const vague = genericPlaceholderRate('function process(data, item) { const result = data.map(val => item + val); return result; }');
  const domain = genericPlaceholderRate('function formatInvoiceTotal(invoice, taxRate) { const subtotal = invoice.lines.reduce((sum, line) => sum + line.cents, 0); return subtotal * taxRate; }');
  assert.ok(vague >= 0.75);
  assert.ok(domain <= 0.1);
  const agg = nameAgreement('function process(data) { return data; }', 'function parseInvoice(invoice) { return invoice; }');
  assert.equal(typeof agg.genericRate, 'number');
  assert.ok(agg.genericRate >= 0.5);
});

test('D2: extractCallerContext pulls compiled call-sites outside the primary span', () => {
  const chunk = `function _f(a,b){return a+b}
function renderHeader(user){const label=_f(user.firstName,user.lastName);return label.trim();}
const summary=_f("total",count).toUpperCase();`;
  const span = {start: 0, end: chunk.indexOf('\n')};
  const ctx = extractCallerContext(chunk, '_f', span);
  assert.equal(ctx.length, 2);
  assert.ok(ctx.some(s => s.includes('user.firstName')));
  assert.ok(ctx.some(s => s.includes('toUpperCase')));
});

console.log(`${n} tests passed`);
