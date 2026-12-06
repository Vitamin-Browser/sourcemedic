# Athelas source-project track: handover after round T3 (verifier-reward RL)

Written 2026-12-06 for the agent that takes this work over. Read this first, then section 15 of `docs/research/athelas-source-project-implementation-and-training-plan.md` (15.1 to 15.9 are the design, pre-registrations and results; this file is the map and the state).
Nothing here has been committed or pushed. No production weights changed. The held-out split was never opened. Everything trained is a development candidate.

## 1. Where things stand (one paragraph)

Starting from the T2-rep checkpoint, verifier-reward RL (GRPO-style, group-centred advantages, one-shot plus on-policy repair episodes) raised one-shot accuracy substantially (T3a/RL1 and its seed-2 replication RL2), and two follow-ups (T3b, T3c) raised it further on weak points (JSX, obfuscated, terser-dense) and on a new application-fresh stress pool (v6).
**But a blinded readability review and a new structure metric showed that the later arms mostly rename the compiled code and keep its minified control flow** (the behavior-and-rename-coverage reward cannot see this). T3d (T3c plus a structure-agreement reward term) was trained to test the fix; its evaluation is described in section 4.5 (see the status line there).
Pre-registered "advance" decisions: T3a passes the rules of 15.2 except the repair-fraction clause of rule 5; T3b and T3c miss rule 2 (linkage failures 4 and 3 against a limit of 2) although their accuracy is higher; **T3a is still the pre-registered candidate**. The readability gate needs human raters, which have not been run.

## 2. Standing constraints (do not relax)

- Do not use the other Tinker account for backup. Never pause or kill another project's job (e.g. `stage17b_unified_rl`, ~3 GB, shares the machine). Never kill a process you did not start; select by exact pid, never `pkill -f`.
- Private sources, maps, case ids and model responses stay out of public artifacts. Only counts and rates (no case ids, no paths) go into `benchmarks/results/`. `research/scripts/summarize_t3_public.py` refuses to write ids or paths.
- The held-out split stays sealed. Historical graders (`callable.mjs`, hash-pinned) and historical scores stay unchanged; new grader behaviour is additive and opt-in; frozen case sets are never edited.
- Do not git commit or push unless the user asks. Uncommitted edits by others must not be clobbered (`research/README.md`, `research/benchmarks/v0/adapter.mjs`, `benchmarks/v0/README.md`, `.gitignore`, `research/scripts/extract_oss_reconstruction.mjs`: additive minimal edits only). `git status` shows ~80 modified/untracked paths, most of them from this track.
- Vitamin AGENTS.md: Vitamin-generated tasks use fresh OSS projects checked against `data_smeagol_upstream_apps/DIVERSITY.md`; record upstream, pinned revision, split and wave per row; one project stays in one split.
- Checkpoint hygiene on Tinker: delete athelas checkpoints only by exact `tinker_path` after listing; never touch `smeagol-*`, `rl-step-*`, `rl-state-*` (another project). The free storage limit is most likely 100 GB by bytes (a run died at 100.5 GB); the other project moves the listing by 5 to 13 GB per hour, so list before every long run and keep >= 15 GB headroom. States are 4.4 GB, samplers 1.5 GB. `research/scripts/prune_rl_states.py` deletes superseded step states by prefix (dry run unless `--apply`).
- Memory discipline (an earlier OOM crashed a session): at most two heavy node builds at once; `NODE_OPTIONS=--max-old-space-size=2048` (3072 for row builds, 7168 only for one big family build); `free -g` available >= 8 GB before heavy work; heavy node jobs serialized with `flock` on `/tmp/claude-1001/s/444671881779/scratchpad/gate.lock`; use background jobs with `until` loops (foreground `sleep N` chains are blocked by the harness); absolute paths.
- Honesty: pre-registered rules are never rewritten after the fact. A failed clause is reported as failed, even when the system-level numbers are better.

## 3. Map

