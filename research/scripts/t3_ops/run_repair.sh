#!/bin/bash
# usage: run_repair.sh MODEL_LABEL CHECKPOINT
MODEL=$1; CKPT=$2
PY=/tmp/sourcemedic-readiness-venv/bin/python
NODE=/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node
R=/home/werg/sourcemedic; OUT=$R/.local/source-project-experiments-v1
cd $R/research
rep() { # set cases condition
  [ -f $OUT/repair/$1/$MODEL-$3/summary.json ] && { echo "skip $1"; return; }
  echo "=== repair $1 $MODEL $3 $(date +%T)"
  $PY benchmarks/source_project/run_repair_linked.py --cases $R/.local/$2 --initial $OUT/$1/$MODEL-$3 --output $OUT/repair/$1/$MODEL-$3 --label $MODEL-repair-$3 \
     --checkpoint "$CKPT" --condition $3 --node $NODE --concurrency 3 2>&1 | tail -14
}
rep closed oss-closed-callable-v1 local
rep native oss-linked-callable-v1 linked
rep stress oss-linked-stress-v1 linked
rep closed-v2 oss-closed-native-v2 local
rep native-v2 oss-linked-callable-v2 linked
rep stub-local oss-stub-dev-v1-local local
rep stub-linked oss-stub-dev-v1-linked linked
rep v3-local oss-stub-dev-v3-local local
rep v3-linked oss-stub-dev-v3-linked linked
rep p2-local oss-stub-dev-v4-local local
rep p2-linked oss-stub-dev-v4-linked linked
rep v6-local oss-stress-dev-v6-local local
rep v6-linked oss-stress-dev-v6-linked linked
rep jsx-local oss-jsx-dev-v1-local local
rep jsx-linked oss-jsx-dev-v1-linked linked
rep jsxr1-local oss-stub-dev-jsx-regold-v1-local local
rep jsxr1-linked oss-stub-dev-jsx-regold-v1-linked linked
rep jsxr4-local oss-stub-dev-jsx-regold-v4-local local
rep jsxr4-linked oss-stub-dev-jsx-regold-v4-linked linked
echo "REPAIR DONE $MODEL $(date +%T)"
