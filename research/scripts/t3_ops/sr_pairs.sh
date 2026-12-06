#!/bin/bash
L=/home/werg/sourcemedic/.local
cd /home/werg/sourcemedic/research/benchmarks/source_project
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
G="flock -w 14400 /tmp/claude-1001/s/444671881779/scratchpad/gate.lock env NODE_OPTIONS=--max-old-space-size=3072"
for d in oss-linked-stress-v1 oss-stub-dev-v1 oss-stub-dev-v4; do
  [ -d $L/$d-sr ] || $G /tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node sr_cases.mjs $L/$d $L/$d-sr
done
for d in oss-stub-dev-v1-sr oss-stub-dev-v4-sr; do /tmp/sourcemedic-readiness-venv/bin/python split_cases_by_contract.py $L/$d; done
$G /tmp/sourcemedic-readiness-venv/bin/python gold_control.py oss-linked-stress-v1-sr oss-stub-dev-v1-sr-local oss-stub-dev-v1-sr-linked oss-stub-dev-v4-sr-local oss-stub-dev-v4-sr-linked --output $L/gold-control-sr.json
echo SR PAIRS DONE
