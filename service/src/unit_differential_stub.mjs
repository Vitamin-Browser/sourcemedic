/** Worker-runtime stub for `unit_differential.mjs` (requires Bubblewrap + `node:vm`). */

export function verifyUnitDifferential() {
  return {
    ok: false,
    passed: false,
    error: 'isolation_unavailable: Cloudflare Workers do not support unit differential execution',
  };
}
