# Athelas and SourceMedic handoff

The standalone repository owns the shared verification runtime, inference
client, and prompt contract. The active recovery lab, training recipes, datasets and development evaluations now live in `research/` in this repository. Historical collection provenance remains available from Vitamin as an explicit external input. While
Vitamin retains local runtime copies, it compares them with a pinned SourceMedic
commit. When updating that pin, inspect the differences first and bring over
only the reviewed runtime changes. Keep local fixes in a patch or commit while
deciding whether they belong upstream. Changes in either repo require an
explicit update to the other checkout.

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

