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
};
