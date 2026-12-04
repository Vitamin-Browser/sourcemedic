"""Controlled change of training parent after the V13-parent pilot failed protections."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT=Path(__file__).resolve().parents[1]
RUN=ROOT/'runs/athelas-spa-v10-pilot'
PARENT='tinker://2bb5b01b-86bb-5a72-9d43-251345dd200f:train:0/weights/web-deminify-sft-manifest-v10-state'

def main():
    RUN.mkdir(exist_ok=True)
    env={**os.environ,'TINKER_API_KEY':(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())}
    recipe={'parent':PARENT,'changed_factor':'training parent only; same 128 examples, Adam schedule, batch size, seed and LR as V13-parent pilot',
        'dataset_sha256':hashlib.sha256((ROOT/'data_athelas_spa_pilot/train.jsonl').read_bytes()).hexdigest(),
        'production_changed':False}
    (RUN/'recipe.json').write_text(json.dumps(recipe,indent=2))
    if not (RUN/'checkpoint.json').exists():
        subprocess.run([sys.executable,'-u','scripts/train_athelas_optimizer_pilot.py','--optimizer','adam',
            '--train','data_athelas_spa_pilot/train.jsonl','--output-dir',str(RUN),'--epochs','1','--batch-size','16',
            '--lr','0.000002','--warmup-steps','2','--seed','20261204','--save-every','8',
            '--ckpt-prefix','athelas-spa-v10-pilot','--init-checkpoint',PARENT],cwd=ROOT,env=env,check=True,timeout=1800)
    checkpoint=json.loads((RUN/'checkpoint.json').read_text())['sampler_checkpoint']
    tasks={
        'js':['scripts/eval_athelas_release.py','--eval','data_v13/eval_v13_dev.jsonl','--eval','data_v11/eval_hairy_closure.jsonl'],
        'wasm':['scripts/eval_manifest.py','--bench','wasm','--eval','data_v13/eval_v13_wasm_dev.jsonl'],
        'pins':['scripts/eval_manifest.py','--bench','sticky','--eval','data_v13/eval_v13_sticky_dev.jsonl']}
    def run(item):
        suite,command=item
        with (RUN/(suite+'.log')).open('a')as log:
            subprocess.run([sys.executable,'-u',*command,'--checkpoint',checkpoint,'--label','spa-v10-pilot',
                '--concurrency','3','--output-dir',str(RUN/'evaluation'/suite)],cwd=ROOT,env=env,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=2400)
        return suite,json.loads((RUN/'evaluation'/suite/'summary.json').read_text())
    with ThreadPoolExecutor(max_workers=3)as pool:results=dict(pool.map(run,tasks.items()))
    (RUN/'evaluation.json').write_text(json.dumps({'checkpoint':checkpoint,'results':results,'production_changed':False},indent=2))
    print('Completed alternative-parent pilot and development checks',flush=True)

if __name__=='__main__':main()
