import type { ExtractedSources, MapInput, MapResult, PageContext, createClient } from './index.js';
export { extractSources } from './index.js';

export type AppAsset = { path: string; code: string; url?: string; sourcemap?: string; inline?: boolean; inlineIndex?: number };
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
export function extractInlineScripts(html: string, options?: { minChars?: number }): AppAsset[];
export function findBrowserBinary(): string | null;
/** Scripts under a build directory (plus inline `<script>` blocks from `index.html` by default). */
export function collectFromDirectory(root: string, options?: { maxAssets?: number; includeInline?: boolean }): Promise<Collected>;
/** Capture a live URL via headless Chromium/Chrome CDP: dynamic chunks, rendered DOM, API schemas, and 640x400 JPEG screenshot. */
export function collectFromUrlBrowser(pageUrl: string, options?: {
  browserPath?: string | null; maxAssets?: number; includeInline?: boolean; timeoutMs?: number; waitAfterLoadMs?: number;
}): Promise<Collected>;
/** Collect scripts from a URL: uses headless Chromium/Chrome by default (`browser: 'auto'`), falling back to static fetch. */
export function collectFromUrl(pageUrl: string, options?: {
  fetch?: typeof globalThis.fetch; maxAssets?: number; browser?: 'auto' | boolean | string; includeInline?: boolean;
  timeoutMs?: number; waitAfterLoadMs?: number;
}): Promise<Collected>;
export type PriorLookup = PriorOutput | ((path: string) => { code: string; source_map: Record<string, unknown> } | null | undefined);
export function mapAssets(client: ReturnType<typeof createClient>, assets: AppAsset[], options?: {
  concurrency?: number;
  options?: Omit<MapInput, 'code' | 'filename' | 'sourcemap'>;
  page?: PageContext;
  screenshotDataUrl?: string;
  onResult?: (asset: AppAsset, result: MapResult | { ok: false; filename: string; error: string }, index: number) => void;
  /** An earlier run (`loadPriorOutput`) or lookup function: each script it recovered is sent as `prior`. */
  prior?: PriorLookup;
  /** Map the assets in one app request (default true; falls back per asset on HTTP 400/404/405/413 or > maxAppBytes). */
  app?: boolean;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  maxAppBytes?: number;
}): Promise<(MapResult | { ok: false; filename: string; error: string })[]>;
export type PriorOutput = { find(path: string): { code: string; source_map: Record<string, unknown> } | null; size: number };
/** The recovered maps an earlier `writeMapOutput` run wrote, matched by path (content hashes in file names ignored). */
export function loadPriorOutput(dir: string): Promise<PriorOutput>;
/** Writes annotated scripts, `.map` files, `sources/`, optional `devtools-overrides/`, and `sourcemedic-report.json`. */
export function writeMapOutput(outDir: string, assets: AppAsset[], results: unknown[], extra?: Record<string, unknown>):
  Promise<{ schema_version: 'sourcemedic.app-map.v1'; assets: Record<string, unknown>[]; summary: Record<string, number>; devtools_overrides_dir?: string }>;
