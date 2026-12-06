#!/bin/bash
cd /tmp/claude-1001/s/444671881779/scratchpad
until [ "$(free -g | awk '/Mem:/{print $7}')" -ge 8 ]; do sleep 20; done
export NODE_OPTIONS=--max-old-space-size=2048
./run_repair.sh t3rl1 "tinker://d83da698-98e5-5b9a-b25f-50150b52f45e:train:0/sampler_weights/athelas-oss-source-v3-t3-rl1b-sampler"
./run_repair.sh t2rep "tinker://33caceb5-6b55-5226-b782-3139dd8c60a8:train:0/sampler_weights/athelas-oss-source-v3-t2-rep-sampler"
echo V6 REPAIR DONE
