#!/bin/bash
L=/home/werg/sourcemedic/.local
cd /home/werg/sourcemedic/research
until grep -q "FREEZE V6 DONE" $L/freeze-v6.log; do sleep 30; done
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
G="flock -w 14400 /tmp/claude-1001/s/444671881779/scratchpad/gate.lock env NODE_OPTIONS=--max-old-space-size=3072"
$G /tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node scripts/preprocess_obfuscated_rows.mjs --rows $L/source-project-rows-stress-v3-obf --output $L/source-project-rows-stress-v3-sr
$G /tmp/sourcemedic-readiness-venv/bin/python scripts/verify_teachers.py --rows $L/source-project-rows-stress-v3-obf --output $L/teacher-verify-stress-v3-obf-call.jsonl --workers 3 --decoder-gate call
$G /tmp/sourcemedic-readiness-venv/bin/python scripts/verify_teachers.py --rows $L/source-project-rows-stress-v3-sr --output $L/teacher-verify-stress-v3-sr-call.jsonl --workers 3 --decoder-gate call
echo V3OBF DONE
