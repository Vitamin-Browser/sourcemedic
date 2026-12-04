"""Publish aggregates only and prepare a private, model-blind readability review."""
import argparse
import hashlib
import json
from pathlib import Path
import random
from statistics import fmean
ROOT=Path(__file__).resolve().parents[2]
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def read(path):return [json.loads(s)for s in path.read_text().splitlines()if s]
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--benchmark',type=Path,required=True);parser.add_argument('--run',type=Path,required=True)
    parser.add_argument('--candidate',type=Path);args=parser.parse_args()
    manifest=json.loads((args.benchmark/'manifest.json').read_text());cases=read(args.benchmark/'cases.jsonl')
    directories={'inkling-mini-base':args.run/'base','athelas-v11':args.run/'v11'}
    if args.candidate:directories['oss-source-sft-v1']=args.candidate
    models={};results={};responses={}
    for label,directory in directories.items():
        summary=json.loads((directory/'summary.json').read_text());spec=json.loads((directory/'specification.json').read_text())
        if not summary['complete']or spec['cases_sha256']!=manifest['casesSha256']or spec['harness_sha256']!=manifest['harnessSha256']:raise ValueError('Require matching complete frozen runs')
        if spec['max_tokens']!=8192 or spec['temperature']!=0 or spec['effort']!=0:raise ValueError('Require identical inference budget')
        rows=read(directory/'results.jsonl');results[label]={r['id']:r for r in rows}
        if len(results[label])!=len(cases)or set(results[label])!={r['id']for r in cases}:raise ValueError('Mismatched case identities')
        responses[label]={r['id']:r for r in read(directory/'responses.jsonl')}
        models[label]={**summary,'app_macro_behavior_pass_fraction':fmean(v['behavior_passed']/v['cases']for v in summary['by_family'].values()),
            'results_sha256':sha(directory/'results.jsonl'),'responses_sha256':sha(directory/'responses.jsonl')}
    report={'protocol':manifest['protocol'],'cases':manifest['cases'],'coverage':manifest['coverage'],'cases_sha256':manifest['casesSha256'],
        'harness_sha256':manifest['harnessSha256'],'inference_budget':{'max_tokens':8192,'temperature':0,'effort':0,'attempts':1},
        'models':models,'readability_review_status':'not reviewed','embeddings_headline_eligible':False,
        'limits':manifest['limits']+['Source-map authored targets and finite probes are grading-only','V11 uses a different training/output protocol; this tests transfer, not only naming',
        'Public OSS exposure in base pretraining is unknown','Small four-app subset; one family has only one qualified case'],
        'production_changed':False}
    public=ROOT/'benchmarks/results/oss-source-callable-v1.json';public.write_text(json.dumps(report,indent=2)+'\n')
    rng=random.Random(3107);packets=[];key=[]
    for case in cases:
        labels=list(models);rng.shuffle(labels);options=[]
        for index,label in enumerate(labels):
            response=responses[label][case['id']];raw=response.get('raw','')
            try:answer=json.loads(raw)
            except Exception:answer={'invalid_response':raw}
            options.append({'option':chr(65+index),'answer':answer,'readability_rating':None,'semantic_suitability_rating':None,'notes':None})
        packets.append({'id':case['id'],'compiled_input':case['user'],'options':options})
        key.append({'id':case['id'],'family':case['family'],'option_models':{chr(65+i):label for i,label in enumerate(labels)},'authored_reference':case['oracle']['authoredSource']})
    review=args.run/'blind-source-review';review.mkdir(exist_ok=True)
    (review/'review.json').write_text(json.dumps({'instructions':'Rate readable control flow and whether names describe actual roles; do not require exact original names. Do not infer functional correctness from fluent code. Leave uncertain judgments null. No judgments have been supplied.',
        'packets':packets},indent=2)+'\n')
    (review/'private-key.json').write_text(json.dumps(key,indent=2)+'\n')
    print(json.dumps({label:value['overall']for label,value in models.items()},indent=2))
if __name__=='__main__':main()
