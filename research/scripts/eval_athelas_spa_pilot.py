"""Paired development protections for the SPA pilot; never changes production."""
from concurrent.futures import ThreadPoolExecutor
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT=Path(__file__).resolve().parents[1]
RUN=ROOT/'runs/athelas-spa-pilot-evaluation'

def main():
    global RUN
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate-dir',type=Path,default=ROOT/'runs/athelas-spa-pilot')
    parser.add_argument('--output-dir',type=Path,default=RUN)
    parser.add_argument('--candidate-label',default='spa-pilot')
    parser.add_argument('--baseline-results',type=Path,help='Reuse complete V11/V13 measurements only when verifier, data and runtime match')
    args=parser.parse_args();RUN=args.output_dir
    RUN.mkdir(exist_ok=True)
    candidate=json.loads((args.candidate_dir/'checkpoint.json').read_text())['sampler_checkpoint']
    models={'v11':'tinker://829ae968-2e70-5905-8688-d1b596e3ee2e:train:0/sampler_weights/athelas-26b-v11-sampler',
        'v13':'tinker://9cacbec8-2d24-5f9d-9620-a702e2f931b4:train:0/sampler_weights/athelas-v13-recovery-rl-step16-sampler',
        args.candidate_label:candidate}
    env={**os.environ,'TINKER_API_KEY':(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())}
    tasks=[]
    for label,checkpoint in models.items():
        if args.baseline_results and label in {'v11','v13'}:continue
        for suite,command in {
            'js':['scripts/eval_athelas_release.py','--eval','data_v13/eval_v13_dev.jsonl','--eval','data_v11/eval_hairy_closure.jsonl'],
            'wasm':['scripts/eval_manifest.py','--bench','wasm','--eval','data_v13/eval_v13_wasm_dev.jsonl'],
            'pins':['scripts/eval_manifest.py','--bench','sticky','--eval','data_v13/eval_v13_sticky_dev.jsonl'],
        }.items():tasks.append((label,suite,checkpoint,command))
    def run(task):
        label,suite,checkpoint,command=task
        directory=RUN/label/suite;directory.parent.mkdir(parents=True,exist_ok=True)
        with (RUN/(label+'-'+suite+'.log')).open('a')as log:
            print('Evaluating '+label+'/'+suite,flush=True)
            subprocess.run([sys.executable,'-u',*command,'--checkpoint',checkpoint,'--label',label,
                '--concurrency','3','--output-dir',str(directory)],cwd=ROOT,env=env,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=2400)
        return label,suite,json.loads((directory/'summary.json').read_text())
    def fingerprint():
        paths=list((ROOT/'src').rglob('*.py'))+list((ROOT/'src').rglob('*.mjs'))
        paths += [ROOT/'scripts'/name for name in ['eval_athelas_release.py','eval_manifest.py']]
        paths += [ROOT/path for path in ['data_v13/eval_v13_dev.jsonl','data_v11/eval_hairy_closure.jsonl',
            'data_v13/eval_v13_wasm_dev.jsonl','data_v13/eval_v13_sticky_dev.jsonl']]
        return {str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest()for p in sorted(paths)}
    frozen=fingerprint()
    report={'models':models,'purpose':'development protections; repeated existing suites, not a new blind result',
        'protocol_hashes':frozen,
        'runtime':{'node':subprocess.check_output(['node','--version'],text=True).strip(),'python':sys.version},
        'production_changed':False,'results':{}}
    if args.baseline_results:
        prior=json.loads(args.baseline_results.read_text())
        if prior['protocol_hashes']!=frozen or prior['runtime']!=report['runtime']or not prior['protocol_unchanged']:
            raise ValueError('Cached baselines used different verifier, data or runtime')
        for label in ['v11','v13']:
            if prior['models'][label]!=models[label]or set(prior['results'][label])!={'js','wasm','pins'}:
                raise ValueError('Incomplete or different baseline')
            report['results'][label]=prior['results'][label]
        report['baseline_reuse']={'path':str(args.baseline_results),'sha256':hashlib.sha256(args.baseline_results.read_bytes()).hexdigest(),
            'scope':'Existing frozen-protocol baselines; only the new candidate is sampled in this run'}
    (RUN/'results.json').write_text(json.dumps(report,indent=2))
    with ThreadPoolExecutor(max_workers=3)as pool:
        for label,suite,result in pool.map(run,tasks):
            report['results'].setdefault(label,{})[suite]=result
            (RUN/'results.json').write_text(json.dumps(report,indent=2))
    report['protocol_unchanged']=frozen==fingerprint()
    (RUN/'results.json').write_text(json.dumps(report,indent=2))
    if not report['protocol_unchanged']:raise RuntimeError('Evaluation protocol changed during the paired run')
    print('Completed all paired development checks',flush=True)

if __name__=='__main__':main()
