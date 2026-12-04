"""Revalidate existing teacher projects under the stabilized application harness."""
from concurrent.futures import ThreadPoolExecutor,as_completed
import hashlib
import json
from pathlib import Path
import subprocess

ROOT=Path(__file__).resolve().parents[1]
PROFILES=['native-oxc','terser-dense','terser-private-properties','obfuscated-control-flow','closure-advanced']
RUN=ROOT/'runs/memos-final-target-checks'
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    RUN.mkdir(exist_ok=True)
    report={'family':'usememos','partition':'train','compiler_variants_are_correlated':True,'profiles':{}}
    def run(profile):
        target=ROOT/'runs'/('memos-target-validation' if profile=='native-oxc' else 'memos-variant-target-validation/'+profile)
        with (RUN/(profile+'.log')).open('w')as log:
            for name in ['check_memos_training_targets.mjs','prepare_memos_sft_contexts.mjs']:
                subprocess.run(['/usr/bin/node','--max-old-space-size=4096','scripts/'+name,'--profile',profile],
                    cwd=ROOT,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=900)
        state=json.loads((target/'status.json').read_text())
        contexts=target/'sft-contexts.jsonl'
        comparison=target/'comparison.json'
        assert state['trainingReady'] and json.loads(comparison.read_text())['status']=='passed'
        result={**state,'examples':sum(1 for line in contexts.open() if line.strip()),'contexts_sha256':sha(contexts),
            'comparison_sha256':sha(comparison),'check_script_sha256':sha(ROOT/'scripts/check_memos_training_targets.mjs'),
            'context_script_sha256':sha(ROOT/'scripts/prepare_memos_sft_contexts.mjs')}
        return profile,result
    with ThreadPoolExecutor(max_workers=2)as pool:
        futures={pool.submit(run,p):p for p in PROFILES}
        for future in as_completed(futures):
            profile=futures[future]
            try:_,result=future.result()
            except Exception as error:result={'phase':'failed','trainingReady':False,'error':str(error)}
            report['profiles'][profile]=result
            (RUN/'summary.json').write_text(json.dumps(report,indent=2))
            print(json.dumps({'profile':profile,**result}),flush=True)
    if any(not p.get('trainingReady') for p in report['profiles'].values()):raise RuntimeError('Teacher revalidation incomplete')

if __name__=='__main__':main()
