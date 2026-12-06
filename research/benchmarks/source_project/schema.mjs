/**
 * Versioned contracts for the source-project track. Historical callable and
 * naming results keep their own schemas; nothing here reinterprets them.
 *
 * Every graded output records each stage separately. A stage that cannot run
 * because an earlier stage failed is `not_run`, never `fail`, so a framing
 * error is not reported as a semantic error (and vice versa).
 */
export const PROJECT_SCHEMA = 'sourcemedic.source-project.v1';
export const EVAL_PROTOCOL = 'source-project-eval-v1';
export const LINKED_PROTOCOL = 'oss-linked-callable-v1';
export const CONTEXT_SCHEMA = 'oss-source-context-v3';

export const STAGES = Object.freeze([
  'framing',      // exactly one complete JSON object, nothing else
  'schema',       // required fields and types of the output object
  'syntax',       // source parses for the requested language
  'linkage',      // entry resolvable; free names resolve to the supplied interface
  'typecheck',    // TS/TSX only: no reference to undeclared names or types
  'build',        // project builds (whole-project track) / unit transpiles
  'behavior',     // sealed behavioral comparison against the shipped program
  'restoration',  // measured change relative to the compiled input
]);
export const STATUS = Object.freeze(['pass', 'fail', 'not_run', 'not_applicable']);

export const FRAMING = Object.freeze({
  single_json_object: 'Exactly one JSON object and no other content',
  fenced_json: 'One JSON object wrapped in a Markdown code fence',
  trailing_content_after_json: 'A complete leading JSON object followed by other content',
  echoed_input: 'Response repeats the request payload instead of answering it',
  token_cap_exhausted: 'Generation reached the token cap without a complete JSON object',
  no_complete_json: 'No complete JSON object at the start of the response',
  empty_response: 'No text',
  sampling_error: 'The sampling request itself failed',
});

/** Input assistance is declared per run and copied into every report. */
export const INPUT_MODES = Object.freeze({
  assisted: {
    description: 'Harness supplies a pinned build scaffold and declared public interfaces; identical for every contender',
    hiddenOriginalConfiguration: false,
  },
  'deployment-only': {
    description: 'Only delivered assets; dependency and build inference are part of the task',
    hiddenOriginalConfiguration: false,
  },
});

/** Inputs that must never reach a contender through prompts, retrieval or feedback. */
export const FORBIDDEN_INPUTS = Object.freeze([
  'authored source text', 'source maps', 'original file layout', 'original names from maps',
  'sealed probe pools', 'grading observations', 'private ownership labels unless declared',
]);

export function emptyStages() {
  return Object.fromEntries(STAGES.map(stage => [stage, { status: 'not_run' }]));
}

/**
 * Record stage outcomes in order. Once a stage fails, the following stages
 * stay `not_run` unless explicitly marked `not_applicable`.
 */
export class StageRecorder {
  constructor() { this.stages = emptyStages(); this.failedAt = null; }
  pass(stage, detail = {}) { this.#set(stage, 'pass', detail); return this; }
  fail(stage, reason, detail = {}) { this.#set(stage, 'fail', { reason, ...detail }); if (!this.failedAt) this.failedAt = stage; return this; }
  skip(stage, reason) { this.#set(stage, 'not_applicable', { reason }); return this; }
  #set(stage, status, detail) {
    if (!STAGES.includes(stage)) throw Error('unknown_stage:' + stage);
    if (this.failedAt && STAGES.indexOf(stage) > STAGES.indexOf(this.failedAt) && status !== 'not_applicable')
      throw Error(`stage_after_failure:${stage}`);
    this.stages[stage] = { status, ...detail };
  }
  get ok() { return this.failedAt === null; }
  toJSON() { return { stages: this.stages, failedAt: this.failedAt }; }
}

/**
 * Strict framing classification. Only `single_json_object` passes; the
 * deterministic leading-object parse is reported as a diagnostic so that a
 * later bounded formatting-repair step can be measured separately, never as a
 * silent search for a passing object.
 */
export function classifyFraming(raw, { tokens = null, maxTokens = null, error = null, requestKeys = [] } = {}) {
  if (error) return { framing: 'sampling_error', parsed: null };
  const text = typeof raw === 'string' ? raw : '';
  if (!text.trim()) return { framing: tokens && maxTokens && tokens >= maxTokens ? 'token_cap_exhausted' : 'empty_response', parsed: null };
  const trimmed = text.trim();
  let parsed = null;
  try { parsed = JSON.parse(trimmed); } catch {}
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const echoed = requestKeys.length && requestKeys.filter(k => Object.hasOwn(parsed, k)).length >= Math.min(2, requestKeys.length);
    return echoed ? { framing: 'echoed_input', parsed: null } : { framing: 'single_json_object', parsed };
  }
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
  if (fence) {
    try { const inner = JSON.parse(fence[1]); if (inner && typeof inner === 'object' && !Array.isArray(inner)) return { framing: 'fenced_json', parsed: null, repairable: inner }; } catch {}
  }
  const end = leadingObjectEnd(trimmed);
  if (end) {
    let leading = null;
    try { leading = JSON.parse(trimmed.slice(0, end)); } catch {}
    if (leading && requestKeys.filter(k => Object.hasOwn(leading, k)).length >= Math.min(2, requestKeys.length || 2))
      return { framing: 'echoed_input', parsed: null };
    return { framing: 'trailing_content_after_json', parsed: null, repairable: leading };
  }
  if (tokens && maxTokens && tokens >= maxTokens) return { framing: 'token_cap_exhausted', parsed: null };
  return { framing: 'no_complete_json', parsed: null };
}

/** End offset of a complete JSON object starting at offset zero, or 0. */
export function leadingObjectEnd(text) {
  if (!text.startsWith('{')) return 0;
  let depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; continue; }
    if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return 0;
}

