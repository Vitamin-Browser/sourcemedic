import type { File } from '@babel/types';
import type babelTraverse from '@babel/traverse';
import type { Binding, Scope } from '@babel/traverse';
import type MagicString from 'magic-string';

/** A Source Map v3 object (`mappings` VLQ-encoded). */
export interface SourceMapV3 {
  version: 3;
  file?: string | null;
  sources: (string | null)[];
  sourcesContent?: (string | null)[];
  names: string[];
  mappings: string;
  sourceRoot?: string;
  [key: string]: unknown;
}

/**
 * What a rename-hazard analyzer reports (see `protectedRenameBindings` in
 * `@vitamin-browser/sourcemedic-service/rename_hazards.mjs`): the bindings that must keep their
 * names, plus whole-program flags.
 */
export interface RenameHazards {
  /** Whether `binding` must keep its name (matched by binding identity or identifier node). */
  has?(binding: Binding | { identifier: unknown }): boolean;
  /** The program reads function source text (`f.toString()`): any reprint would change it. */
  sourceSensitive?: boolean;
  /** `[start, end]` offsets of the functions and classes whose text is read; `Infinity` if unknown. */
  sourceRegions?: [number, number][];
  /** The program reads names reflectively (`f.name`, dynamic keys): property renames are unsafe. */
  nameSensitive?: boolean;
}

export type HazardAnalyzer = (ast: File) => RenameHazards | null | undefined;

/**
 * The engine's `@babel/traverse`. Scope and Binding objects belong to one copy of Babel's traverse:
 * the ones `indexScopes`, `findEvalScopes`, `collectFreeGlobalsByScope` and `extend` hand out only
 * match `path.scope` of paths visited with this function, so traverse with it whenever you compare them.
 */
export const traverse: typeof babelTraverse;

/** Names a readable binding must never take, and that normalization keeps in bracket form. */
export const RESERVED_AND_BUILTINS: Set<string>;
/** Host (browser / worker) globals a readable name must never shadow. */
export const BROWSER_GLOBALS: Set<string>;

/**
 * Parse leniently: error recovery, TypeScript, JSX and modern syntax. Recovered errors are kept on
 * `ast.errors`.
 */
export function parseJsSafe(code: string): File;

export interface NormalizeOptions {
  /** Return a Source Map v3 from the normalized code to the input (default false). The code is the same either way. */
  sourceMap?: boolean;
  /** `sources[0]` of the map (default `original.min.js`). */
  sourceFileName?: string;
  /** May veto the rewrite: a `sourceSensitive` program comes back as shipped. */
  hazards?: HazardAnalyzer | null;
  /**
   * With a `sourceSensitive` program, print only the analyzer's `sourceRegions` as shipped and
   * normalize the rest (default false: the whole input comes back as shipped). Falls back to the
   * whole input when a region cannot be held.
   */
  holdSourceRegions?: boolean;
}

export interface NormalizeResult {
  /** False when the input could not be parsed: `code` is then the input itself. */
  ok: boolean;
  code: string;
  sourcemap: SourceMapV3 | null;
  error?: string;
}

/**
 * Deterministic, behaviour-preserving readability rewrites of shipped JavaScript: `!0 -> true`,
 * `obj["prop"] -> obj.prop`, multi-declarator and comma-sequence splitting, statement-level `&&` /
 * `?:` to `if`, `return a, b` splitting and plain literals, printed by Babel's generator.
 */
export function normalizeJs(code: string, options?: NormalizeOptions): NormalizeResult;

/** Cheap source-text hazards: identifiable `toString` reads, without whole-file value flow. */
export function sourceTextHazards(ast: File): RenameHazards;
/** True when the source mentions `toString`, so a reprint might change `Function.prototype.toString`. */
export function mayReadFunctionSource(code: string): boolean;

export type UnminifyMode = 'fast' | 'hold' | 'safe';

export interface UnminifyOptions {
  /**
   * `fast`: pretty-print, no hazard analysis.
   * `hold` (default): pretty-print, keep identifiable stringified functions as shipped.
   * `safe`: like `hold`, and leave the file as shipped when a `toString` receiver is unknown.
   */
  mode?: UnminifyMode;
  sourceMap?: boolean;
  sourceFileName?: string;
  /** Precise analyzer; default is `sourceTextHazards`. */
  hazards?: HazardAnalyzer | null;
}

