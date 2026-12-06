#!/bin/bash
L=/home/werg/sourcemedic/.local
cd /home/werg/sourcemedic/research
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
G="flock -w 14400 /tmp/claude-1001/s/444671881779/scratchpad/gate.lock env NODE_OPTIONS=--max-old-space-size=3072"
$G /tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node benchmarks/source_project/regold_jsx.mjs --cases .local/oss-stub-dev-v4-local .local/oss-stub-dev-v4-linked --ids $L/gold-control-pool2.json --write $L/oss-stub-dev-jsx-regold-v4 --label "pool 2 cases that failed their own authored source under the classic transform, re-validated under the JSX runtime model" > $L/regold-v4.out 2>&1
tail -2 $L/regold-v4.out | cut -c1-300
/tmp/sourcemedic-readiness-venv/bin/python benchmarks/source_project/split_cases_by_contract.py $L/oss-stub-dev-jsx-regold-v4
/tmp/sourcemedic-readiness-venv/bin/python benchmarks/source_project/split_cases_by_contract.py $L/oss-stub-dev-jsx-regold-v1
echo REGOLD DONE
