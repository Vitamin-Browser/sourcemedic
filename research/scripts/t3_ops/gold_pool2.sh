#!/bin/bash
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
cd /home/werg/sourcemedic/research/benchmarks/source_project
flock -w 7200 /tmp/claude-1001/s/444671881779/scratchpad/gate.lock env NODE_OPTIONS=--max-old-space-size=2048 /tmp/sourcemedic-readiness-venv/bin/python gold_control.py oss-stub-dev-v4-local oss-stub-dev-v4-linked --output /home/werg/sourcemedic/.local/gold-control-pool2.json
echo GOLD DONE