const UNIT_FIELDS = ['unit_kind', 'language', 'path', 'suggested_name', 'source'];
/** Function/module unit output object, as in the training corpus. */
export function validateUnitSchema(candidate, { unitKind = 'function', language } = {}) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return 'not_an_object';
  const keys = Object.keys(candidate);
  const missing = UNIT_FIELDS.filter(k => !keys.includes(k)), extra = keys.filter(k => !UNIT_FIELDS.includes(k));
  if (missing.length) return 'missing_fields:' + missing.join(',');
  if (extra.length) return 'unexpected_fields:' + extra.join(',');
  if (candidate.unit_kind !== unitKind) return 'wrong_unit_kind';
  if (language && candidate.language !== language) return 'wrong_language';
  if (typeof candidate.source !== 'string' || !candidate.source.trim()) return 'missing_source';
  if (candidate.source.length > 64000) return 'source_too_large';
  if (typeof candidate.path !== 'string' || candidate.path.length > 512 || candidate.path.startsWith('/') || candidate.path.split(/[\\/]/).includes('..')) return 'invalid_path';
  if (candidate.suggested_name !== null && typeof candidate.suggested_name !== 'string') return 'invalid_suggested_name';
  return null;
}

/** Whole-project output: a file tree plus entrypoint mapping and a reconstruction manifest. */
const PROJECT_FIELDS = ['files', 'entrypoints', 'build', 'manifest'];
export function validateProjectSchema(project) {
  if (!project || typeof project !== 'object' || Array.isArray(project)) return 'not_an_object';
  const missing = PROJECT_FIELDS.filter(k => !Object.hasOwn(project, k));
  if (missing.length) return 'missing_fields:' + missing.join(',');
  if (!project.files || typeof project.files !== 'object' || Array.isArray(project.files)) return 'files_not_object';
  for (const [file, text] of Object.entries(project.files)) {
    if (typeof text !== 'string') return 'file_not_text:' + file;
    if (!safeRelativePath(file)) return 'unsafe_path:' + file;
  }
  if (!Array.isArray(project.entrypoints) || !project.entrypoints.length) return 'missing_entrypoints';
  for (const entry of project.entrypoints) {
    if (!entry || typeof entry.source !== 'string' || typeof entry.asset !== 'string') return 'invalid_entrypoint';
    if (!safeRelativePath(entry.source) || !safeRelativePath(entry.asset)) return 'unsafe_entrypoint_path';
    if (!Object.hasOwn(project.files, entry.source)) return 'entrypoint_source_missing:' + entry.source;
  }
  if (!project.build || !['esbuild-bundle', 'esbuild-transform', 'copy'].includes(project.build.kind)) return 'unsupported_build_kind';
  return null;
}
export function safeRelativePath(file) {
  return typeof file === 'string' && file.length > 0 && file.length <= 512 && !file.startsWith('/') && !file.includes('\\') &&
    !file.split('/').some(part => part === '..' || part === '' || part === '.') && !/[\0:*?"<>|]/.test(file);
}

/** Exact two-sided sign test on paired discordant outcomes. */
export function signTest(wins, losses) {
  const n = wins + losses;
  if (!n) return { n: 0, p: 1 };
  const k = Math.min(wins, losses);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += binom(n, i);
  return { n, p: Math.min(1, 2 * tail / 2 ** n) };
}
function binom(n, k) { let r = 1; for (let i = 1; i <= k; i++) r = r * (n - k + i) / i; return r; }
