#!/bin/bash
set -e
cd /home/werg/sourcemedic
L=/home/werg/sourcemedic/.local
OPS=/home/werg/sourcemedic/research/scripts/t3_ops
PY=/tmp/sourcemedic-readiness-venv/bin/python
NODE=/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node
E=$L/source-project-experiments-v1

until [ -f "$L/rl-run-5/rl_summary.json" ]; do sleep 30; done
CKPT=$($PY -c "import json; print(json.load(open('$L/rl-run-5/rl_summary.json'))['sampler_checkpoint'])")
echo "T5 sampler: $CKPT"

$OPS/run_arm.sh t5rl "$CKPT" closed native stress closed-v2 native-v2 stub-local stub-linked v3-local v3-linked p2-local p2-linked jsx-local jsx-linked jsxr1-local jsxr1-linked jsxr4-local jsxr4-linked > $L/final-t5-a.log 2>&1 &
PID_A=$!

$OPS/run_arm.sh t5rl "$CKPT" v6-local v6-linked v7-local v7-linked v6sr-linked v6sru-linked stress-sr srv1-linked srv4-linked > $L/final-t5-b.log 2>&1 &
PID_B=$!

wait $PID_A
wait $PID_B

# Wave 4 immer obf2 pool
cd /home/werg/sourcemedic/research
NODE_OPTIONS=--max-old-space-size=2048 $PY benchmarks/source_project/run_linked.py --cases $L/oss-obf2-dev-v1-local --output $E/obf2-local/t5rl-local --label t5rl-local --checkpoint "$CKPT" --condition local --node $NODE --concurrency 2
NODE_OPTIONS=--max-old-space-size=2048 $PY benchmarks/source_project/run_linked.py --cases $L/oss-obf2-dev-v1-linked --output $E/obf2-linked/t5rl-linked --label t5rl-linked --checkpoint "$CKPT" --condition linked --node $NODE --concurrency 2

# Historical greedy repair (Rule 5)
$OPS/run_repair.sh t5rl "$CKPT"

# Best-of-3 verifier-guided repair on v6 + v7 (system-level comparison)
for pair in "v6-local oss-stress-dev-v6-local local" "v6-linked oss-stress-dev-v6-linked linked" "v7-local oss-stress-dev-v7-local local" "v7-linked oss-stress-dev-v7-linked linked"; do
  set -- $pair
  [ -f "$E/repair-bon3/$1/t5rl-$3/summary.json" ] && continue
  NODE_OPTIONS=--max-old-space-size=2048 $PY benchmarks/source_project/run_repair_linked.py \
    --cases "$L/$2" --initial "$E/$1/t5rl-$3" --output "$E/repair-bon3/$1/t5rl-$3" \
    --label "t5rl-bon3-$3" --checkpoint "$CKPT" --condition "$3" --node "$NODE" \
    --concurrency 2 --best-of-n 3 --bon-temperature 0.4
done

echo "FINAL T5 DONE $(date +%T)"
