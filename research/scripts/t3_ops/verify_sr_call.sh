#!/bin/bash
L=/home/werg/sourcemedic/.local
cd /home/werg/sourcemedic/research
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
flock -w 14400 /tmp/claude-1001/s/444671881779/scratchpad/gate.lock env NODE_OPTIONS=--max-old-space-size=3072 /tmp/sourcemedic-readiness-venv/bin/python scripts/verify_teachers.py --rows $L/source-project-rows-stress-v1 --output $L/teacher-verify-stress-v1-call.jsonl --workers 3 --decoder-gate call
echo VERIFY ORIG CALL DONE
