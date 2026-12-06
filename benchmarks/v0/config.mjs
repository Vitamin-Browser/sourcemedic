/**
 * Benchmark protocol, compiler-profile and run configuration.
 *
 * Everything the runner records about how a corpus was built or how a model was called
 * is resolved here, so the manifest and summary describe the effective settings instead
 * of constants buried in the runner. Wave and split labels are never defaulted: the
 * fixture adapter declares them (`export const benchmark = { wave, split }`, with an
 * optional per-fixture `wave`/`split` override) or they are recorded as null.
 */

export const PROTOCOLS = {
  'sourcemedic.map.v1': { path: '/v1/map', schemaVersion: 'sourcemedic.map.v1', inputMode: 'shipped-js-assets' },
};
export const DEFAULT_PROTOCOL = 'sourcemedic.map.v1';
export const INPUT_MODES = ['shipped-js-assets'];

/** Compiler profiles; the runner builds artifacts from exactly these settings. */
export const PROFILES = {
  minified: {
    pipeline: ['terser'],
    terser: { compress: true, mangleToplevel: 'only when the app has one script asset' },
    target: null,
  },
  compiled: {
    pipeline: ['esbuild', 'terser'],
    esbuild: { loader: 'js', target: 'es2015', sourcemap: 'external' },
    terser: { compress: true, mangleToplevel: 'only when the app has one script asset' },
    target: 'es2015',
  },
  obfuscated: {
    pipeline: ['javascript-obfuscator'],
    obfuscator: {
      seed: 104729, compact: true, stringArray: true, stringArrayThreshold: 0.6,
      renameGlobals: false, sourceMap: true, sourceMapMode: 'separate',
    },
    perAsset: ['identifiersPrefix (asset name with non-word characters as underscores)', 'sourceMapFileName'],
    target: null,
  },
};
export const DEFAULT_PROFILES = ['minified', 'compiled', 'obfuscated'];

/** Named evaluation configurations for whole-bundle structural restoration (`/v1/map`). */
export const CONFIGURATIONS = {
  'structural': {
    mode: 'recovered',
    track: 'structural',
    experiment: null,
    label: 'Whole-bundle top-down structural restoration via /v1/map.',
  },
  'normalized': {
    mode: 'normalized',
    track: 'structural',
    experiment: 'layer1-normalized-baseline',
    label: 'Deterministic Layer-1 lifted baseline (0 LLM tokens) via /v1/map.',
  },
};
export const DEFAULT_CONFIGURATION = 'structural';

export const DEFAULT_SETTINGS = {
  requestTimeoutMs: 120000,
  browserActionTimeoutMs: 5000,
  browserNavigationTimeoutMs: 10000,
  concurrency: 1,
  cspRounds: null,
};

const BENCHMARK_KEYS = ['wave', 'split', 'protocol', 'inputMode', 'profiles', 'settings'];

