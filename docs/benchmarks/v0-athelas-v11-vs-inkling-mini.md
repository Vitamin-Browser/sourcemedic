# Synthetic v0: Athelas V11 versus base Inkling Mini

Both contenders used the same SourceMedic runtime, inputs, prompts, browser and inference limits. This is a development comparison on eight existing synthetic families and 24 compiler variants. Contender-specific training exposure remains unknown.

| Measure | Athelas V11 | Base Inkling Mini |
| --- | ---: | ---: |
| Family-averaged naming F1 | 30.2% | 2.0% |
| Family-averaged exact match | 25.3% | 0.4% |
| Family-averaged rename coverage | 55.1% | 4.2% |
| Static acceptance | 24/24 | 24/24 |
| Browser parity | 24/24 | 24/24 |

| Profile | Athelas naming F1 | Base naming F1 | Athelas unobserved / grounded | Base unobserved / grounded |
| --- | ---: | ---: | ---: | ---: |
| minified | 44.2% | 3.7% | 0/825 | 0/825 |
| compiled | 43.8% | 1.4% | 0/841 | 0/841 |
| obfuscated | 0.0% | 0.0% | 694/694 | 694/694 |

Unobserved names receive zero recovery credit. The obfuscation path can return a source map to intermediate deobfuscated code rather than the shipped bytes, so these rows limit what the naming scores establish. They are not evidence that every proposed obfuscated name is wrong. Identity output also earns zero naming credit.

The paired family-average F1 difference is 28.2 percentage points. The exploratory paired-family bootstrap interval is [22.5, 34.5] points (10,000 resamples, eight independent families). The 24 variants are correlated within families.

Runtime commit: `8a6c4d1d08441ea857e29116d74567ddb11b8eec`. Browser: `158.0.8127.107`. Temperature and effort: 0. Generation limit: 2,048 tokens. HTTP refinement: disabled. Both services used the same Tinker base-model identifier; V11 supplied its pinned sampler checkpoint and the base service explicitly used `--allow-base-model`.

Corpus SHA-256: `7c38670cc14ff19874d6616f7534b763962cba7433025227c501d901b45df18d`. Qualification SHA-256: `37cb18b10f4556128ce1c1b9b18e67bbb0bc9c9826b09afe5828ae21b766bdde`.

The offline embedding sanity calibration was rerun and preferred the acceptable alternative in only 1/7 pairs. Embedding scores are reported as diagnostics and do not determine semantic correctness.

[Machine-readable aggregates](../../benchmarks/results/v0-athelas-v11-vs-inkling-mini.json). Private originals, oracle maps, per-binding excerpts and complete responses remain in the local run directory. These results do not establish reliable recovery of arbitrary production SPAs.

On 1,666 matched observable bindings, output cosine is 0.9420 for Athelas and 0.9180 for base; the shared untouched-input cosine is 0.9123. Athelas is higher in 8/8 families. The equal-family paired gap is 0.0223, exploratory 95% paired-family bootstrap interval [0.0159, 0.0272]. The 694 unobserved bindings are excluded from both embedding scores. These cosine values are not percentages correct; near-identical code structure dominates this diagnostic.
