#!/bin/bash
L=/home/werg/sourcemedic/.local
cd /home/werg/sourcemedic/research/benchmarks/source_project
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
G="flock -w 14400 /tmp/claude-1001/s/444671881779/scratchpad/gate.lock env NODE_OPTIONS=--max-old-space-size=3072"
$G /tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node rows_to_cases.mjs $L/oss-stress-dev-v6 --rows $L/source-project-rows-stress-dev-v3 --train-rows $L/source-project-rows-v1 $L/source-project-rows-v2 $L/source-project-rows-v3 $L/source-project-rows-stress-v1 $L/source-project-rows-stress-v3 $L/source-project-rows-jsx-v1 --exclude-cases $L/oss-closed-callable-v1 $L/oss-linked-callable-v1 $L/oss-linked-stress-v1 $L/oss-closed-native-v2 $L/oss-linked-callable-v2 $L/oss-stub-dev-v1 $L/oss-stub-dev-v3 $L/oss-stub-dev-v4 $L/oss-jsx-dev-v1 --per-app 80 --per-profile 40 --decoder-gate call --gold-control --label "stress dev v6: wave-3 stress-profile development rows (terser-dense + obfuscated), narrowed decoder gate, gold control at freeze" > $L/freeze-v6.out 2>&1
tail -c 1500 $L/freeze-v6.out
/tmp/sourcemedic-readiness-venv/bin/python split_cases_by_contract.py $L/oss-stress-dev-v6
$G /tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node sr_cases.mjs $L/oss-stress-dev-v6 $L/oss-stress-dev-v6-sr
/tmp/sourcemedic-readiness-venv/bin/python split_cases_by_contract.py $L/oss-stress-dev-v6-sr
$G /tmp/sourcemedic-readiness-venv/bin/python gold_control.py oss-stress-dev-v6-local oss-stress-dev-v6-linked oss-stress-dev-v6-sr-local oss-stress-dev-v6-sr-linked --output $L/gold-control-v6.json
echo FREEZE V6 DONE
