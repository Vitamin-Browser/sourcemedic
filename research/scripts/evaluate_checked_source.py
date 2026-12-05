"""Measure bounded compiled-feedback repair on DEV only, with sealed final grading."""
import argparse,collections,hashlib,json,subprocess,sys,threading
from concurrent.futures import ThreadPoolExecutor,as_completed
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/'research'))
from source_reconstruction import CompiledVerifier,SourceSampler,restore_checked
from assemble_oss_reconstruction import SYSTEM,SYSTEM_V2
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def load(path):return [json.loads(line)for line in path.read_text().splitlines()]if path.exists()else []
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--benchmark',type=Path,required=True);parser.add_argument('--initial',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True);parser.add_argument('--checkpoint',required=True);parser.add_argument('--label',required=True)
    parser.add_argument('--node',default='node');parser.add_argument('--max-attempts',type=int,default=3);parser.add_argument('--concurrency',type=int,default=3)
    parser.add_argument('--contextual',action='store_true');parser.add_argument('--effects',action='store_true')
    parser.add_argument('--contract',action='store_true');parser.add_argument('--repair-mode',choices=['chat','single_turn'],default='chat');args=parser.parse_args()
    manifest=json.loads((args.benchmark/'manifest.json').read_text())
    if sha(args.benchmark/'cases.jsonl')!=manifest['casesSha256']or sha(ROOT/'research/benchmarks/oss_source/callable.mjs')!=manifest['harnessSha256']:raise ValueError('Frozen final grader changed')
    cases=[row for row in load(args.benchmark/'cases.jsonl')if row['split']=='dev']
    initial={row['id']:row for row in load(args.initial/'responses.jsonl')};baseline={row['id']:row for row in load(args.initial/'results.jsonl')}
    if not cases or any(row['id']not in initial for row in cases):raise ValueError('Need matching initial outputs for all development cases')
    args.output.mkdir(parents=True,exist_ok=True)
    spec={'cases_sha256':manifest['casesSha256'],'initial_responses_sha256':sha(args.initial/'responses.jsonl'),'split':'dev',
        'checkpoint':args.checkpoint,'label':args.label,'max_attempts':args.max_attempts,'max_tokens_per_attempt':8192,'temperature':0,
        'system_prompt_sha256':hashlib.sha256((SYSTEM_V2 if args.contract else SYSTEM).encode()).hexdigest(),'repair_mode':args.repair_mode,
        'controller_sha256':sha(ROOT/'research/source_reconstruction.py'),'compiled_checker_sha256':sha(ROOT/'research/benchmarks/oss_source'/('effectful_check.mjs'if args.effects else'contextual_check.mjs'if args.contextual else'compiled_check.mjs')),
        'private_oracle_in_generation_or_feedback':False}
    # A checker module can stay unchanged while its imported probe generator or
    # OS verifier changes. Cached judgments require the full local dependency set.
    dependencies=['research/source_reconstruction.py','research/scripts/evaluate_checked_source.py',
        'research/benchmarks/oss_source/compiled_check.mjs','research/benchmarks/oss_source/contextual_check.mjs',
        'research/benchmarks/oss_source/effectful_check.mjs','research/benchmarks/oss_source/callable.mjs',
        'research/effectful_source_verifier.py','research/contextual_source_verifier.py',
        'service/src/runtime_parity_verifier.mjs','service/src/isolated_execution.mjs','service/src/isolated_execution_worker.mjs',
        'research/package-lock.json','service/package-lock.json']
    spec['specification_version']=2
    spec['verification_dependencies_sha256']={name:sha(ROOT/name)for name in dependencies}
    spec['node_version']=subprocess.check_output([args.node,'--version'],text=True).strip()
    specfile=args.output/'specification.json'
    if specfile.exists()and json.loads(specfile.read_text())!=spec:raise ValueError('Checked inference specification changed')
    specfile.write_text(json.dumps(spec,indent=2)+'\n')
    target=args.output/'results.jsonl';done={row['id']for row in load(target)}
    journal=args.output/'responses.jsonl';cache={row['key']:row['response']for row in load(journal)};lock=threading.Lock()
    sampler=SourceSampler(args.checkpoint)
    if args.effects:
        from effectful_source_verifier import EffectfulVerifier
        verify=EffectfulVerifier(args.node)
    elif args.contextual:
        from contextual_source_verifier import ContextualVerifier
        verify=ContextualVerifier(args.node)
    else:verify=CompiledVerifier(args.node)
    def evaluate(case):
        def sample(messages):
            key=hashlib.sha256(json.dumps(messages,sort_keys=True).encode()).hexdigest()
            with lock:
                if key in cache:return cache[key]
            response=sampler(messages)
            with lock:
                with journal.open('a')as handle:handle.write(json.dumps({'id':case['id'],'key':key,'response':response})+'\n');handle.flush()
                cache[key]=response
            return response
        # The controller receives compiled input only. The oracle is used below,
        # after generation/selection, to measure transfer to the frozen probes.
        result=restore_checked(case['user'],sample,verify,max_attempts=args.max_attempts,initial_response=initial[case['id']],
            system=SYSTEM_V2 if args.contract else SYSTEM,repair_mode=args.repair_mode)
        grade=None
        if result['accepted']:
            process=subprocess.run([args.node,str(ROOT/'research/benchmarks/oss_source/grade.mjs')],
                input=json.dumps({'candidate':result['raw'],'oracle':case['oracle']}),text=True,capture_output=True,check=True,timeout=40)
            grade=json.loads(process.stdout)
        return {'id':case['id'],'family':case['family'],'split':'dev','one_shot_passed':baseline[case['id']].get('grade',{}).get('behaviorPassed')is True,
            'accepted':result['accepted'],'verified_recovery_passed':result['accepted']and grade.get('behaviorPassed')is True,
            'attempts':len(result['attempts']),'result':result,'sealed_grade':grade}
    try:
        with target.open('a')as handle,ThreadPoolExecutor(max_workers=args.concurrency)as pool:
            for future in as_completed([pool.submit(evaluate,case)for case in cases if case['id']not in done]):
                result=future.result();handle.write(json.dumps(result)+'\n');handle.flush()
                print(json.dumps({k:result[k]for k in ['id','one_shot_passed','verified_recovery_passed','attempts']}),flush=True)
    finally:sampler.close()
    rows=load(target)
    def summarize(rs):return {'cases':len(rs),'one_shot_passed':sum(r['one_shot_passed']for r in rs),'verified_recovery_passed':sum(r['verified_recovery_passed']for r in rs),
        'harness_accepted':sum(r['accepted']for r in rs),'model_attempts_including_cached_first':sum(r['attempts']for r in rs)}
    report={'label':args.label,'split':'dev','overall':summarize(rows),'by_family':{f:summarize([r for r in rows if r['family']==f])for f in sorted({r['family']for r in rows})},
        'complete':len(rows)==len(cases),'production_changed':False,'readability_reviewed':False,'whole_app_recovery_tested':False,
        'budget_note':'One shot versus bounded three-attempt system; extra inference cost is explicit, not a pure weight comparison'}
    (args.output/'summary.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report,indent=2),flush=True)
if __name__=='__main__':main()
