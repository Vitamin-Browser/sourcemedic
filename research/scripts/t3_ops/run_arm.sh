#!/bin/bash
# usage: run_arm.sh MODEL_LABEL CHECKPOINT [sets...]   (sets: closed native stress closed-v2 native-v2)
MODEL=$1; CKPT=$2; shift 2; SETS=${@:-closed native stress closed-v2 native-v2}
PY=/tmp/sourcemedic-readiness-venv/bin/python
NODE=/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node
R=/home/werg/sourcemedic; OUT=$R/.local/source-project-experiments-v1
cd $R/research
run() { # set cases condition [normalized]
  extra=""; [ "$3" = "normalized" ] && extra="--normalized $R/.local/$2/normalized.jsonl"
  [ -f $OUT/$1/$MODEL-$3/summary.json ] && { echo "skip $1 $MODEL $3 (done)"; return; }
  echo "=== $1 $MODEL $3 $(date +%T)"
  $PY benchmarks/source_project/run_linked.py --cases $R/.local/$2 --output $OUT/$1/$MODEL-$3 --label $MODEL-$3 --checkpoint "$CKPT" --condition $3 --node $NODE --concurrency 2 $extra 2>&1 | tail -2
}
for s in $SETS; do
  case $s in
    closed) run closed oss-closed-callable-v1 local;;
    native) run native oss-linked-callable-v1 local; run native oss-linked-callable-v1 linked;;
    stress) run stress oss-linked-stress-v1 local; run stress oss-linked-stress-v1 linked; run stress oss-linked-stress-v1 normalized;;
    closed-v2) run closed-v2 oss-closed-native-v2 local;;
    native-v2) run native-v2 oss-linked-callable-v2 local; run native-v2 oss-linked-callable-v2 linked;;
    stub-local) run stub-local oss-stub-dev-v1-local local;;
    stub-linked) run stub-linked oss-stub-dev-v1-linked linked;;
    v3-local) run v3-local oss-stub-dev-v3-local local;;
    v3-linked) run v3-linked oss-stub-dev-v3-linked linked;;
    p2-local) run p2-local oss-stub-dev-v4-local local;;
    p2-linked) run p2-linked oss-stub-dev-v4-linked linked;;
    stress-sr) run stress-sr oss-linked-stress-v1-sr local; run stress-sr oss-linked-stress-v1-sr linked;;
    srv1-local) run srv1-local oss-stub-dev-v1-sr-local local;;
    srv1-linked) run srv1-linked oss-stub-dev-v1-sr-linked linked;;
    srv4-local) run srv4-local oss-stub-dev-v4-sr-local local;;
    srv4-linked) run srv4-linked oss-stub-dev-v4-sr-linked linked;;
    v6-local) run v6-local oss-stress-dev-v6-local local;;
    v6-linked) run v6-linked oss-stress-dev-v6-linked linked;;
    v6sr-local) run v6sr-local oss-stress-dev-v6-sr-local local;;
    v6sr-linked) run v6sr-linked oss-stress-dev-v6-sr-linked linked;;
    v6sru-linked) run v6sru-linked oss-stress-dev-v6-sru-linked linked;;
    v7-local) run v7-local oss-stress-dev-v7-local local;;
    v7-linked) run v7-linked oss-stress-dev-v7-linked linked;;
    jsx-local) run jsx-local oss-jsx-dev-v1-local local;;
    jsx-linked) run jsx-linked oss-jsx-dev-v1-linked linked;;
    jsxr1-local) run jsxr1-local oss-stub-dev-jsx-regold-v1-local local;;
    jsxr1-linked) run jsxr1-linked oss-stub-dev-jsx-regold-v1-linked linked;;
    jsxr4-local) run jsxr4-local oss-stub-dev-jsx-regold-v4-local local;;
    jsxr4-linked) run jsxr4-linked oss-stub-dev-jsx-regold-v4-linked linked;;
  esac
done
echo "ARM DONE $MODEL $(date +%T)"
