/** OS boundary for every execution of submitted or generated code.
 * node:vm is an instrumentation convenience inside this boundary, never the boundary itself.
 * Missing Bubblewrap, namespaces, or resource limits are errors; there is no host fallback.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Installed as a dependency, the runtime's packages may be hoisted into the node_modules that holds
// it. The worker at /app/src resolves /app/node_modules first, then /node_modules.
const OWN_NODE_MODULES = path.join(ROOT, 'node_modules');
const HOIST_NODE_MODULES = (() => {
  for (let dir = path.dirname(ROOT); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(dir) === 'node_modules') return dir;
  }
  return null;
})();

// What an embedder module needs to load inside the boundary, bound read-only at its host path: its
// directory, the node_modules it resolves from, and the targets of linked packages there (Node
// follows their real paths).
function embedderMounts(moduleDir) {
  const dir = fs.realpathSync(moduleDir);
  const mounts = new Set([dir]);
  for (let d = dir; d !== path.dirname(d); d = path.dirname(d)) {
    const nm = path.join(d, 'node_modules');
    if (!fs.existsSync(nm)) continue;
    const real = fs.realpathSync(nm);
    mounts.add(real);
    for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const entries = entry.name.startsWith('@') && entry.isDirectory()
        ? fs.readdirSync(path.join(real, entry.name), { withFileTypes: true }).map((e) => [path.join(real, entry.name, e.name), e])
        : [[path.join(real, entry.name), entry]];
      for (const [full, e] of entries) {
        if (e.isSymbolicLink()) { try { mounts.add(fs.realpathSync(full)); } catch {} }
      }
    }
    break;
  }
  return [...mounts];
}

export const isIsolatedWorker = () => process.env.SOURCEMEDIC_ISOLATED_WORKER === '1'
  && process.argv[1] === '/app/src/isolated_execution_worker.mjs';

/** Run `operation` in a fresh Bubblewrap sandbox. `moduleDir` (operation 'module' only) lets an
 * embedder run an exported function of its own module file in that directory instead of one of the
 * runtime's: the directory and its node_modules are bound read-only at their host paths. */
export function runIsolated(operation, payload, { timeoutMs = 10000, moduleDir = null } = {}) {
  // SOURCEMEDIC_ISOLATION=off: behave as on a platform without Bubblewrap (tests that must give the
  // same answers on macOS and Linux; it only ever turns execution off).
  if (process.platform !== 'linux' || process.env.SOURCEMEDIC_ISOLATION === 'off') throw new Error('isolation_unavailable: Linux Bubblewrap is required for code execution');
  const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
    '--setenv', 'SOURCEMEDIC_ISOLATED_WORKER', '1'];
  for (const dir of ['/usr', '/lib', '/lib64', '/bin']) {
    if (fs.existsSync(dir)) args.push('--ro-bind', dir, dir);
  }
  args.push('--dir', '/app', '--ro-bind', path.join(ROOT, 'package.json'), '/app/package.json', '--ro-bind', path.join(ROOT, 'src'), '/app/src');
  if (fs.existsSync(OWN_NODE_MODULES)) args.push('--ro-bind', OWN_NODE_MODULES, '/app/node_modules');
  if (HOIST_NODE_MODULES) args.push('--ro-bind', HOIST_NODE_MODULES, '/node_modules');
  const embedderArgs = [];
  if (moduleDir) {
    if (operation !== 'module' || !path.isAbsolute(moduleDir) || !fs.statSync(moduleDir).isDirectory()) {
      throw new Error('invalid_module_dir');
    }
    // After the private /tmp, so an embedder directory under /tmp stays visible.
    for (const mount of embedderMounts(moduleDir)) embedderArgs.push('--ro-bind', mount, mount);
    embedderArgs.push('--setenv', 'SOURCEMEDIC_MODULE_DIR', fs.realpathSync(moduleDir));
  }
  const wallTimeoutMs = Math.min(30000, Math.max(100, timeoutMs));
  // webcrack runs multi-threaded V8 JIT/GC + Babel 7 parse/transform/sourcemap generation on
  // 100-300 KB obfuscated bundles (while keeping its inner vm.runInContext decoder sandbox capped
  // at 500ms); `--cpu=5` sums all V8 threads and randomly triggers SIGKILL (exit 137) mid-parse.
  const isWebcrack = operation === 'webcrack';
  const cpuLimitSec = isWebcrack ? Math.min(30, Math.max(20, Math.ceil(wallTimeoutMs / 1000) * 2)) : 5;
  const maxOldSpaceMb = isWebcrack ? 256 : 128;
  args.push('--dir', '/run', '--ro-bind', process.execPath, '/run/sourcemedic-node',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', ...embedderArgs, '--chdir', '/tmp', '--',
    '/usr/bin/prlimit', '--as=4294967296', `--cpu=${cpuLimitSec}`, '--nofile=64', '--nproc=64', '--fsize=16777216', '--',
    '/run/sourcemedic-node', `--max-old-space-size=${maxOldSpaceMb}`, '--max-semi-space-size=16', '--disable-wasm-trap-handler',
    '/app/src/isolated_execution_worker.mjs');
  const input = JSON.stringify({ operation, payload });
  if (Buffer.byteLength(input) > 16 * 1024 * 1024) throw new Error('isolation_input_too_large');
  const result = spawnSync('/usr/bin/bwrap', args, {
    input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, timeout: wallTimeoutMs,
    maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL',
  });
  if (result.error || result.status !== 0) {
    throw new Error(`isolated_execution_failed: ${result.error?.code || result.signal || result.status}: ${String(result.stderr || '').slice(-300)}`);
  }
  let response;
  try { response = JSON.parse(result.stdout); } catch { throw new Error('isolated_execution_invalid_response'); }
  if (!response.ok) throw new Error(`isolated_execution_failed: ${response.error}`);
  return response.result;
}
