/** Pinned SourceMedic release selection shared by the standalone CLI and server (port of
 * `model_release.py`). */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDict, parsePyFloat, PyError } from './py_semantics.mjs';

const manifestUrl = new URL('../config/release_manifest.json', import.meta.url);
export const DEFAULT_RELEASE_MANIFEST = manifestUrl.protocol === 'file:' ? fileURLToPath(manifestUrl) : '';
export const DEFAULT_HF_MODEL = 'Vitamin-Browser/athelas-26b';
export const DEFAULT_TINKER_BASE_MODEL = 'thinkingmachines/Inkling-2-Mini:peft:65536:free';

function readJson(path) {
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}

export function loadReleaseManifest(releaseManifest = null) {
  const path = releaseManifest ? String(releaseManifest) : DEFAULT_RELEASE_MANIFEST;
  try {
    const data = readJson(path);
    return isDict(data) ? data : {};
  } catch {
    return {};
  }
}

export function resolveHfModel(model = '', { releaseManifest = null } = {}) {
  const explicit = String(model || '').trim();
  if (explicit && explicit.toLowerCase() !== 'auto') return explicit;
  const manifest = loadReleaseManifest(releaseManifest);
  const hf = isDict(manifest.huggingface) ? manifest.huggingface : {};
  const repo = String(hf.repo || '').trim();
  return repo || DEFAULT_HF_MODEL;
}

export function resolveDefaultEffort(effort = null, { releaseManifest = null } = {}) {
  if (effort !== null && effort !== undefined) {
    const value = parsePyFloat(effort);
    if (value === null) throw new PyError('ValueError', `could not convert string to float: '${effort}'`);
    return value;
  }
  const manifest = loadReleaseManifest(releaseManifest);
  const defaults = isDict(manifest.defaults) ? manifest.defaults : {};
  const raw = defaults.effort;
  if (raw === null || raw === undefined) return 0.0;
  const value = typeof raw === 'boolean' ? Number(raw) : parsePyFloat(raw);
  return value === null ? 0.0 : value;
}

export function resolveAthelasCheckpoint(checkpoint = '', {
  backend = 'tinker', releaseManifest = null, allowBaseModel = false,
} = {}) {
  let explicit = String(checkpoint || '').trim();
  if (!explicit && backend === 'tinker' && !allowBaseModel) {
    explicit = String(process.env.SOURCEMEDIC_CHECKPOINT || process.env.TINKER_CHECKPOINT || '').trim();
  }
  if (explicit || backend !== 'tinker' || allowBaseModel) return explicit;
  const path = releaseManifest ? String(releaseManifest) : DEFAULT_RELEASE_MANIFEST;
  try {
    const value = readJson(path).checkpoints['athelas-26b'];
    if (typeof value !== 'string' || !value.startsWith('tinker://')) throw new Error('invalid Athelas checkpoint');
    return value;
  } catch (error) {
    throw new PyError('ValueError', `Cannot resolve released Athelas checkpoint from ${path}; pass --checkpoint explicitly`, { cause: error });
  }
}
