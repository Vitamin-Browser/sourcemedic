/** The Node side of the service called in-process: what `node_rpc_pool.py` asks warm
 * `ast_rpc_daemon.mjs` processes for, by the same command names, without a child process.
 *
 * Every call crosses a JSON boundary both ways, as it does between Python and the daemon: parameters
 * are what Python would have sent (`undefined` values as `null`) and results are fresh copies, so
 * no state is shared between a caller and the handlers. A handler that throws raises a
 * `RuntimeError` with its message, as the Python pool does.
 */
import { dispatch } from './ast_rpc_daemon.mjs';
import { PyError } from './py_semantics.mjs';

const undefinedAsNull = (_key, value) => (value === undefined ? null : value);

export class LocalRpc {
  /** `call(method, params)` → the handler's result (a promise). */
  async call(method, params = {}) {
    const request = JSON.parse(JSON.stringify(params ?? {}, undefinedAsNull));
    // Preserve live in-process index resolvers (e.g. Cloudflare D1 unit index) whose
    // `lookup`/`files`/`publish` functions do not survive JSON serialization.
    if (Array.isArray(params?.indexes) && Array.isArray(request?.indexes)) {
      request.indexes = params.indexes.map((spec, i) =>
        (spec && typeof spec.lookup === 'function' ? spec : request.indexes[i]));
    }
    let result;
    try {
      result = await dispatch(method, request);
    } catch (error) {
      throw new PyError('RuntimeError', String(error?.message || error));
    }
    if (result === undefined) throw new PyError('KeyError', "'result'");
    return JSON.parse(JSON.stringify(result));
  }

  close() {}
}

let shared = null;

/** The process-wide in-process RPC (`node_rpc_pool.get_rpc_pool()`). */
export function getRpcPool() {
  shared ??= new LocalRpc();
  return shared;
}
