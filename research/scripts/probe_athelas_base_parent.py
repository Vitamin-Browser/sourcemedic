"""Compare a fresh base model with V11 before choosing a replacement training parent."""
from concurrent.futures import ThreadPoolExecutor,as_completed
import collections
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT=Path(__file__).resolve().parents[1]
RUN=ROOT/'runs/athelas-base-parent-probe'
V11='tinker://829ae968-2e70-5905-8688-d1b596e3ee2e:train:0/sampler_weights/athelas-26b-v11-sampler'

def main():
    RUN.mkdir(exist_ok=True)
    source=ROOT/'data_v11/eval_hairy_closure.jsonl'
    groups=collections.defaultdict(list)
    for line in source.read_text().splitlines():
        row=json.loads(line);groups[row.get('source_kind',row.get('profile','unknown'))].append(row)
    selected=[r for key in sorted(groups)for r in groups[key][:2]]
    subset=RUN/'existing-development-subset.jsonl'
    subset.write_text(''.join(json.dumps(r,separators=(',',':'))+'\n'for r in selected))
    manifest={'purpose':'Existing development cases for parent selection, never training data',
        'source_sha256':hashlib.sha256(source.read_bytes()).hexdigest(),'case_ids':[r['id']for r in selected],
        'source_kinds':dict(collections.Counter(r.get('source_kind')for r in selected)),'training_updates_performed':0}
    (RUN/'manifest.json').write_text(json.dumps(manifest,indent=2))
    tasks=[]
    for label,checkpoint in [('base','base'),('v11',V11)]:
        for suite,command in {
            'closure':['scripts/eval_athelas_release.py','--eval',str(subset)],
            'wasm':['scripts/eval_manifest.py','--bench','wasm','--eval','data_v13/eval_v13_wasm_dev.jsonl'],
            'pins':['scripts/eval_manifest.py','--bench','sticky','--eval','data_v13/eval_v13_sticky_dev.jsonl'],
        }.items():tasks.append((label,checkpoint,suite,command))
    env={**os.environ,'TINKER_API_KEY':(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())}
    report={'purpose':manifest['purpose'],'results':{},'training_updates_performed':0,'production_changed':False}
    def run(task):
        label,checkpoint,suite,command=task;directory=RUN/label/suite
        checkpoint_args=[] if checkpoint=='base'and suite!='closure'else['--checkpoint',checkpoint]
        with (RUN/(label+'-'+suite+'.log')).open('a')as log:
            subprocess.run([sys.executable,'-u',*command,*checkpoint_args,'--label',label,'--concurrency','3',
                '--output-dir',str(directory)],cwd=ROOT,env=env,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=2400)
        return label,suite,json.loads((directory/'summary.json').read_text())
    with ThreadPoolExecutor(max_workers=4)as pool:
        futures=[pool.submit(run,task)for task in tasks]
        for future in as_completed(futures):
            label,suite,result=future.result();report['results'].setdefault(label,{})[suite]=result
            (RUN/'summary.json').write_text(json.dumps(report,indent=2));print('Completed '+label+'/'+suite,flush=True)

if __name__=='__main__':main()
