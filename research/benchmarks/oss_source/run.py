"""Paired source-output evaluation; persist raw responses before isolated grading."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time

ROOT=Path(__file__).resolve().parents[3]
sys.path.insert(0,str(ROOT/'research/scripts'))
from assemble_oss_reconstruction import SYSTEM,SYSTEM_V2
from train_sft import load_api_key,DEFAULT_MODEL

V11='tinker://829ae968-2e70-5905-8688-d1b596e3ee2e:train:0/sampler_weights/athelas-26b-v11-sampler'
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def rows(path):return [json.loads(s)for s in path.read_text().splitlines()if s.strip()]if path.exists()else []
def summary(results):
    return {'cases':len(results),'errors':sum(bool(r.get('error'))for r in results),
        'source_compiles':sum(r.get('grade',{}).get('sourceCompiles')is True for r in results),
        'behavior_passed':sum(r.get('grade',{}).get('behaviorPassed')is True for r in results),
        'readability_reviewed':0,'whole_app_recovery_tested':False}
def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--benchmark',type=Path,required=True);parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--label',required=True);parser.add_argument('--checkpoint',required=True,help='base, v11, or a sampler URI')
    parser.add_argument('--node',default='node');parser.add_argument('--max-tokens',type=int,default=8192);parser.add_argument('--concurrency',type=int,default=2)
    parser.add_argument('--split',choices=['all','dev','heldout'],default='all');parser.add_argument('--contract',action='store_true')
    args=parser.parse_args();args.output.mkdir(parents=True,exist_ok=True)
    manifest=json.loads((args.benchmark/'manifest.json').read_text());casefile=args.benchmark/'cases.jsonl'
    if sha(casefile)!=manifest['casesSha256']or sha(Path(__file__).with_name('callable.mjs'))!=manifest['harnessSha256']:
        raise ValueError('Frozen cases or callable harness changed; qualify a new benchmark')
    cases=rows(casefile);assert len(cases)==manifest['cases']and len({r['id']for r in cases})==len(cases)
    if args.split!='all':cases=[r for r in cases if r['split']==args.split]
    system=SYSTEM_V2 if args.contract else SYSTEM
    if not cases:raise ValueError('Empty benchmark')
    spec={'cases_sha256':sha(casefile),'harness_sha256':manifest['harnessSha256'],'runner_sha256':sha(Path(__file__)),
        'system_prompt_sha256':hashlib.sha256(system.encode()).hexdigest(),'selected_split':args.split,'label':args.label,'checkpoint':args.checkpoint,
        'base_model':DEFAULT_MODEL,'max_tokens':args.max_tokens,'temperature':0,'effort':0,'attempts_per_case':1,
        'private_oracles_in_prompts':False}
    specfile=args.output/'specification.json'
    if specfile.exists():
        if json.loads(specfile.read_text())!=spec:raise ValueError('Evaluation specification changed; use a fresh directory')
    else:specfile.write_text(json.dumps(spec,indent=2)+'\n')
    responses=args.output/'responses.jsonl';resultfile=args.output/'results.jsonl'
    previous={r['id']:r for r in rows(responses)};graded={r['id']:r for r in rows(resultfile)}
    pending=[r for r in cases if r['id']not in previous]
    if pending:
        load_api_key()
        import tinker
        from tinker import types
        from tinker_cookbook import model_info
        from tinker_cookbook.renderers import get_renderer
        from tinker_cookbook.tokenizer_utils import get_tokenizer
        tokenizer=get_tokenizer(DEFAULT_MODEL);renderer=get_renderer(model_info.get_recommended_renderer_name(DEFAULT_MODEL),tokenizer)
        service=tinker.ServiceClient();checkpoint=V11 if args.checkpoint=='v11'else args.checkpoint
        sampler=service.create_sampling_client(**({'base_model':DEFAULT_MODEL}if checkpoint=='base'else{'model_path':checkpoint})).result(timeout=180)
        def sample(case):
            start=time.monotonic()
            try:
                messages=[{'role':'system','content':system},{'role':'user','content':json.dumps(case['user'],separators=(',',':'))}]
                response=sampler.sample(prompt=renderer.build_generation_prompt(messages,effort=0),num_samples=1,
                    sampling_params=types.SamplingParams(max_tokens=args.max_tokens,temperature=0,stop=renderer.get_stop_sequences())).result(timeout=240)
                seq=response.sequences[0];parsed,_=renderer.parse_response(list(seq.tokens));content=parsed.get('content','')
                text='\n'.join(part.get('text','')for part in content if part.get('type')=='text')if isinstance(content,list)else str(content)
                return {'id':case['id'],'raw':text,'tokens':len(seq.tokens),'elapsed_s':time.monotonic()-start}
            except Exception as error:return {'id':case['id'],'error':f'{type(error).__name__}: {error}'[:500],'elapsed_s':time.monotonic()-start}
        try:
            with responses.open('a')as handle,ThreadPoolExecutor(max_workers=args.concurrency)as pool:
                for future in as_completed([pool.submit(sample,case)for case in pending]):
                    response=future.result();handle.write(json.dumps(response)+'\n');handle.flush();previous[response['id']]=response
                    print(json.dumps({'label':args.label,'sampled':len(previous),'total':len(cases)}),flush=True)
        finally:
            try:service.close('success','oss-source-evaluation').result(timeout=15)
            except Exception:pass
    with resultfile.open('a')as handle:
        for case in cases:
            if case['id']in graded:continue
            response=previous[case['id']];result={'id':case['id'],'family':case['family'],'split':case['split']}
            if 'error'in response:result['error']=response['error']
            else:
                process=subprocess.run([args.node,str(Path(__file__).with_name('grade.mjs'))],
                    input=json.dumps({'candidate':response['raw'],'oracle':case['oracle']}),text=True,capture_output=True,timeout=40,check=True)
                result['grade']=json.loads(process.stdout)
            handle.write(json.dumps(result)+'\n');handle.flush();graded[case['id']]=result
    results=list(graded.values());report={'label':args.label,'complete':len(results)==len(cases),'overall':summary(results),
        'by_family':{family:summary([r for r in results if r['family']==family])for family in sorted({r['family']for r in results})},
        'limits':manifest['limits'],'semantic_quality_claim':False,'production_changed':False}
    (args.output/'summary.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps(report,indent=2),flush=True)
if __name__=='__main__':main()
