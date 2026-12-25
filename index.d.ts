type Data = Record<string, unknown>;
/** The page a script runs in: its HTML (rendered DOM preferred), URL, and optional live browser telemetry (`ref_dom`). */
export type PageContext = { html?: string; url?: string; ref_dom?: Data };
/** One shipped JavaScript asset; `sourcemap` is the map it shipped with, if any. */
export type MapInput = {
  code: string;
  filename?: string;
  sourcemap?: string | Data;
  /** auto (default): native map if it checks out, else whole-bundle structural recovery, else Layer-1 normalized map. */
  mode?: 'auto' | 'native' | 'recovered' | 'normalized';
  /** Cluster decoding strategy: auto (default: rewrite + manifest on literal-heavy & repair units), rewrite, or rename_manifest. */
  clusterMode?: 'auto' | 'rewrite' | 'rename_manifest';
  nativeMinCoverage?: number;
  page?: PageContext;
  screenshotDataUrl?: string;
  verifyParity?: boolean;
  parityHarness?: string;
  functionProbes?: { target: string; args: unknown[]; resultArgs?: unknown[] }[];
  maxClusterUnits?: number;
  maxRevisits?: number;
  /** Repair turns per cluster for units whose rewrite was not kept (0-3, default 1). */
  maxRepairs?: number;
  /** Keep rewrites that are not proven but pass the sandboxed differential test (default true). */
  allowTested?: boolean;
  /** A previous build of this asset and the map returned for it: unchanged units reuse their recovery. */
  prior?: { code: string; source_map: SourceMapV3 | string };
  /** Hosted index namespaces (`--serve-index`) to read and optionally publish recovered units to. */
  index?: { namespaces?: string[]; publish?: string };
  /** Locked Phase-1 module plan (from `/v1/skeleton`) pinning target `src/` paths, summaries, and unit groupings. */
  modulePlan?: Data[] | { modules: Data[] };
  /** Module ID whose clusters should be prioritized first during Phase-2 semantic recovery. */
  priorityModuleId?: string;
};
export type MapModuleSlot = {
  unitId: string;
  name?: string;
  start?: number;
  end?: number;
  displayStart?: number;
  displayEnd?: number;
};
export type MapModule = Data & {
  id: string;
  virtualPath: string;
  summary?: string | null;
  parentAsset?: string;
  lineCount?: number | null;
  charCount?: number | null;
  code?: string;
  slots?: MapModuleSlot[];
};
export type SkeletonModule = Data & {
  id: string;
  path: string;
  parentAsset?: string;
  layer?: string;
  summary?: string | null;
  status?: 'skeleton' | string;
  library?: boolean;
  unitIds: string[];
  unitCount?: number;
  lineCount?: number;
  charCount?: number;
  inDegree?: number;
  outDegree?: number;
  callsModules?: { id: string; weight: number }[];
  calledByModules?: { id: string; weight: number }[];
  exports?: string[];
  strings?: string[];
  latentTypes?: string[];
  domTriggers?: Data[];
  slots?: MapModuleSlot[];
  code?: string;
};
export type SkeletonAssetInput = {
  code: string;
  filename?: string;
  priorModulePlan?: Data[];
  prior_module_plan?: Data[];
};
export type SkeletonOptions = {
  page?: PageContext;
  architect?: boolean;
  rebalance?: boolean;
  maxUnitsPerModule?: number;
  max_units_per_module?: number;
  maxCharsPerModule?: number;
  max_chars_per_module?: number;
  priorModulePlan?: Data[];
  prior_module_plan?: Data[];
};
export type SkeletonSingleInput = SkeletonOptions & {
  code: string;
  filename?: string;
};
export type SkeletonAppInput = SkeletonOptions & {
  assets: SkeletonAssetInput[];
};
export type SkeletonInput = SkeletonSingleInput | SkeletonAppInput;
export type SkeletonResult = Data & {
  ok: true;
  filename: string;
  bundle_stem: string;
  architect_applied: boolean;
  carried_forward: number;
  modules: SkeletonModule[];
  stats: Data & { module_count?: number; unit_count?: number; lifted_chars?: number };
  latency_ms?: number;
};
export type SkeletonAppResult = Data & {
  ok: boolean;
  results: SkeletonResult[];
  latency_ms?: number;
};
export type SourceMapV3 = Data & {
  version: 3;
  sources: string[];
  sourcesContent?: (string | null)[];
  names: string[];
  mappings: string;
  file?: string;
};
export type MapResult = Data & {
  ok: true;
  /** Informational: the response format, e.g. `sourcemedic.map.v1`. */
  schema_version?: string;
  filename: string;
  /** native: the asset's own map; recovered: whole-bundle structurally restored code; normalized: Layer-1 lifted fallback. */
  origin: 'native' | 'recovered' | 'normalized';
  /** Generated file: the shipped asset, byte for byte. */
  source_map: SourceMapV3;
  report: Data & { coverage?: number; identifier_coverage?: number };
  modules?: MapModule[];
  attempts: Data[];
};
export class SourceMedicError extends Error {
  constructor(code: string, message: string, status?: number, cause?: unknown, requestId?: string);
  code: 'rejected' | 'http' | 'transport' | 'invalid_response' | (string & {});
  status?: number;
  requestId?: string;
}
export type RequestOptions = { signal?: AbortSignal; headers?: Record<string, string> };
export type ExtractedSources = {
  primaryCode: string;
  files: Record<string, string>;
  sources: string[];
  virtualPath: string;
  sourceMap: SourceMapV3;
  origin: 'native' | 'recovered' | 'normalized';
  provenance: string;
};
export function extractSources(result: MapResult | AppMapFailure | null | undefined, fallbackPath?: string): ExtractedSources | null;
export function createClient(options?: {
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Automatic retries for HTTP 429/503, which the service returns before inference starts. Default 2. */
  retries?: number;
  fetch?: typeof globalThis.fetch;
}): {
  health(options?: RequestOptions): Promise<Data & { ok: true; models: Record<string, Data> }>;
  /** Whole-bundle structural restoration -> validated Source Map v3 for one shipped asset. */
  map(input: MapInput, options?: RequestOptions): Promise<MapResult>;
  /**
   * Map an app's scripts in one request: property keys and exports are restored in every file that
   * touches them, and the page's inline scripts are read. One result per asset, in order.
   */
  mapApp(input: AppMapInput, options?: RequestOptions): Promise<(MapResult | AppMapFailure)[]>;
  /** Fast Phase-1 structural skeleton (`POST /v1/skeleton`): partitions, balances, and names modules before full recovery. */
  skeleton(input: SkeletonSingleInput, options?: RequestOptions): Promise<SkeletonResult>;
  skeleton(input: SkeletonAppInput, options?: RequestOptions): Promise<SkeletonAppResult>;
  skeleton(input: SkeletonInput, options?: RequestOptions): Promise<SkeletonResult | SkeletonAppResult>;
};
type AssetField = 'code' | 'filename' | 'sourcemap' | 'prior' | 'modulePlan' | 'priorityModuleId' | 'verifyParity' | 'parityHarness' | 'functionProbes';
export type AppMapInput = Omit<MapInput, AssetField> & { assets: Pick<MapInput, AssetField>[] };
export type AppMapFailure = Data & { ok: false; filename: string; error: string; attempts?: Data[] };
