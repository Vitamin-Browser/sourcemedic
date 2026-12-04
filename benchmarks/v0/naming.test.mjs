import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createNamingGrader, summarizeNaming, subtokenF1 } from './naming.mjs';

const adapter = process.env.SOURCEMEDIC_BENCHMARK_ADAPTER
  ? pathToFileURL(path.resolve(process.env.SOURCEMEDIC_BENCHMARK_ADAPTER))
  : import.meta.url;
const require = createRequire(adapter);
const MagicString = require('magic-string').default ?? require('magic-string');
const grader = createNamingGrader(adapter);
const original = 'function left(firstCount){return firstCount}\nfunction right(lastCount){return lastCount}';

function rename(source, names) {
  const changed = new MagicString(source);
  const pattern = /\b(?:firstCount|lastCount|a)\b/g;
  for (const match of source.matchAll(pattern)) {
    const name = names(match[0], match.index);
    changed.overwrite(match.index, match.index + match[0].length, name);
  }
  return {
    code: changed.toString(),
    map: changed.generateMap({ source: 'source.js', includeContent: true, hires: true }).toString(),
  };
}

test('repeated mangled names match by binding scope and actual output', () => {
  const input = rename(original, () => 'a');
  const oracle = grader.oracle(input.code, original, input.map);
  assert.deepEqual(oracle.labels.map(label => label.reference), ['firstCount', 'lastCount']);
  const output = rename(input.code, (_, offset) => offset < input.code.indexOf('\n') ? 'firstCount' : 'countLast');
  const result = grader.grade(oracle, input.code, { code: output.code, sourcemaps: [{ map: output.map }] });
  assert.deepEqual(result.scores.map(score => score.output), ['firstCount', 'countLast']);
  assert.ok(result.scores[1].referenceChunk.includes('return lastCount'));
  assert.ok(result.scores[1].inputChunk.includes('return a'));
  assert.ok(result.scores[1].outputChunk.includes('return countLast'));
  const summary = summarizeNaming([result]);
  assert.equal(summary.exactMatch, 0.5);
  assert.equal(summary.subtokenF1, 1);
  assert.equal(summary.renameCoverage, 1);
});

test('identity, rejected output and a map from another input cannot earn naming credit', () => {
  const input = rename(original, () => 'a');
  const oracle = grader.oracle(input.code, original, input.map);
  const foreignOutput = rename(original, () => 'plausibleName');
  for (const result of [undefined, { code: input.code },
    { code: foreignOutput.code, sourcemaps: [{ map: foreignOutput.map }] }]) {
    const scores = summarizeNaming([grader.grade(oracle, input.code, result)]);
    assert.equal(scores.grounded, 2);
    assert.equal(scores.exactMatch, 0);
    assert.equal(scores.subtokenF1, 0);
    assert.equal(scores.renameCoverage, 0);
  }
  assert.equal(subtokenF1('HTTPServer', 'server_http'), 1);
});
