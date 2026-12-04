"""Continue the active broad fit into the frozen source benchmark automatically."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import time
ROOT=Path(__file__).resolve().parents[2]
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--fit',type=Path,required=True);parser.add_argument('--benchmark',type=Path,required=True)
    parser.add_argument('--comparison',type=Path,required=True);parser.add_argument('--node',required=True);args=parser.parse_args()
    checkpoint=args.fit/'checkpoint.json';deadline=time.monotonic()+21600
    while not checkpoint.exists():
        active=subprocess.run(['systemctl','--user','is-active','--quiet','sourcemedic-oss-source-fit-v1'],capture_output=True).returncode==0
        if not active:raise RuntimeError('Fit stopped before its final checkpoint; inspect recovery.json and training log')
        if time.monotonic()>deadline:raise TimeoutError('Fit monitoring deadline exceeded')
        time.sleep(20)
    metadata=json.loads(checkpoint.read_text());sampler=metadata['sampler_checkpoint'];destination=args.comparison/'source-sft-v1'
    subprocess.run([sys.executable,str(ROOT/'research/benchmarks/oss_source/run.py'),'--benchmark',str(args.benchmark),'--output',str(destination),
        '--label','oss-source-sft-v1','--checkpoint',sampler,'--node',args.node],check=True,cwd=ROOT)
    subprocess.run([sys.executable,str(ROOT/'research/scripts/summarize_oss_source_benchmark.py'),'--benchmark',str(args.benchmark),
        '--run',str(args.comparison),'--candidate',str(destination)],check=True,cwd=ROOT)
if __name__=='__main__':main()
