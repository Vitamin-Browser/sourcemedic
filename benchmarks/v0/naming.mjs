import { createRequire } from 'node:module';

const CHUNK_RADIUS = 180;

function excerpts(code, sites) {
  const starts = [0];
  for (const newline of code.matchAll(/\n/g)) starts.push(newline.index + 1);
  return sites.map(([line, column]) => {
    const offset = starts[line] + column;
    return code.slice(Math.max(0, offset - CHUNK_RADIUS), offset + CHUNK_RADIUS).trim();
  });
}

export function createNamingGrader(adapterUrl) {
  const require = createRequire(adapterUrl);
  const { parse } = require('@babel/parser');
  const traverse = require('@babel/traverse').default;
  const { TraceMap, traceSegment } = require('@jridgewell/trace-mapping');

  function bindings(code) {
    const ast = parse(code, { sourceType: 'unambiguous' });
    const scopes = new Set();
    traverse(ast, { enter(p) { if (p.scope) scopes.add(p.scope); } });
    return [...scopes].flatMap((scope, index) => Object.values(scope.bindings).map(binding => ({
      id: `s${index}:${binding.identifier.name}`,
      name: binding.identifier.name,
      positions: [binding.identifier, ...binding.referencePaths.map(ref => ref.node)]
        .filter(node => node.type === 'Identifier' && node.loc)
        .map(node => [node.loc.start.line - 1, node.loc.start.column]),
    })));
  }

  function indexPositions(inventory) {
    const index = new Map();
    for (const binding of inventory) {
      for (const position of binding.positions) {
        const key = position.join(':');
        if (!index.has(key)) index.set(key, new Set());
        index.get(key).add(binding);
      }
    }
    return index;
  }

  function match(generated, source, map) {
    const index = indexPositions(source);
    const matches = new Map();
    if (map.sources.length !== 1) return matches;
    for (const binding of generated) {
      const candidates = new Set();
      for (const [line, column] of binding.positions) {
        const segment = traceSegment(map, line, column);
        // TraceMap otherwise returns the nearest prior mapping on the line.
        if (segment?.length >= 4 && segment[0] === column && segment[1] === 0) {
          for (const sourceBinding of index.get(`${segment[2]}:${segment[3]}`) ?? [])
            candidates.add(sourceBinding);
        }
      }
      if (candidates.size === 1) matches.set(binding, [...candidates][0]);
    }
    return matches;
  }

  function oracle(input, original, buildMap) {
    const inputBindings = bindings(input);
    const map = new TraceMap(buildMap);
    if (map.sourcesContent?.[0] != null && map.sourcesContent[0] !== original) {
      throw new Error('Build map points to different original source');
    }
    const matches = match(inputBindings, bindings(original), map);
    const pairs = [...matches].filter(([from, to]) => from.name !== to.name);
    const inputChunks = excerpts(input, pairs.map(([from]) => from.positions[0]));
    const referenceChunks = excerpts(original, pairs.map(([, to]) => to.positions[0]));
    return {
      inputBindings,
      labels: pairs.map(([from, to], index) => ({
        id: from.id, input: from.name, reference: to.name,
        inputChunk: inputChunks[index], referenceChunk: referenceChunks[index],
      })),
      aligned: matches.size,
    };
  }

  function matchMultiSource(generated, sourceInventories, map) {
    const indexes = sourceInventories.map(inv => indexPositions(inv));
    const matches = new Map();
    for (const binding of generated) {
      const candidates = new Set();
      for (const [line, column] of binding.positions) {
        const segment = traceSegment(map, line, column);
        if (segment?.length >= 4 && segment[0] === column && segment[1] >= 0 && segment[1] < indexes.length) {
          for (const sourceBinding of indexes[segment[1]].get(`${segment[2]}:${segment[3]}`) ?? []) {
            candidates.add({ srcIdx: segment[1], binding: sourceBinding });
          }
        }
      }
      // Deduplicate by (srcIdx, binding.id)
      const uniq = new Map([...candidates].map(c => [`${c.srcIdx}:${c.binding.id}`, c]));
      if (uniq.size === 1) matches.set(binding.id, [...uniq.values()][0]);
    }
    return matches;
  }

  function grade(reference, input, result) {
    const scores = [];
    let outputBindings = new Map();
    let outputCodeBySrc = [result?.code ?? ''];
    let outputAlignment = 'rejected';
    if (result?.source_map?.version === 3 && Array.isArray(result.source_map.sourcesContent)) {
      outputAlignment = 'unavailable';
      try {
        const map = new TraceMap(result.source_map);
        outputCodeBySrc = result.source_map.sourcesContent.map(c => (typeof c === 'string' ? c : ''));
        const sourceInventories = outputCodeBySrc.map(code => {
          try { return code ? bindings(code) : []; } catch { return []; }
        });
        const matched = matchMultiSource(reference.inputBindings, sourceInventories, map);
        outputAlignment = 'exact-positions';
        for (const [inputId, rec] of matched) {
          outputBindings.set(inputId, { ...rec.binding, _srcIdx: rec.srcIdx });
        }
      } catch {
        outputAlignment = 'unavailable';
        outputBindings.clear();
      }
    } else if (result?.code === input) {
      outputAlignment = 'identity';
      outputBindings = new Map(reference.inputBindings.map(binding => [binding.id, { ...binding, _srcIdx: 0 }]));
    } else if (typeof result?.code === 'string') {
      outputAlignment = 'unavailable';
      const maps = result.sourcemaps ?? [];
      if (maps.length === 1 && maps[0].map) {
        try {
          const map = new TraceMap(maps[0].map);
          // A deobfuscation stage can leave only an intermediate map.
          if (map.sourcesContent?.[0] === input) {
            outputAlignment = 'exact-positions';
            const ambiguous = new Set();
            for (const [output, from] of match(bindings(result.code), reference.inputBindings, map)) {
              if (outputBindings.has(from.id)) ambiguous.add(from.id);
              outputBindings.set(from.id, { ...output, _srcIdx: 0 });
            }
            for (const id of ambiguous) outputBindings.delete(id);
          }
        } catch {
          outputAlignment = 'unavailable';
          outputBindings.clear();
        }
      }
    }
    const located = reference.labels.filter(label => outputBindings.has(label.id));
    const chunksById = new Map();
    for (const label of located) {
      const ob = outputBindings.get(label.id);
      const srcCode = outputCodeBySrc[ob._srcIdx ?? 0] ?? '';
      chunksById.set(label.id, excerpts(srcCode, [ob.positions[0]])[0] ?? null);
    }
    for (const label of reference.labels) {
      const output = outputBindings.get(label.id)?.name ?? null;
      const renamed = output !== null && output !== label.input;
      scores.push({ ...label, output, outputChunk: chunksById.get(label.id) ?? null, renamed,
        exact: renamed && output === label.reference,
        subtokenF1: renamed ? subtokenF1(output, label.reference) : 0 });
    }
    return { inputBindings: reference.inputBindings.length, aligned: reference.aligned, outputAlignment, scores };
  }

  return { oracle, grade };
}

export function subtokenF1(left, right) {
  const split = name => new Set(name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const a = split(left), b = split(right);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const part of a) if (b.has(part)) common++;
  return 2 * common / (a.size + b.size);
}

export function summarizeNaming(assets = []) {
  const scores = assets.flatMap(asset => asset.scores);
  const grounded = scores.length;
  const renamed = scores.filter(score => score.renamed).length;
  return {
    inputBindings: assets.reduce((sum, asset) => sum + asset.inputBindings, 0),
    alignedInputBindings: assets.reduce((sum, asset) => sum + asset.aligned, 0),
    grounded, renamed,
    unobserved: scores.filter(score => score.output === null).length,
    renameCoverage: grounded ? renamed / grounded : null,
    exactMatch: grounded ? scores.filter(score => score.exact).length / grounded : null,
    subtokenF1: grounded ? scores.reduce((sum, score) => sum + score.subtokenF1, 0) / grounded : null,
  };
}
