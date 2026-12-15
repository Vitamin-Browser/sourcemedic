/** Cloudflare Workers & Node-compatible entrypoint for SourceMedic's static verifier,
 * structural restoration service, OpenAI-compatible model client, and unit fingerprinting.
 *
 * Uses `#isolated-execution` (stubbed under `workerd`/`worker` conditions) and omits `PiClient`
 * so zero `child_process`, `vm`, or filesystem lock dependencies enter a Worker bundle.
 */

export {
  verifyContribution,
  verifyContributionRpc,
  ContributionBodyError,
  CONTRIBUTION_LIMITS,
} from './contribution_verifier.mjs';
export {
  MapService,
  BadRequestError,
  PayloadTooLargeError,
  validateMapRequest,
  validateAppRequest,
} from './map_service.mjs';
export {
  OpenAICompatClient,
  ModelClient,
  ContextWindowExceededError,
  ModelTimeoutError,
  OPTIONAL_FIELD_STAGES,
  DEFAULT_HF_MODEL,
} from './openai_compat_client.mjs';
export {
  FingerprintIndex,
  fingerprint,
  wireCandidates,
  similarity,
  makeEntry,
} from './unit_fingerprint.mjs';
