type Data = Record<string, unknown>;
export type HealInput = ({ code: string; html?: never } | { html: string; code?: never }) & {
  filename?: string; manifestOnly?: boolean; verifyParity?: boolean; parityHarness?: string;
  functionProbes?: { target: string; args: unknown[]; resultArgs?: unknown[] }[];
  pinnedSymbols?: Record<string, string>; pinnedVirtualPath?: string; maxSegments?: number; maxSubSlices?: number;
};
export type HealResult = Data & {
  ok: true; complete: true; status: 'verified'; schema_version: 'sourcemedic.heal.v1';
  verification: Data & { static_rename_checks: 'passed' }; code?: string;
} & ({ unbundled?: false; manifest: Data } | {
  unbundled: true; modules: unknown[]; manifests_by_module: Record<string, unknown>;
});
/** One shipped JavaScript asset; `sourcemap` is the map it shipped with, if any. */
export type MapInput = {
  code: string; filename?: string; sourcemap?: string | Data;
  /** auto (default): native map if it checks out, else recovered, else normalized. */
  mode?: 'auto' | 'native' | 'recovered' | 'normalized'; nativeMinCoverage?: number;
  useCsp?: boolean; maxSegments?: number; maxSubSlices?: number; pinnedSymbols?: Record<string, string>;
  pinnedVirtualPath?: string; verifyParity?: boolean; parityHarness?: string;
  functionProbes?: { target: string; args: unknown[]; resultArgs?: unknown[] }[];
};
export type SourceMapV3 = Data & {
  version: 3; sources: string[]; sourcesContent?: (string | null)[]; names: string[]; mappings: string; file?: string;
};
export type MapResult = Data & {
  ok: true; schema_version: 'sourcemedic.map.v1'; filename: string;
  /** native: the asset's own map; recovered: healed code; normalized: deobfuscated and formatted, original names. */
  origin: 'native' | 'recovered' | 'normalized';
  /** Generated file: the shipped asset, byte for byte. */
  source_map: SourceMapV3;
  report: Data & { coverage?: number; identifier_coverage?: number };
  attempts: Data[];
};
export class SourceMedicError extends Error {
  constructor(code: string, message: string, status?: number, cause?: unknown, requestId?: string);
  code: 'rejected' | 'http' | 'mock' | 'transport' | 'invalid_response' | (string & {});
  status?: number; requestId?: string;
}
export function createClient(options?: {
  baseUrl?: string; apiKey?: string; timeoutMs?: number;
  /** Automatic retries for HTTP 429/503, which the service returns before inference starts. Default 2. */
  retries?: number; fetch?: typeof globalThis.fetch;
}): {
  health(options?: { signal?: AbortSignal }): Promise<Data & { ok: true; models: Record<string, Data> }>;
  heal(input: HealInput, options?: { signal?: AbortSignal }): Promise<HealResult>;
  /** A source map for one shipped asset. Works against a mock-mode service (origin native or normalized). */
  map(input: MapInput, options?: { signal?: AbortSignal }): Promise<MapResult>;
};
