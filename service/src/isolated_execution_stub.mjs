/** Worker-runtime stub for `isolated_execution.mjs`.
 * Cloudflare Workers cannot spawn Bubblewrap subprocesses; static restoration and contribution
 * verification run natively, while operations that require executing untrusted JS refuse cleanly.
 */

export const isIsolatedWorker = () => false;

export function runIsolated() {
  throw new Error('isolation_unavailable: Linux Bubblewrap is required for code execution');
}
