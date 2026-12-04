"""Convert passing compiler profiles into bounded-journey-verified SFT contexts."""
from concurrent.futures import ThreadPoolExecutor,as_completed
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

ROOT=Path(__file__).resolve().parents[1]
RUN=ROOT/'runs/memos-variant-data'
PROFILES=['terser-dense','terser-private-properties','obfuscated-control-flow','closure-advanced']
STAGES=['audit_memos_map_labels.mjs','audit_memos_runtime_labels.mjs','prepare_memos_training_targets.mjs',
    'check_memos_training_targets.mjs','prepare_memos_sft_contexts.mjs']

def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profiles',nargs='+',choices=PROFILES,default=PROFILES)
    selected=parser.parse_args().profiles
    RUN.mkdir(exist_ok=True)
    recipe={name:sha(ROOT/'scripts'/name)for name in STAGES+['memos_profile_paths.mjs']}
    recipe.update({name:sha(ROOT/name)for name in ['src/ast_rename_engine.mjs','src/closure_shape_analyzer.mjs','src/formal_equivalence_checker.mjs','src/spa_workspace.mjs']})
    (RUN/'recipe.json').write_text(json.dumps(recipe,indent=2))
    report={'family':'usememos','partition':'train','compiler_variants_are_correlated':True,'profiles':{}}
    def run(profile):
        build=ROOT/'benchmarks/memos-variants'/profile/'build.json'
        manifest=json.loads(build.read_text())
        assert manifest['runtimeVerified'] and manifest['runtimeStatus']=='passed'
        state={'phase':'starting','build_sha256':sha(build),'recipe':recipe,'trainingReady':False}
        receipt=RUN/(profile+'.json')
        for stage in STAGES:
            state['phase']=stage;receipt.write_text(json.dumps(state,indent=2))
            with (RUN/(profile+'.log')).open('a')as log:
                subprocess.run(['/usr/bin/node','--max-old-space-size=4096','scripts/'+stage,'--profile',profile],
                    cwd=ROOT,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=1200)
        target=ROOT/'runs/memos-variant-target-validation'/profile
        status=json.loads((target/'status.json').read_text())
        examples=sum(1 for line in (target/'sft-contexts.jsonl').open() if line.strip())
        if not status['trainingReady'] or not examples:raise ValueError('No verified trainable contexts')
        state.update(phase='complete',trainingReady=True,examples=examples,labels=status['labels'],meaningfulRenames=status['meaningfulRenames'],
            contexts_sha256=sha(target/'sft-contexts.jsonl'),runtime_scope='bounded whole-app journey, not standalone snippet execution',rlEligible=False)
        receipt.write_text(json.dumps(state,indent=2));return profile,state
    with ThreadPoolExecutor(max_workers=2)as pool:
        futures={pool.submit(run,profile):profile for profile in selected}
        for future in as_completed(futures):
            profile=futures[future]
            try:_,state=future.result()
            except Exception as error:state={'phase':'failed','trainingReady':False,'error':str(error)}
            report['profiles'][profile]=state
            name='summary.json' if selected==PROFILES else 'subset-'+','.join(selected)+'.json'
            (RUN/name).write_text(json.dumps(report,indent=2))
            print(json.dumps({'profile':profile,**{k:v for k,v in state.items()if k!='recipe'}}),flush=True)
    if any(not p.get('trainingReady')for p in report['profiles'].values()):raise RuntimeError('Some compiler profiles need target-pipeline repair')

if __name__=='__main__':main()
