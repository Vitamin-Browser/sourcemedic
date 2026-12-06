#!/bin/bash
cd /home/werg/sourcemedic/research/benchmarks/source_project
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
flock -w 14400 /tmp/claude-1001/s/444671881779/scratchpad/gate.lock env NODE_OPTIONS=--max-old-space-size=2048 /tmp/sourcemedic-readiness-venv/bin/python gold_control.py oss-jsx-dev-v1-local oss-jsx-dev-v1-linked oss-stub-dev-jsx-regold-v1-local oss-stub-dev-jsx-regold-v1-linked oss-stub-dev-jsx-regold-v4-local oss-stub-dev-jsx-regold-v4-linked --output /home/werg/sourcemedic/.local/gold-control-jsx.json
echo GOLD JSX DONE