/**
 * Readable form of shipped JavaScript. See `UnminifyOptions.mode`.
 * Unparseable input comes back unchanged with `ok: false`.
 */
export function unminifyJs(code: string, options?: UnminifyOptions): NormalizeResult;

/** Deterministic DFS scope numbering (`s0` = program) that rename manifests are keyed by. */
export function indexScopes(ast: File): { scopeToId: Map<Scope, string>; idToScope: Map<string, Scope> };
/** Scopes whose subtree holds a direct `eval(...)` or a `with` statement. */
export function findEvalScopes(ast: File): Set<Scope>;
/** Every scope's subtree free (unbound) identifiers. */
export function collectFreeGlobalsByScope(ast: File): Map<Scope, Set<string>>;
/** The declaration and first two uses of a binding, collapsed to one line (diagnostics). */
export function collectSnippet(code: string, binding: Binding): string;

export interface CollisionDetail {
  key: string;
  orig_name: string;
  attempted_name: string;
  reason: string;
  parent_scope: string | null;
  kind: string;
  snippet: string;
  forbidden_names: string[];
}

export interface ManifestStats {
  requested: number;
  applied: number;
  props_applied: number;
  collisions: number;
  invalid_names: number;
  skipped: number;
  syntax_verified: boolean;
  sourcemap_chained: boolean;
  applied_map: Record<string, string>;
  applied_prop_map: Record<string, string>;
  collision_details: CollisionDetail[];
  kept_map?: Record<string, string>;
  reflection_excluded_bindings?: string[];
  property_renames_excluded?: string;
  noop_reason?: string;
  [key: string]: unknown;
}

export interface ExtendContext {
  ast: File;
  code: string;
  ms: MagicString;
  stats: ManifestStats;
  /** Start offset -> the shorthand property a binding rename desugared (`{ a }` -> `{ a: x }`). */
  shorthandOverwrites: Map<number, { origKey: string; valName: string }>;
  plannedBindingByScope: Map<Scope, Map<string, Binding>>;
  hazards: RenameHazards | null;
  scopeToId: Map<Scope, string>;
  idToScope: Map<string, Scope>;
}

export interface ApplyManifestOptions {
  /** Path of the renamed file in the map (default `src/module.js`). */
  virtualPath?: string;
  /** Property name -> new name at every non-computed property-name position. */
  propRenames?: Record<string, string>;
  /** The `normalizeJs` map of `normalizedCode`: the result's map is chained through it to the original. */
  normSourceMap?: SourceMapV3 | null;
  /** Top-level names another chunk declares. */
  forbiddenRootNames?: Set<string>;
  /** Globals named by inline HTML handlers (`onclick="go()"`). */
  inlineHandlerNames?: Set<string>;
  /** Record up to 40 `collision_details` (default true). */
  recordCollisions?: boolean;
  /** On a collision take the first free `<name>2..39` instead of skipping (default false). */
  disambiguate?: boolean;
  /** Bare `<name>` keys apply in every scope (`all`, default) or the program scope only (`root`). */
  bareKeyScope?: 'all' | 'root';
  hazards?: HazardAnalyzer | null;
  /** Called after the binding edits to add more span edits to `ctx.ms`. */
  extend?: ((ctx: ExtendContext) => void) | null;
}

export interface ApplyManifestResult {
  ok: boolean;
  code: string;
  sourcemap: SourceMapV3 | null;
  stats: ManifestStats;
  error?: string;
}

/**
 * Apply a rename manifest (`s<N>:<name>`, `<name>@<line>` or bare `<name>` keys) to normalized code
 * with exact span edits, skipping (or disambiguating) unsafe renames, and verify the result parses.
 */
export function applyJsManifest(
  normalizedCode: string,
  bindingsMap?: Record<string, string>,
  options?: ApplyManifestOptions,
): ApplyManifestResult;

export interface ReadableModule {
  /** Workspace path, used as the map source. */
  path: string;
  code: string;
  /** Map from `code` to the shipped asset (or a single-stage map to its normalized form). */
  map?: SourceMapV3 | string | null;
}

export interface ShippedMapReport {
  ok: boolean;
  error?: string;
  mapped?: number;
  dropped?: number;
  total?: number;
}

/** A Source Map v3 from the shipped asset's tokens back to the readable modules. */
export function buildShippedMap(input: { shipped: string; file?: string; modules?: ReadableModule[] }): {
  map: SourceMapV3 | null;
  report: ShippedMapReport;
};
