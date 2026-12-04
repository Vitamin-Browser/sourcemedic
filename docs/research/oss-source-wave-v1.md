# Broad OSS source reconstruction: implemented first slice

This describes the initial experiment. Its source candidate was rejected and
deleted after scoring 58/61 behavior passes against base's 59/61. The current
scope-qualified data, repair harness and next training cycle are documented in
[the learning method](source-learning-method.md).

The next candidate learns complete authored function/module bodies from real
production JavaScript, rather than a single app's rename manifests. Canonical
sources, pinned revisions, family splits and prior-use checks are recorded in
[the wave manifest](../../research/oss_wave_v1/manifest.json).

The first slice has 24 reserved app families, 22 acquired source trees and 13
successful native production builds. Eleven families have enough exact-source
alignment to qualify for the assembled corpus. There are 28,306 raw aligned
pairs; balancing and quality filters select 3,514 train examples from eight
apps, 1,046 development examples from two other apps, and 600 held-out examples
from Docmost. Cinny and SVG Path Editor have low aligned-source coverage and
are excluded from the representative SFT family counts. The callable benchmark
can still report its single qualified SVG function with that limitation explicit.

All inputs come from emitted code and public compiled imports. Authored targets,
private source maps, paths and source provenance remain on the teacher/grading
side. Exact prompt conflicts and cross-split copies are excluded. Per-file,
per-family and unit-type caps prevent one large app from supplying the entire
dataset. Each training family receives equal total loss mass. No old synthetic
rehearsal rows are mixed into this fit.

Every selected training row passed actual tokenizer/context/loss-mask validation;
five oversized complete conversations were excluded without truncation. A
separate fresh-base canary learned 16 real training examples in eight updates:
fixed-batch weighted loss fell from 0.553717 to 0.199209 (64.0%). Full optimizer
state was saved and reloaded, reproducing the post-update loss exactly. The
temporary persistent checkpoint was deleted. This validates training machinery,
not generalization.

A fresh-base rank-32 LoRA source-output fit completed one epoch / 220 updates at
a peak learning rate of 1.5e-4. It did not initialize from a rejected V13 pilot or
change V11 production. Its final behavior result was 58/61, with all 61 source
responses compiling. The candidate failed to beat base and failed two
development repair loops, so its persistent state and sampler were deleted.
Superseded training-data revisions were removed. The next cycle uses cleaner
scope alignment, explicit effects, repair supervision and a lower learning rate.

## Benchmark change and baseline result

The [source-output protocol](../../research/benchmarks/oss_source/README.md)
tests returned source, rather than only naming overlap. The implemented first
track has 61 closed synchronous functions: 20 ChartDB, 20 Dashy, one SVG Path
Editor and 20 Docmost cases. Qualification requires authored/compiled behavioral
agreement, deterministic nonconstant successful observations and a detected
semantic code mutation. Candidate execution always uses the existing OS sandbox.
There are no exact training-carrier collisions in this frozen case set.

The grader accepts ordinary function expressions, declarations, exported
declarations and const-assigned functions, including accompanying erased type
declarations. Both models' saved responses were graded with the same corrected
harness. Earlier responses were reused where model inputs were identical.

| Measure | Base Inkling Mini | Athelas V11 |
| --- | ---: | ---: |
| Accepted closed source units | 60/61 | 55/61 |
| Passed frozen behavior probes | 59/61 | 44/61 |
| ChartDB behavior | 19/20 | 11/20 |
| Dashy behavior | 20/20 | 13/20 |
| SVG Path Editor behavior | 1/1 | 1/1 |
| Docmost behavior | 19/20 | 19/20 |

Both used temperature/effort zero, one response per case and an 8,192-token
generation budget. V11 was trained for another output protocol, so this measures
protocol transfer as well as code recovery. Base's better result is a reason to
train the new source candidate from base, rather than assume that V11's naming
advantage carries over. [Machine-readable results](../../benchmarks/results/oss-source-callable-v1.json).

This track selects functions that work without external module/receiver
dependencies and uses finite generic probes. It is not representative coverage
of a whole production SPA. Blinded readability/semantic suitability review is
prepared privately but unreviewed. Whole-project reconstruction, imports/assets,
reflective dispatch and browser journeys remain separate release requirements.
None of these results demonstrates reliable arbitrary-SPA recovery.

## Embeddings comparison

The completed legacy comparison scores the same 1,666 observable bindings for
both models. Chunk cosine is 0.941986 for V11 and 0.918018 for base; untouched
input is already 0.912276. V11 is higher across all eight legacy synthetic
families. The equal-family gap is 0.022346, with an exploratory family-bootstrap
95% percentile interval of [0.015900, 0.027153]. These are conditional statistics
on existing families, not population generalization evidence.

The embedder ranked the acceptable alternative above the incorrect alternative
on only one of seven sanity calibration pairs. Its scores therefore remain
diagnostic and are not correctness percentages. V11's old naming F1 advantage
(30.2% versus 2.0%) and cosine advantage do not establish better source-output
reconstruction, as the new behavior comparison illustrates.

See [pipeline commands and limits](../../research/oss_wave_v1/README.md) and
[per-app status](../../research/oss_wave_v1/status.json). Originals, maps, complete
responses, review keys, checkpoints and generated datasets stay outside public
package artifacts. Bounded Standard Notes and ToolJet acquisitions remain
pending; their incomplete downloads were removed.
