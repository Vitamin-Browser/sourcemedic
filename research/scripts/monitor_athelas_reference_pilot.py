"""Finish paired checks and discard a rejected pilot without changing production."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT=Path(__file__).resolve().parents[1]
RUN=ROOT/'runs/athelas-spa-reference-pilot'
EVAL=ROOT/'runs/athelas-spa-reference-evaluation'
LABEL='spa-reference'

def main():
    global RUN,EVAL,LABEL
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-dir',type=Path,default=RUN)
    parser.add_argument('--eval-dir',type=Path,default=EVAL)
    parser.add_argument('--label',default=LABEL)
    parser.add_argument('--unit',default='athelas-spa-reference-pilot')
    parser.add_argument('--checkpoint-prefix',default='athelas-spa-reference-pilot')
    parser.add_argument('--baseline-results',type=Path)
    args=parser.parse_args();RUN=args.run_dir;EVAL=args.eval_dir;LABEL=args.label
    began=time.monotonic()
    while not (RUN/'checkpoint.json').exists():
        state=subprocess.check_output(['systemctl','--user','show',args.unit,'-p','ActiveState','--value'],text=True).strip()
        if state not in ['active','activating']:raise RuntimeError('Training stopped without a final checkpoint; inspect its log')
        if time.monotonic()-began>5400:raise TimeoutError('Training monitor deadline')
        time.sleep(5)
    env={**os.environ,'TINKER_API_KEY':(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())}
    command=[sys.executable,'-u','scripts/eval_athelas_spa_pilot.py','--candidate-dir',str(RUN),
        '--candidate-label',LABEL,'--output-dir',str(EVAL)]
    if args.baseline_results:command+=['--baseline-results',str(args.baseline_results)]
    subprocess.run(command,cwd=ROOT,env=env,check=True,timeout=5400)
    report=json.loads((EVAL/'results.json').read_text());baseline=report['results']['v11'];candidate=report['results'][LABEL]
    metrics={}
    for label,result in report['results'].items():
        js=result['js'];overall=js['overall']
        metrics[label]={'closure_binding_f1':js['by_suite']['eval_hairy_closure.jsonl']['mean_binding_f1'],
            'general_binding_f1':js['by_suite']['eval_v13_dev.jsonl']['mean_binding_f1'],
            'wasm_exact_parity':result['wasm']['wasm_exact_parity_rate'],'pin_preservation':result['pins']['mean_stickiness'],
            'js_errors':overall['errors'],'js_runtime_passed':overall['runtime_passed'],
            'js_runtime_exercised':overall['runtime_exercised'],'js_runtime_excluded':overall['runtime_excluded']}
    a=metrics[LABEL];b=metrics['v11']
    gates={key:a[key]+1e-8>=b[key]for key in ['closure_binding_f1','general_binding_f1','wasm_exact_parity','pin_preservation']}
    gates.update(protocol_unchanged=report['protocol_unchanged'],
        complete_counts=all(r['js']['complete']and r['js']['overall']['count']==52 and r['wasm']['count']==15 and r['pins']['count']==8 for r in report['results'].values()),
        no_js_errors=a['js_errors']==0,
        all_exercised_runtime_passed=a['js_runtime_passed']==a['js_runtime_exercised']and a['js_runtime_exercised']>=b['js_runtime_exercised'])
    decision={'metrics':metrics,'gates':gates,'development_protections_passed':all(gates.values()),
        'production_changed':False,'public_release_ready':False,
        'scope':'Repeated development protections; one new SPA training family does not establish arbitrary-SPA recovery',
        'paired_results_sha256':hashlib.sha256((EVAL/'results.json').read_bytes()).hexdigest()}
    (EVAL/'decision.json').write_text(json.dumps(decision,indent=2))
    if not all(gates.values()):
        import tinker
        os.environ['TINKER_API_KEY']=env['TINKER_API_KEY'];rest=tinker.RestClient()
        checkpoint=json.loads((RUN/'checkpoint.json').read_text());deleted=[]
        for field in ['sampler_checkpoint','training_checkpoint']:
            path=checkpoint[field]
            if not path.startswith('tinker://')or not path.rsplit('/',1)[-1].startswith(args.checkpoint_prefix+'-'):
                raise ValueError('Refusing to delete anything outside this pilot')
            rest.delete_checkpoint_from_tinker_path(path).result(timeout=60);deleted.append(path)
            (RUN/'rejection-and-deletion.json').write_text(json.dumps({'decision':str(EVAL/'decision.json'),
                'deleted_checkpoints':deleted,'production_changed':False},indent=2))
    print(json.dumps(decision,indent=2),flush=True)

if __name__=='__main__':main()
