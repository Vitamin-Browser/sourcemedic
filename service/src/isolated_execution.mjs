/** OS boundary for every execution of submitted or generated code.
 * node:vm is an instrumentation convenience inside this boundary, never the boundary itself.
 * Missing Bubblewrap, namespaces, or resource limits are errors; there is no host fallback.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const isIsolatedWorker = () => process.env.SOURCEMEDIC_ISOLATED_WORKER === '1'
  && process.argv[1] === '/app/src/isolated_execution_worker.mjs';

export function runIsolated(operation, payload, { timeoutMs = 10000 } = {}) {
  if (process.platform !== 'linux') throw new Error('isolation_unavailable: Linux Bubblewrap is required for code execution');
  const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
    '--setenv', 'SOURCEMEDIC_ISOLATED_WORKER', '1'];
  for (const dir of ['/usr', '/lib', '/lib64', '/bin']) {
    if (fs.existsSync(dir)) args.push('--ro-bind', dir, dir);
  }
  args.push('--dir', '/app', '--ro-bind', path.join(ROOT, 'src'), '/app/src',
    '--ro-bind', path.join(ROOT, 'node_modules'), '/app/node_modules',
    '--dir', '/run', '--ro-bind', process.execPath, '/run/sourcemedic-node',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/tmp', '--',
    '/usr/bin/prlimit', '--as=4294967296', '--cpu=5', '--nofile=64', '--nproc=64', '--fsize=16777216', '--',
    '/run/sourcemedic-node', '--max-old-space-size=128', '--max-semi-space-size=16', '--disable-wasm-trap-handler',
    '/app/src/isolated_execution_worker.mjs');
  const input = JSON.stringify({ operation, payload });
  if (Buffer.byteLength(input) > 16 * 1024 * 1024) throw new Error('isolation_input_too_large');
  const result = spawnSync('/usr/bin/bwrap', args, {
    input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, timeout: Math.min(30000, Math.max(100, timeoutMs)),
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
