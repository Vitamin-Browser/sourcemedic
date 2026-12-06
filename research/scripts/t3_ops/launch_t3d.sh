#!/bin/bash
cd /home/werg/sourcemedic
L=.local
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
export NODE_OPTIONS=--max-old-space-size=2048
exec /tmp/sourcemedic-readiness-venv/bin/python -u research/scripts/rl_source_project.py \
  --rows $L/source-project-rows-v1 $L/source-project-rows-v2 $L/source-project-rows-v3 $L/source-project-rows-stress-v1 $L/source-project-rows-stress-v1-sr $L/source-project-rows-jsx-v1 $L/source-project-rows-jsx-old-v1 $L/source-project-rows-stress-v3 $L/source-project-rows-stress-v3-sr \
  --teachers $L/teacher-verify-v5.jsonl $L/teacher-verify-stress-v1-call.jsonl $L/teacher-verify-stress-v1-sr-call.jsonl $L/teacher-verify-jsx-v1.jsonl $L/teacher-verify-jsx-old-v1.jsonl $L/teacher-verify-stress-v3.jsonl $L/teacher-verify-stress-v3-obf-call.jsonl $L/teacher-verify-stress-v3-sr-call.jsonl \
  --mined $L/mined-t1-v4.jsonl --seen $L/oss-wave-v1/dataset-v6-source-project \
  --boost-ids $L/rl-boost-ids-t3b.txt --boost 3.0 --profile-weights native-production=2.0 --structure-weight 0.5 \
  --init-state tinker://d83da698-98e5-5b9a-b25f-50150b52f45e:train:0/weights/athelas-oss-source-v3-t3-rl1b-state \
  --output $L/rl-run-3d --prefix athelas-oss-source-v3-t3-rl3d \
  --steps 80 --rows-per-step 24 --group 8 --repair-groups 8 --repair-group-size 4 --lr 2e-5 --warmup 3 --temperature 1.0 --workers 3 --seed 20261211 \
  --save-every 0 --state-every 0 --decoder-gate call