function label(value, what) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Adapter benchmark.${what} must be a non-empty string`);
  return value;
}

/** Validate the adapter's optional `benchmark` export and fill runner capabilities. */
export function resolveBenchmark(declared) {
  if (declared !== undefined && (declared === null || typeof declared !== 'object' || Array.isArray(declared))) {
    throw new Error('Adapter benchmark export must be an object');
  }
  const input = declared ?? {};
  const unknown = Object.keys(input).filter(key => !BENCHMARK_KEYS.includes(key));
  if (unknown.length) throw new Error(`Unknown adapter benchmark fields: ${unknown.join(', ')}`);
  const protocol = input.protocol ?? DEFAULT_PROTOCOL;
  if (!PROTOCOLS[protocol]) throw new Error(`Unsupported benchmark protocol: ${protocol}`);
  const inputMode = input.inputMode ?? PROTOCOLS[protocol].inputMode;
  if (!INPUT_MODES.includes(inputMode) || inputMode !== PROTOCOLS[protocol].inputMode) {
    throw new Error(`Unsupported input mode for ${protocol}: ${inputMode}`);
  }
  const profiles = input.profiles ?? DEFAULT_PROFILES;
  if (!Array.isArray(profiles) || !profiles.length || new Set(profiles).size !== profiles.length
      || profiles.some(name => !PROFILES[name])) {
    throw new Error('Adapter benchmark.profiles must be a non-empty list of distinct known profiles');
  }
  const settings = { ...DEFAULT_SETTINGS, ...(input.settings ?? {}) };
  const unknownSettings = Object.keys(settings).filter(key => !(key in DEFAULT_SETTINGS));
  if (unknownSettings.length) throw new Error(`Unknown benchmark settings: ${unknownSettings.join(', ')}`);
  for (const key of ['requestTimeoutMs', 'browserActionTimeoutMs', 'browserNavigationTimeoutMs']) {
    if (!Number.isInteger(settings[key]) || settings[key] <= 0) throw new Error(`benchmark.settings.${key} must be a positive integer`);
  }
  if (settings.concurrency !== 1) throw new Error('The runner evaluates cases sequentially; benchmark.settings.concurrency must be 1');
  if (settings.cspRounds !== null && (!Number.isInteger(settings.cspRounds) || settings.cspRounds < 0)) {
    throw new Error('benchmark.settings.cspRounds must be null or a non-negative integer');
  }
  return {
    metadataSource: declared === undefined ? 'undeclared' : 'adapter',
    wave: label(input.wave, 'wave'),
    split: label(input.split, 'split'),
    protocol,
    inputMode,
    compilerProfiles: Object.fromEntries(profiles.map(name => [name, PROFILES[name]])),
    settings,
  };
}

/** Wave and split for one fixture: its own declaration, else the adapter's, else null. */
export function caseLabels(fixture, benchmark) {
  return {
    split: label(fixture.split, 'fixture split') ?? benchmark.split,
    wave: label(fixture.wave, 'fixture wave') ?? benchmark.wave,
  };
}

/** Select a named configuration; `source` records whether it was explicit. */
export function resolveConfiguration(name, source = 'default') {
  const selected = name ?? DEFAULT_CONFIGURATION;
  if (!Object.hasOwn(CONFIGURATIONS, selected)) {
    throw new Error(`Unknown configuration "${selected}". Choose one of: ${Object.keys(CONFIGURATIONS).join(', ')}`);
  }
  return { name: selected, source: name === undefined ? 'default' : source, ...CONFIGURATIONS[selected] };
}

/** Effective evaluation settings recorded in run-manifest.json and summary.json. */
export function effectiveRun(benchmark, configuration, context) {
  const { settings, protocol } = benchmark;
  return {
    protocol: { name: protocol, path: PROTOCOLS[protocol].path, schemaVersion: PROTOCOLS[protocol].schemaVersion },
    inputMode: benchmark.inputMode,
    compilerProfiles: benchmark.compilerProfiles,
    wave: benchmark.wave,
    split: benchmark.split,
    metadataSource: benchmark.metadataSource,
    configuration: { name: configuration.name, source: configuration.source },
    track: configuration.track,
    experiment: configuration.experiment,
    sourceProjectResult: true,
    label: configuration.label,
    settings: {
      mode: configuration.mode,
      requestTimeoutMs: settings.requestTimeoutMs,
      browserActionTimeoutMs: settings.browserActionTimeoutMs,
      browserNavigationTimeoutMs: settings.browserNavigationTimeoutMs,
      concurrency: settings.concurrency,
      redirect: 'error',
    },
    adapter: context.adapter,
    runnerSha256: context.runnerSha256,
    node: context.node,
  };
}

/** Request body for one shipped asset sent to `/v1/map`. */
export function requestBody(code, index, run, page = null) {
  const body = { code, filename: `asset-${index + 1}.js`, mode: run.settings.mode || 'recovered' };
  if (page && page.html) body.page = page;
  return JSON.stringify(body);
}

export function requestSummary(run) {
  return { mode: run.settings.mode || 'recovered', timeoutMs: run.settings.requestTimeoutMs };
}

/**
 * Describe a corpus manifest of either schema. Schema 1 manifests predate configurable
 * metadata: their labels are read from the cases, and the protocol is inferred because
 * the old runner had only the naming protocol.
 */
export function describeManifest(manifest) {
  if (manifest.run) return { legacy: false, ...manifest.run.benchmark };
  const [first] = manifest.cases ?? [];
  return {
    legacy: true,
    metadataSource: 'legacy-manifest',
    wave: first?.wave ?? null,
    split: first?.split ?? null,
    protocol: DEFAULT_PROTOCOL,
    protocolInferred: true,
    inputMode: PROTOCOLS[DEFAULT_PROTOCOL].inputMode,
    compilerProfilesInferred: true,
    compilerProfiles: Object.fromEntries([...new Set((manifest.cases ?? []).map(item => item.profile))].map(name => [name, PROFILES[name] ?? null])),
  };
}

/** Parse trailing `--config NAME` flags; positional arguments are returned in order. */
export function parseArguments(argv, env = {}) {
  const positional = [];
  let name;
  let source;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' || arg.startsWith('--config=')) {
      if (name !== undefined) throw new Error('--config given more than once');
      name = arg === '--config' ? argv[++i] : arg.slice('--config='.length);
      if (!name) throw new Error('--config requires a configuration name');
      source = 'cli';
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else positional.push(arg);
  }
  if (name === undefined && env.SOURCEMEDIC_BENCHMARK_CONFIG) {
    name = env.SOURCEMEDIC_BENCHMARK_CONFIG;
    source = 'env';
  }
  return { positional, configurationName: name, configurationSource: source };
}
