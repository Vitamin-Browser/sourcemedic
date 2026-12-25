import type { ExtractedSources, MapInput, MapResult, PageContext, createClient } from './index.js';
export { extractSources } from './index.js';

export type AppAsset = {
  path: string;
  code: string;
  url?: string;
  sourcemap?: string;
  inline?: boolean;
  inlineIndex?: number;
  modulePlan?: Record<string, unknown>[] | { modules: Record<string, unknown>[] };
  priorityModuleId?: string;
};
export type Collected = {
  assets: AppAsset[];
  skipped: { path?: string; url?: string; reason: string }[];
  capture?: 'browser' | 'fetch';
  /** Why browser capture fell back to a static fetch (`capture: 'fetch'` in auto mode). */
  browser_error?: string;
  inline_scripts?: number;
  /** The page shell: the fetched/rendered HTML, URL, and optional live browser telemetry (`ref_dom`). */
  page?: PageContext;
  /** Auto-discovered or browser-captured viewport screenshot (`data:image/...;base64,...`). */
  screenshotDataUrl?: string;
};
export function sourceMappingURL(code: string): string | null;
export function safeRelative(value: string): string;
export function moduleImports(code: string, base: string): string[];
export function recoverMojibakeBytes(bytes: Uint8Array, contentType?: string): Uint8Array;
export function isCruftScriptUrl(rawUrl: string, pageUrl?: string): boolean;
export function isCruftInlineScript(code: string): boolean;
export function isBotChallengeHtml(html: string, status?: number): boolean;
export function extractInlineScripts(html: string, options?: { minChars?: number; skipCruft?: boolean }): AppAsset[];
export function findBrowserBinary(): string | null;
/** Scripts under a build directory (plus inline `<script>` blocks from `index.html` by default). */
export function collectFromDirectory(root: string, options?: { maxAssets?: number; includeInline?: boolean }): Promise<Collected>;
/** Capture a live URL via headless Chromium/Chrome CDP: dynamic chunks, rendered DOM, API schemas, and 640x400 JPEG screenshot. */
export function collectFromUrlBrowser(pageUrl: string, options?: {
  browserPath?: string | null; maxAssets?: number; includeInline?: boolean; skipCruft?: boolean; timeoutMs?: number; waitAfterLoadMs?: number;
}): Promise<Collected>;
/** Collect scripts from a URL: uses headless Chromium/Chrome by default (`browser: 'auto'`), falling back to static fetch. */
export function collectFromUrl(pageUrl: string, options?: {
  fetch?: typeof globalThis.fetch; maxAssets?: number; browser?: 'auto' | boolean | string; includeInline?: boolean;
  skipCruft?: boolean; timeoutMs?: number; waitAfterLoadMs?: number;
}): Promise<Collected>;
export type PriorLookup = PriorOutput | ((path: string) => { code: string; source_map: Record<string, unknown> } | null | undefined);
/**
 * Why the assets were mapped one request each instead of in one whole-page request:
 * `exceeds_max_app_bytes` (the page is larger than `maxAppBytes`), `payload_too_large` (the service
 * answered 413), `whole_page_unsupported` (the service maps one asset per request: 404, 405, or a 400
 * refusing `assets`).
 */
export type WholePageFallbackReason = 'exceeds_max_app_bytes' | 'payload_too_large' | 'whole_page_unsupported';
/** Set on the returned array, and on every result of a fallback: the fallback is never silent. */
export type WholePageReport =
  | { wholePage: true; fallbackReason?: undefined; fallbackDetail?: undefined }
  | { wholePage: false; fallbackReason?: WholePageFallbackReason; fallbackDetail?: string };
export type AssetMapResult = (MapResult | { ok: false; filename: string; error: string; code?: string }) & Partial<WholePageReport>;
/** The whole-page request size sent by default: the hosted gateway's limit (16 MiB). */
export function mapAssets(client: ReturnType<typeof createClient>, assets: AppAsset[], options?: {
  concurrency?: number;
  options?: Omit<MapInput, 'code' | 'filename' | 'sourcemap'>;
  page?: PageContext;
  screenshotDataUrl?: string;
  onResult?: (asset: AppAsset, result: AssetMapResult, index: number) => void;
  /** An earlier run (`loadPriorOutput`) or lookup function: each script it recovered is sent as `prior`. */
  prior?: PriorLookup;
  /**
   * Map the assets in one whole-page request (default true). Falls back to one request per asset, and
   * reports it (`wholePage: false`, `fallbackReason`), on HTTP 413, on a service without whole-page
   * support (404/405 or a 400 refusing `assets`), or when the page is over `maxAppBytes`.
   */
  app?: boolean;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Optional client-side cap on the whole-page request (default: none; the service answers 413 when too large). */
  maxAppBytes?: number;
}): Promise<AssetMapResult[] & WholePageReport>;
export type PriorOutput = { find(path: string): { code: string; source_map: Record<string, unknown> } | null; size: number };
/** The recovered maps an earlier `writeMapOutput` run wrote, matched by path (content hashes in file names ignored). */
export function loadPriorOutput(dir: string): Promise<PriorOutput>;
/** Writes annotated scripts, `.map` files, `sources/`, optional `devtools-overrides/`, and `sourcemedic-report.json`. */
export function writeMapOutput(outDir: string, assets: AppAsset[], results: unknown[], extra?: Record<string, unknown>):
  Promise<{ schema_version: 'sourcemedic.app-map.v1'; assets: Record<string, unknown>[]; summary: Record<string, number>; devtools_overrides_dir?: string }>;
