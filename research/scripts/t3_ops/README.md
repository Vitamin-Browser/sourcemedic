# t3_ops: operational scripts of the T3 round (copied from the session scratchpad on 2026-12-06)

These are the shell drivers that were actually run; they are kept so a successor can rerun or adapt them. They contain absolute paths of the machine they ran on
(`/home/werg/sourcemedic`, `/tmp/sourcemedic-supported-node/...`, `/tmp/sourcemedic-readiness-venv/...`, and a scratchpad `gate.lock`) and must be adapted before use elsewhere.

- `run_arm.sh MODEL_LABEL SAMPLER_URI [sets...]`: sample one arm on named case sets (greedy, 8,192 tokens, concurrency 2). Set names are the `case` labels inside the script (`p2-local`, `v6-linked`, `jsxr4-local`, ...). Skips a set whose `summary.json` exists.
- `run_repair.sh MODEL_LABEL SAMPLER_URI`: bounded three-attempt repair on every set (skips finished ones).
- `launch_t3c.sh`, `launch_t3d.sh`: the exact RL launch commands (pool, teachers, boost list, hyperparameters). T3d differs from T3c only by `--structure-weight 0.5` and output names.
- `final_t3d.sh`: waits for `rl-run-3d/rl_summary.json`, then runs two sampling chains plus repair (copy and replace labels for a new run).
- `freeze_v6.sh`, `freeze_pool2.sh`, `regold_v4.sh`, `gold_*.sh`: how the development case pools were frozen and gold-controlled.
- `sr_pairs.sh`, `v3obf.sh`, `verify_sr_call.sh`: string-array twins and narrowed-gate teacher verification.
- `v6_repair.sh`: repair of the comparator arms on v6.
- `check_frontend.mjs`: checks that `resolve_prompt.mjs` reproduces the evaluated twin prompts.

Memory discipline used throughout: at most two heavy builds at once, `NODE_OPTIONS=--max-old-space-size=2048` (3072 for builds), `free -g` available >= 8 before a heavy start, heavy node jobs serialized with `flock` on a shared lock file, selection of processes by exact pid (never `pkill -f`).
