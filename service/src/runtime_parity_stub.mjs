/** Worker-runtime stub for `runtime_parity_verifier.mjs` (requires Bubblewrap + `node:vm`). */

export function checkRuntimeParity() {
  return {
    ok: false,
    passed: false,
    error: 'isolation_unavailable: Cloudflare Workers do not support runtime parity execution',
  };
}
