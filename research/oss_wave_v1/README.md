# Broad OSS source reconstruction, first wave

For the current scope-qualified curriculum and checked inference loop, see
[the learning method](../../docs/research/source-learning-method.md). The
numbers below describe the initial slice; `status.json` records current coverage.
The active private `dataset` alias points to the current immutable revision.
Use a new `--output` directory when assembling another revision.

This pipeline creates production-build-to-source-body pairs from independently
maintained OSS applications. It replaces the single-app naming-only data recipe
for the next source-output candidate. It does not replace V11's production API.

`manifest.json` freezes 24 app families and whole-family train/dev/held-out
assignments before examples are generated. Canonical repositories, pinned
revisions, licenses, aliases and prior-use checks are recorded. The history
audit spans the full Vitamin project catalogs and previous Athelas collections.
Shared tools/libraries can recur; a renamed/forked application cannot become a
fresh family. Fine-tuning separation does not prove that a public app was absent
from the base model's pretraining.

`status.json` reports actual per-app progress. Reserved apps are not counted as
working builds. The first assembled slice has 3,514 training examples across
eight families, 1,046 development examples across two other families, and 600
held-out examples from a further family. Two native-built apps have too little
aligned source coverage to count as qualified dataset families. These numbers
are source-data coverage, not restored-app success rates.

The pipeline runs from the repository root:

1. `python3 research/scripts/audit_oss_candidates.py` audits candidate identities
   against all recorded history; `prepare_oss_wave.py` freezes the split.
2. `python3 research/scripts/acquire_oss_wave.py` acquires complete pinned trees
   with file and license hashes, bounded extraction and explicit failures.
3. `python3 research/scripts/build_oss_native.py --workers 1` installs actual
   dependencies and invokes native production compilers with private maps.
   Recipes record any configuration overlays, exact tool versions and lock
   hashes. Installation lifecycle scripts are disabled. The sandbox exposes no
   host credentials and production compilation runs without network access.
   Native builds omit non-emitting lint/format/type-check stages; workspace
   compilation needed to produce real dependencies still runs.
4. `node research/scripts/extract_oss_reconstruction.mjs` aligns source-map
   content hashes to unique pinned first-party files and extracts complete
   function/module source bodies. Vendor-only maps, generated declarations,
   ambiguous matches, weak mappings and oversized units are excluded.
5. `python3 research/scripts/assemble_oss_reconstruction.py` deduplicates prompts,
   excludes conflicting targets and cross-split copies, caps family/file/unit
   contributions and gives each training family equal loss mass. No source map,
   original path, repository identity or teacher source enters model inputs.
   JSON escaping and both prompt/target sizes are bounded without truncation.
6. `python3 research/scripts/report_oss_wave.py` refreshes coverage from per-app
   receipts and retains original license notices beside the private dataset.
7. `python research/scripts/check_oss_reconstruction.py --dataset
   .local/oss-wave-v1/dataset` renders every training row using the actual model
   tokenizer and checks context limits and source-weighted, family-balanced loss.
8. `python research/scripts/check_oss_learning.py --dataset
   .local/oss-wave-v1/dataset --output PRIVATE_CANARY_RUN` checks that fresh-base
   LoRA training can learn 16 real training examples and save/reload full state
   with matching likelihood. This is training machinery validation, never a
   quality benchmark. Its temporary persistent checkpoint is deleted.
9. `python research/scripts/train_oss_reconstruction.py --dataset
   .local/oss-wave-v1/dataset --canary PRIVATE_CANARY_RUN/report.json --output
   PRIVATE_FIT_RUN` freezes exact inputs and runs a fresh-base source-output fit.
   Rendering and learning/reload gates must pass first. Superseded recovery
   checkpoints are deleted. No rejected V13 parent or toy rehearsal is used.

Use the supported Node/Python environments. Large builds and extraction should
run sequentially with memory/CPU limits appropriate to the shared host. All
maps, captures, original trees, model responses and training outputs stay in
ignored local directories, outside public package artifacts.

The initial slice uses native production transformations, including real
framework compilation and minification. Compiler strength varies: Actual's
native build explicitly preserves identifiers. Do not label every native pair
as obfuscated or Closure-compiled. Additional compiler stress profiles require
composed authored-source maps and their own build/behavior qualification; they
do not increase the count of independent apps.

Source-map alignment is evidence for supervised pairing, not runtime equivalence
of isolated fragments. No positive fragment runtime/RL reward is assigned from
alignment alone. Modules can depend on context outside their emitted carriers.
Names, paths, comments, type annotations and original architecture are not
uniquely invertible through optimization.

Evaluate new candidates with the [source-output benchmark](../benchmarks/oss_source/README.md).
Its executable callable track is implemented; whole-project rebuild, browser
journey coverage and blind readability review remain distinct release work.