Paths are relative to `/home/werg/sourcemedic` unless stated. Python: `/tmp/sourcemedic-readiness-venv/bin/python`. Node: `/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node` (both live in `/tmp`; they can vanish on a reboot, rebuild them from the repo's readiness instructions). Model: `thinkingmachines/Inkling-2-Mini:peft:65536:free`.

### Code (all under `research/`)
- `benchmarks/source_project/`: harness. `rl_reward.py` (reward; `structure_weight` optional), `restoration.mjs` (rename coverage, name agreement), **`structure.mjs`** (structure agreement), `verify_server.mjs` + `verify_client.py` (persistent verifier workers; `names` op returns name and structure agreement for training rows), `row_cases.mjs` (row oracle; `decoderGate: 'call'` narrowed gate), `deobfuscate_units.mjs` (string-array resolver), `sr_cases.mjs` (`-sr1` twins), **`resolve_prompt.mjs` + `frontend.py`** (inference-time front-end), `jsx_runtime.mjs` (JSX runtime model, opt-in), `run_linked.py` / `run_repair_linked.py` (evaluation and bounded repair), `gold_control.py`, `report_*.py` (decision reports: `report_t3.py` rules 15.2, `report_t3b.py` rules 15.4, `report_v6.py`, `report_sr_pairs.py`, `report_structure.py`, `review_packets.py`, `review_pair_delta.py`), `split_cases_by_contract.py`.
- `scripts/rl_source_project.py`: the RL driver (options in its argparse; `--structure-weight`, `--profile-weights`, `--boost-ids`, `--decoder-gate call`, `--save-every`, `--state-every`, `--start-step` for resume). `scripts/prune_rl_states.py`, `scripts/summarize_t3_public.py`, `scripts/t3_ops/` (the shell drivers that were run; see its README).
- Tests: `tests/test_rl_reward.py`, `test_rl_driver.py`, `test_t3_reports.py`, `test_t3_tools.py`, `test_frontend.py` (python); `test_structure.mjs`, `test_sr_cases.mjs`, `test_resolve_prompt.mjs`, `test_deobfuscate_units.mjs`, `test_jsx_runtime.mjs`, `test_row_cases.mjs`, `test_source_project_unit_grade.mjs`, `source_project_harness.test.mjs` (node, run one at a time at 2048 heap). All passed when last run (the python files together, the node files individually).

### Data and results (private, `.local/`, never public)
- Training rows: `source-project-rows-{v1,v2,v3,stress-v1,stress-v1-sr,stress-v3,stress-v3-sr,jsx-v1,jsx-old-v1}`; teacher verdicts `teacher-verify-*.jsonl` (later files override earlier by id); boost list `rl-boost-ids-t3b.txt` (273 ids).
- Frozen development pools (cases, with gold controls `gold-control-*.json`): `oss-stub-dev-v{1,3,4}[-local|-linked]`, `oss-stress-dev-v6[-local|-linked]` and `-sr` twins, `oss-jsx-dev-v1`, `oss-stub-dev-jsx-regold-v{1,4}`, older `oss-{closed,linked}-callable-v{1,2}`, `oss-linked-stress-v1`.
- Results: `source-project-experiments-v1/<set>/<arm>-<condition>/{results,responses}.jsonl` and `repair/<set>/...`; reports `report-t3-pooled.json`, `report-t3b.json`, `report-t3c.json`, `report-t3-v6.json`, `report-sr-pairs.json`, `report-structure.json`. Arms: `t2rep`, `t3rl1` (T3a), `t3rl2`, `t3rl3b`, `t3rl3c`, `t3rl3d`.
- RL runs: `rl-run-1` (T3a; resumed at step 40), `rl-run-2`, `rl-run-3b`, `rl-run-3c`, `rl-run-3c-s2` (stopped at step 2, nothing sampled), `rl-run-3d`; each has `rl_spec.json`, `rl_log.jsonl`, `rl_summary.json`.
- Blinded review packets: `review-packets-t3-v1` (T2-rep vs T3a, 60 packets), `review-packets-t3c-v1` (T3a vs T3c, 40 packets), each with a private `key.private.json`, model-assisted ratings, `score-model-assisted.json`, `delta-*.json`.
- Public aggregate: `benchmarks/results/source-project-t3-v1.json` was written 2026-12-06 after T3d (counts, rates and script hashes only; scanned for case ids, application names, paths and checkpoint URIs; v6 bounded repair for RL2 was not run, so it is absent there). Regenerate with `research/scripts/summarize_t3_public.py --output benchmarks/results/source-project-t3-v1.json` after any new arm (add the arm's report names to the script first). `benchmarks/results/oss-wave-v3-stress.json` was written by the wave-3 stress agent.
- Review packets: also `review-packets-t3d-v1` (T3a vs T3d, same 40 cases and seed as the T3c review; ratings, `score-model-assisted.json`, `delta-t3d-vs-t3a.json`).

### Checkpoints (Tinker; samplers are what evaluation needs)
| arm | sampler | state kept |
| --- | --- | --- |
| T1 | `tinker://413aff37-c0fa-5849-8c1b-03c0a8977152:train:0/sampler_weights/athelas-oss-source-v3-t1-sampler` | yes (parent of the T2 scripts) |
| T2-rep | `tinker://33caceb5-6b55-5226-b782-3139dd8c60a8:train:0/sampler_weights/athelas-oss-source-v3-t2-rep-sampler` | yes (`.../weights/athelas-oss-source-v3-t2-rep-state`) |
| T3a (RL1) | `tinker://d83da698-98e5-5b9a-b25f-50150b52f45e:train:0/sampler_weights/athelas-oss-source-v3-t3-rl1b-sampler` | yes (`.../weights/athelas-oss-source-v3-t3-rl1b-state`; start state of T3b, T3c, T3d) |
| RL2 | `tinker://7dded7dd-1dec-5dff-ad6a-50b2ea644cf4:train:0/sampler_weights/athelas-oss-source-v3-t3-rl2-sampler` | deleted |
| T3b | `tinker://2e3a7e85-c0e1-5dce-9674-21a97079b1b3:train:0/sampler_weights/athelas-oss-source-v3-t3-rl3b-sampler` | deleted |
| T3c | `tinker://51e11cb3-43c4-55a7-930f-173388ead509:train:0/sampler_weights/athelas-oss-source-v3-t3-rl3c-sampler` | yes (`.../weights/athelas-oss-source-v3-t3-rl3c-state`) |
| T3d | `tinker://29a491da-afed-5632-8522-f1dc7793ce5c:train:0/sampler_weights/athelas-oss-source-v3-t3-rl3d-sampler` | yes (`.../weights/athelas-oss-source-v3-t3-rl3d-state`) |

Also kept: older athelas baselines referenced by `run_linked.py` / `run.py` (`athelas-26b-v11`, `athelas-v13-recovery-*`, `athelas-oss-source-v2-*`), and the T2 ablation samplers (ctl, comb, hard, ctl-s2, rep-s2, t1b, t1s2). `list_user_checkpoints(limit=1000)` via `ServiceClient().create_rest_client()` after `train_sft.load_api_key()` gives the truth; the usage endpoint lags.

## 4. What was done and measured

All numbers: one attempt at temperature 0, 8,192 tokens, gold-valid cases only (a case whose authored source fails the grader is invalid for every arm), paired against the stated comparator. "Pooled" = 484 gold-valid cases (the 216 of the T2 sets plus 268 of pool 2).

### 4.1 T3a (RL1) and RL2 against T2-rep (plan 15.5)
Passes +31 / +30 net (RL1 37 against 6), restored +52 / +53, behavior failures 35 -> 12 / 13, linkage 9 -> 1 / 2, framing 0; JSX pools (95 cases) 52 -> 83 / 77; system passes after bounded repair 478 / 477 against 468, with 22 / 23 extra requests against 65. Rules of 15.2: 1, 3, 4 and 6 met; rule 2 numeric met; **rule 5 repair-fraction clause not met by the letter** (8/14 and 8/15 repaired against 29/45, because RL leaves a smaller, harder residue); blinded model-assisted readability T3a vs T2-rep: -0.07 overall (95% interval -0.21 to +0.07), misleading names 12 vs 10 of 60.

### 4.2 T3b (RL1 + boosted weak-point rows) against T3a (15.4, 15.7)
Weak points +19 (JSX +11, stress +8); pooled +6; behavior failures 12 -> 4, linkage 1 -> 4 (**rule 2 missed**: three `name = arrow` declarator echoes and one leaked minified free name); rule 5 met (481 vs 478). v6: 149/161.

### 4.3 T3c (RL1 + wave-3 stress rows, 5,482-row pool, native weight x2) against T3a (15.6, 15.8, 15.9)
Weak points +20 (JSX 95/95); pooled +8, restored +11; behavior failures 12 -> 3; linkage 3 (**rule 2 missed by one**); system passes 482 vs 478; v6 154/161 (T3a 141, T2-rep 128), repaired 157/161. **Blinded review T3c vs T3a: -0.37 overall (interval -0.52 to -0.22), control flow -0.65.**

### 4.4 The structure finding (15.9) and the front-end experiment (15.7)
- `structure.mjs` agreement correlates with the blinded control-flow rating (Spearman 0.80 on the 40 packets). Over the 552 cases that T2-rep, T3a, T3b, T3c all pass, the share of answers closer to the compiled than to the authored structure (margin 0.10) is 6.0% / 8.5% / 18.5% / 21.6%; on obfuscated inputs 21% / 39% / 70% / 86%.
- Raw versus string-array-resolved input on 52 identical obfuscated cases: the front-end adds passes for T2-rep (net +11), T3a (+10), RL2 (+9), T3b (+4) and cuts tokens 19-39%, but not for T3c (raw 47 vs resolved 43). `resolve_prompt.mjs` reproduces the evaluated twins exactly (35/35).
- v6 is a thin pool (3 applications; telegram-tt supplies 49 of the 94 linked cases): only large effects are visible.

### 4.5 T3d (T3c plus structure reward weight 0.5; same pool, boost, seed, start state) (15.9)
**STATUS: evaluated (2026-12-06 10:05).** Details and the verdict table are in plan section 15.10; the numbers in short:
- Against T3a, T3d meets rules 1 (weak points +9), 4 (0.98x tokens) and 5 (bounded repair 479 vs 478 system passes, zero false accepts), but **not rule 2** (fresh pooled sets -5 passes, -4 restored against a tolerance of 3), **not rule 3 blinded** (overall -0.25, interval -0.43 to -0.09) and **not rule 8, by 0.001 and 0.3 points** (agreement with authored structure 0.925 against 0.936; structure-preserving share 13.7% against 8.4%).
- Against T3c (the controlled comparison, only `structure_weight` differs) the term removes about 60% of the excess structure copying (21.3% -> 13.7%) and lifts the blinded review from -0.37 to -0.25, at the price of about half of T3c's accuracy gain (v6 154 -> 149, weak points +20 -> +9).
- **T3d does not advance; T3a stays the pre-registered candidate.** Accuracy gains and structure copying are coupled in this round, and weight 0.5 did not uncouple them.

## 5. What is running right now

- **Nothing of mine is running.** The T3d training, evaluation chain (`final_t3d.sh`, printed `FINAL T3D DONE`) and both blinded raters have finished. The processes you may see on the box (`stage17b_unified_rl`, other users' jobs, `rl_source_project.py --rows .local/source-project-rows-v1 ...` with its `verify_server.mjs` workers) were not started by this track's last session and must not be touched.
- The T3d evaluation steps below were all run; they are kept as the recipe for the next arm (replace `t3rl3d`). Run in order (from `research/benchmarks/source_project`, with `L=/home/werg/sourcemedic/.local`, `E=$L/source-project-experiments-v1`):
  1. `report_t3b.py --root $E --parent t3rl1 --candidates t3rl3d --gold-control $L/gold-control-fresh.json $L/gold-control-pool2.json --jsx-gold-control $L/gold-control-jsx.json --output $E/report-t3d.json` (rules 1-6, comparator T3a).
  2. `report_v6.py --root $E --models t2rep t3rl1 t3rl2 t3rl3b t3rl3c t3rl3d --gold-control $L/gold-control-v6.json --output $E/report-t3-v6.json` (rule 7).
  3. `report_structure.py --root $E --cases-root $L --models t2rep t3rl1 t3rl3b t3rl3c t3rl3d --gold-control $L/gold-control-fresh.json $L/gold-control-pool2.json $L/gold-control-v6.json --output $E/report-structure.json` (rule 8: over the paired cases, mean agreement with authored structure >= T3a's - 0.01 and structure-preserving share <= T3a's + 5 points).
  4. `report_sr_pairs.py` (as in `t3_ops/sr_pairs.sh`'s sibling commands; see plan 15.7) with `t3rl3d` added.
  5. Blinded readability: rebuild packets with `review_packets.py build` using arms `t3rl1` and `t3rl3d` (same `--seed 20261213 --per-set 5` and the eight set/condition pairs used for `review-packets-t3c-v1`), split into two halves in a directory without the key, have two independent raters score them (previous raters were background subagents given only the rubric and the half file), `review_packets.py score`, `review_pair_delta.py --arm t3rl3d --reference t3rl1`. Rule: overall mean no more than 0.1 below T3a.
  6. Inspect every arm-only loss against the comparator (open the answers, classify as model error or grader artifact; also check whether the same case fails for the other arms), then write plan section 15.x.
  7. Storage: check the listing; an RL run writes a final state (4.4 GB) and sampler (1.5 GB) only with `--save-every 0 --state-every 0`.

## 6. Recommended next steps (priority order)

1. T3d is finished and did not advance (see 4.5 and plan 15.10). Decide with the user whether to (a) stop at T3a as the candidate, or (b) run a pre-registered T3e with a stronger structure incentive (see 2). Pre-register the rules before launching (copy the 15.9 template; anchor the linkage clause on a count that is less noise-sensitive than T3a's single failure).
2. **T3d did not fix structure**: weight 0.5 halved the excess copying but also cost accuracy, and the training-time statistic (restored samples' agreement with the authored structure) did not move, so it is a poor monitor. Do not just raise the weight. Ideas, in order of cost: (a) a structure-copy penalty relative to the compiled code (reward only if `vsAuthored > vsCompiled` or the authored structure itself equals the compiled one); (b) start from T3a with a much larger weight (1.0 or more) and a structure-aware row filter (rows whose authored structure differs from the compiled structure; the pool is dominated by rows where they are close, which gives little gradient); (c) a supervised T4 stage on rows with different authored and compiled structure (control-flow un-flattening, ternary-to-if) before RL; (d) accept T3a as the candidate and spend effort on human review.
3. **Human review of the packets** (`review-packets-t3-v1`, `review-packets-t3c-v1`, and T3d's): the model-assisted ratings are diagnostic only (no human agreement measured, each packet rated by one rater). Any readability claim needs two human raters. Use `review_packets.py score` with ratings files of `"kind": "human"`.
4. Public aggregate and plan 15.10 are written (T3d included). Re-run the aggregate if any arm or review is added.
5. Wider evaluation: v6 has only three applications; freeze another application-fresh stress pool from agent F's dev rows if more become available (`source-project-rows-stress-dev-v3` holds 6,756 rows from 5 dev families; the lemmy-ui obfuscated build failed on an `async` computed key).
6. Gaps that were not attempted (state them in any report): the enclosing-scope contract (restoring a unit given its surrounding scope), whole-application recovery, Solid DOM templates and React Compiler cache JSX, decoder edge cases beyond javascript-obfuscator string arrays, human naming review, a second seed of T3b/T3c/T3d, and any held-out evaluation.
7. Do not promote anything to production weights, do not open the held-out split, do not commit unless the user asks.

## 7. Gotchas that cost time

- `create_training_client_from_state` can take 5 to 30 minutes under load; wait, do not relaunch.
- A free-storage-limit failure closes the training client mid-run; the state it was saving still persists and the run can be resumed with `--start-step` and `--init-state`. Check storage first.
- Python `str.splitlines()` splits JSONL on U+2028/U+0085 that `JSON.stringify` writes raw; always `split('\n')` (this crashed `audit_stress_rows.py`, now fixed).
- A case whose authored source fails the grader (JSX `React` runtime, stub effect mismatch) is invalid for every arm: freeze new pools with `--gold-control`. Manifests need `inputMode: 'assisted'` for `run_linked`.
- `run_linked` has a 240 s per-case sampling timeout; one T3a v6 case timed out under load and was re-sampled once (original lines kept as `*.timeout-original`, recorded in that arm's `summary.json`). Check `sampling_errors` in summaries after every arm.
- `run_linked` checks the manifest's `casesSha256`; a one-case resample needs a manifest with the new hash.
- Case `user` is keyed by contract (`{local: prompt}` and/or `{linked: prompt}`); `sr_cases.mjs` transforms every contract and rejects a case unless all resolve and stay equivalent.
- `rl_source_project.py` collapses content duplicates (same prompt and target) and replaces a row by its `-sr1` twin only when the twin is verified.
- Heavy node work and the Tinker sampling queue interact: arms sampled while agents hold the gate lock queue for a long time; I killed my own queued wrapper (by exact pid) once and relaunched with the memory guard.
- The RL spec file refuses to be reused with different settings: use a fresh output directory for every run.

## 8. Storage and test status (2026-12-06 10:12)

Tinker listing: 36 checkpoints, 82.7 GB (athelas 56.1 GB; the remainder belongs to another project and moves by several GB per hour). The T3c state and the T3d state (4.4 GB each) are the only deletion candidates if space is needed (frees 8.8 GB); they were kept because a follow-up arm may continue from T3d. Delete only by exact `tinker_path` after listing.
All tests pass: python `test_rl_reward`, `test_rl_driver`, `test_t3_reports`, `test_t3_tools`, `test_frontend`, `test_t2_pipeline`, `test_source_project_dataset`, `test_source_project_run`; node `test_deobfuscate_units` (13), `test_jsx_runtime` (25), `test_row_cases` (9), `test_sr_cases` (2), `test_resolve_prompt` (3), `test_structure` (4), `test_source_project_unit_grade`, `source_project_harness.test` (8); run node files one at a time with `NODE_OPTIONS=--max-old-space-size=2048`.

## 9. Uncommitted state

Nothing is committed. `git status` lists the modified and new files of this track under `research/benchmarks/source_project/`, `research/scripts/`, `research/tests/`, `docs/research/`, `benchmarks/results/` and memory notes. Files edited by others that were touched only additively: see section 2. Auto-memory for this project: `/home/werg/.claude/projects/-home-werg-vitamin/memory/` (`project_source_project_track_t2.md`, `reference_tinker_checkpoint_storage.md`, `feedback_memory_discipline_heavy_jobs.md`).
