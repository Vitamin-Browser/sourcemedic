import type { MapInput, MapResult, createClient } from './index.js';

export type AppAsset = { path: string; code: string; url?: string; sourcemap?: string };
export type Collected = { assets: AppAsset[]; skipped: { path?: string; url?: string; reason: string }[]; inline_scripts?: number;
  /** The page shell: the fetched HTML, or index.html at the root of a build directory. */
  page?: { html: string; url?: string } };
export function sourceMappingURL(code: string): string | null;
export function safeRelative(value: string): string;
export function moduleImports(code: string, base: string): string[];
/** Scripts under a build directory, with the map each one points to or sits next to. */
export function collectFromDirectory(root: string, options?: { maxAssets?: number }): Promise<Collected>;
/** Scripts a page loads statically (script tags, module preloads, literal imports), same origin only. */
export function collectFromUrl(pageUrl: string, options?: { fetch?: typeof globalThis.fetch; maxAssets?: number }): Promise<Collected>;
export function mapAssets(client: ReturnType<typeof createClient>, assets: AppAsset[], options?: {
  concurrency?: number; options?: Omit<MapInput, 'code' | 'filename' | 'sourcemap'>; page?: { html?: string; url?: string };
  onResult?: (asset: AppAsset, result: MapResult | { ok: false; filename: string; error: string }, index: number) => void;
}): Promise<(MapResult | { ok: false; filename: string; error: string })[]>;
/** Writes annotated scripts, `.map` files, `sources/` and `sourcemedic-report.json`. */
export function writeMapOutput(outDir: string, assets: AppAsset[], results: unknown[], extra?: Record<string, unknown>):
  Promise<{ schema_version: 'sourcemedic.app-map.v1'; assets: Record<string, unknown>[]; summary: Record<string, number> }>;
