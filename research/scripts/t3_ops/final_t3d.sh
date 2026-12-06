#!/bin/bash
cd /tmp/claude-1001/s/444671881779/scratchpad
L=/home/werg/sourcemedic/.local
until [ -f $L/rl-run-3d/rl_summary.json ]; do sleep 30; done
S=$(python3 -c "import json;print(json.load(open('$L/rl-run-3d/rl_summary.json'))['sampler_checkpoint'])")
echo "sampler $S"
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
export NODE_OPTIONS=--max-old-space-size=2048
( ./run_arm.sh t3rl3d "$S" v6-local v6-linked v6sr-local v6sr-linked srv1-linked srv4-linked; echo CHAIN B DONE ) > $L/final-t3d-b.log 2>&1 &
./run_arm.sh t3rl3d "$S" p2-local p2-linked v3-local v3-linked stub-local stub-linked closed native stress closed-v2 native-v2 jsx-local jsx-linked jsxr1-local jsxr1-linked jsxr4-local jsxr4-linked
echo ARMS DONE
until grep -q "CHAIN B DONE" $L/final-t3d-b.log; do sleep 20; done
./run_repair.sh t3rl3d "$S"
echo FINAL T3D DONE
