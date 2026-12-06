# Athelas and SourceMedic handoff

The standalone repository owns the shared verification runtime, inference
client, and prompt contract. The active recovery lab, training recipes, datasets
and development evaluations live in `research/` in this repository. Historical
collection provenance remains available from Vitamin as an explicit external
input.

## Embedding SourceMedic in another server

The whole heal contract lives in
[service/src/heal_service.py](../service/src/heal_service.py): request
validation, mock results, inference, verification, and the guard that a
verified response carries the requested checks. The standalone
[server](../service/scripts/server.py) only adds HTTP, authentication, limits
and metrics. A server that hosts other models next to SourceMedic, such as
Vitamin's Sliverback server, should do the same:

```python
from heal_service import BadRequestError, HealService, PayloadTooLargeError, check_runtime_isolation

heal = HealService(get_client=lambda: my_athelas_client, max_tokens=2048,
                   provenance={"checkpoint": checkpoint, "backend": backend, "base_model": model},
                   isolation=check_runtime_isolation())
result = heal.heal(body)  # 400 on BadRequestError, 413 on PayloadTooLargeError, 422 when result["ok"] is False
```

Embedders get heal changes by syncing `service/src`, never by editing a local
copy of the handler.

## Keeping Vitamin in sync

Vitamin pins a SourceMedic commit and keeps copies of every file in
`service/src`, the standalone server, the npm client and the runtime lockfile.
From the Vitamin checkout, `python3 scripts/sync_sourcemedic.py --upstream
<sourcemedic clone> --commit <sha>` updates the copies and the pin together. It
refuses to run if any Vitamin copy has local edits relative to the current pin.
Bring those edits upstream first, or rerun with `--force` after reviewing them.
`scripts/check_sourcemedic_drift.py` checks the same set of files in CI.

## Model compatibility record

[The compatibility record](../service/config/athelas-compatibility.json)
starts in `pending` status. After the Hugging Face artifact is available and
has passed a clean-install smoke test, set it to `verified` and fill in these
objects:

| Object | Fields |
| --- | --- |
| `checkpoint` | `repository`, full Hub commit `revision`, `artifact_kind`, `base_model`, `base_model_revision`, and `tokenizer_revision` |
| `runtime` | Tested SourceMedic Git `commit`, npm `client_version`, `prompt_version`, and `manifest_version` |
| `verification` | Test `date`, serving `backend` and `backend_version`, and a `run_url` or repository path to evidence for the clean-install heal |

Use the runtime commit that was actually tested. Include the serving command in
the deployment guide and link it from the Hugging Face model card. The
verification evidence should show a complete heal and its static verification
result. If you request runtime parity, record the probes and result as well.

When training needs a prompt or manifest change, land the reviewed runtime
change, test it with the exported checkpoint, then update the model compatibility
record and Vitamin's runtime pin. A client release can reuse a previously
verified runtime and checkpoint combination.

## Release checklist for a trained checkpoint

1. Freeze the candidate: record the Tinker checkpoint, base model and the
   SourceMedic runtime commit, prompt version and manifest version it was
   evaluated with.
2. Run the one-shot sealed held-out evaluation and complete the two-rater human
   readability review of the blinded packets before marking the checkpoint as
   promoted. Do not tune against the held-out set afterwards.
3. Export the adapter and merged weights to Hugging Face with tokenizer files
   and a model card. Pin the full Hub commit.
4. Serve the export with vLLM using the documented command and confirm parity
   with the Tinker sampler on a small development slice: the same prompts at
   temperature 0 should give the same verified heals, or the differences should
   be explained.
5. Run a clean-install heal through the npm client against that vLLM server and
   keep the response as evidence. Include runtime parity if the release claims it.
6. Fill in the compatibility record above with status `verified`, add the
   serving command to the deployment guide, point
   `service/config/release_manifest.json` and the default backend at the public
   artifact, and update Vitamin's runtime pin.
7. Release the npm client as a stable version so it publishes to `latest`.

