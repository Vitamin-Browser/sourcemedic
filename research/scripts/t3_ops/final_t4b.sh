#!/bin/bash
set -e
cd /home/werg/sourcemedic
L=/home/werg/sourcemedic/.local
OPS=/home/werg/sourcemedic/research/scripts/t3_ops
PY=/tmp/sourcemedic-readiness-venv/bin/python
NODE=/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node
E=$L/source-project-experiments-v1

until [ -f "$L/rl-run-4b/rl_summary.json" ]; do sleep 30; done
CKPT=$($PY -c "import json; print(json.load(open('$L/rl-run-4b/rl_summary.json'))['sampler_checkpoint'])")
echo "T4b sampler: $CKPT"

# Chain A: pooled + JSX + sr/sru pairs
$OPS/run_arm.sh t4rl "$CKPT" closed native stress closed-v2 native-v2 stub-local stub-linked v3-local v3-linked p2-local p2-linked jsx-local jsx-linked jsxr1-local jsxr1-linked jsxr4-local jsxr4-linked > $L/final-t4b-a.log 2>&1 &
PID_A=$!

# Chain B: v6 + v7 + sr/sru twins
$OPS/run_arm.sh t4rl "$CKPT" v6-local v6-linked v7-local v7-linked v6sr-linked v6sru-linked stress-sr srv1-linked srv4-linked > $L/final-t4b-b.log 2>&1 &
PID_B=$!

wait $PID_A
wait $PID_B

# Historical greedy repair (Rule 5 comparator) on pooled + v6 + JSX
$OPS/run_repair.sh t4rl "$CKPT"

# Upgraded repair-v2 (system comparison, separate from Rule 5) on v6 and v7
cd /home/werg/sourcemedic/research
for pair in "v6-local oss-stress-dev-v6-local local" "v6-linked oss-stress-dev-v6-linked linked" "v7-local oss-stress-dev-v7-local local" "v7-linked oss-stress-dev-v7-linked linked"; do
  set -- $pair
  [ -f "$E/repair-v2/$1/t4rl-$3/summary.json" ] && continue
  NODE_OPTIONS=--max-old-space-size=2048 $PY benchmarks/source_project/run_repair_linked.py \
    --cases "$L/$2" --initial "$E/$1/t4rl-$3" --output "$E/repair-v2/$1/t4rl-$3" \
    --label "t4rl-repairv2-$3" --checkpoint "$CKPT" --condition "$3" --node "$NODE" \
    --concurrency 2 --repair-temperature 0.3
done

echo "FINAL T4B DONE $(date +%T)"
