type Data = Record<string, unknown>;
/** The page a script runs in: its HTML (rendered DOM preferred) and URL. Used for DOM trigger & UI conditioning. */
export type PageContext = { html?: string; url?: string };
/** One shipped JavaScript asset; `sourcemap` is the map it shipped with, if any. */
export type MapInput = {
  code: string;
  filename?: string;
  sourcemap?: string | Data;
  /** auto (default): native map if it checks out, else whole-bundle structural recovery, else Layer-1 normalized map. */
  mode?: 'auto' | 'native' | 'recovered' | 'normalized';
  nativeMinCoverage?: number;
  page?: PageContext;
  screenshotDataUrl?: string;
  verifyParity?: boolean;
  parityHarness?: string;
  functionProbes?: { target: string; args: unknown[]; resultArgs?: unknown[] }[];
  maxClusterUnits?: number;
  maxRevisits?: number;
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
  schema_version: 'sourcemedic.map.v1';
  filename: string;
  /** native: the asset's own map; recovered: whole-bundle structurally restored code; normalized: Layer-1 lifted fallback. */
  origin: 'native' | 'recovered' | 'normalized';
  /** Generated file: the shipped asset, byte for byte. */
  source_map: SourceMapV3;
  report: Data & { coverage?: number; identifier_coverage?: number };
  attempts: Data[];
};
export class SourceMedicError extends Error {
  constructor(code: string, message: string, status?: number, cause?: unknown, requestId?: string);
  code: 'rejected' | 'http' | 'transport' | 'invalid_response' | (string & {});
  status?: number;
  requestId?: string;
}
export function createClient(options?: {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  /** Automatic retries for HTTP 429/503, which the service returns before inference starts. Default 2. */
  retries?: number;
  fetch?: typeof globalThis.fetch;
}): {
  health(options?: { signal?: AbortSignal }): Promise<Data & { ok: true; models: Record<string, Data> }>;
  /** Whole-bundle structural restoration -> validated Source Map v3 for one shipped asset. */
  map(input: MapInput, options?: { signal?: AbortSignal }): Promise<MapResult>;
};
