"""Reject prior application identities before source acquisition or generated tasks."""
import argparse
import hashlib
import json
from pathlib import Path
import re

ROOT=Path(__file__).resolve().parents[1]
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--history-root',type=Path,required=True)
    parser.add_argument('--candidates',type=Path,default=ROOT/'oss_candidates.json');parser.add_argument('--output',type=Path,default=ROOT/'oss-candidate-audit.json')
    parser.add_argument('--extra-source',type=Path,action='append',default=[],help='Additional history files or directories (json/jsonl/md) to scan for project identities; later waves, catalogs, prior manifests')
    args=parser.parse_args();catalog=json.loads(args.candidates.read_text());prior=args.history_root/'data_smeagol_upstream_apps/wave_100/qa/freshness.json'
    paths={args.history_root/p for p in json.loads(prior.read_text())['history_files']}
    paths.update((args.history_root/'data_smeagol_v3/v14/sources').rglob('*.json'))
    paths.update((args.history_root/'data_smeagol_upstream_apps').glob('wave_*/projects.jsonl'))
    for relative in ['sliverback/harness/upstream_apps/diversity/upstreams.json','sliverback/harness/upstream_apps/heldout_pinned_apps.mjs',
        'scripts/smeagol_v12_sources.py','data_smeagol_upstream_apps/train_episodes.jsonl','data_smeagol_upstream_apps/heldout_episodes.jsonl',
        'data_external_rl/swe_js_ts_sft_train.jsonl','data_external_rl/swe_js_ts_heldout.jsonl']:
        paths.add(args.history_root/relative)
    for extra in args.extra_source:
        paths.update(sorted(q for q in extra.rglob('*')if q.is_file()and q.suffix in{'.json','.jsonl','.md'}and'node_modules'not in q.parts)if extra.is_dir()else[extra])
    # This project has already generated Memos training items. Acquired-only
    # Actual Budget/Jitsi trees have not supplied tasks or training rows.
    paths.add(ROOT/'data_athelas_spa_verified/manifest.json')
    aliases={}
    for c in catalog['candidates']:
        for alias in [c['repo'],*c.get('aliases',[])]:aliases[alias.lower()]=c['repo']
    forms={form.encode():repo for alias,repo in aliases.items()for form in [alias,alias.replace('/','_'),alias.replace('/','%2f'),alias.replace('/','\\/')]}
    matches={c['repo']:[]for c in catalog['candidates']};history=[]
    for path in sorted(paths):
        if not path.is_file():raise ValueError('Missing required history source '+str(path))
        found={};digest=hashlib.sha256();tail=b''
        with path.open('rb')as handle:
            while block:=handle.read(8*1024*1024):
                digest.update(block);text=tail+block.lower()
                for alias,repo in forms.items():
                    if alias in text:found.setdefault(repo,set()).add(alias.decode())
                tail=text[-512:]
        history.append({'path':str(path),'sha256':digest.hexdigest()})
        for repo,seen in found.items():matches[repo].append({'path':str(path),'aliases':sorted(seen)})
    result={'wave':catalog['wave'],'history_sources':history,'candidates_sha256':sha(args.candidates),'candidates':[
        {**c,'historical_matches':matches[c['repo']],'preliminary_identity_clear':not matches[c['repo']],
            'canonical_lineage_verified':False,'stage':'requires canonical metadata and pinned revision before generation'}for c in catalog['candidates']]}
    args.output.write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps({'history_sources':len(history),'preliminary_clear':[c['repo']for c in result['candidates']if c['preliminary_identity_clear']],
        'rejected_prior_use':[c['repo']for c in result['candidates']if not c['preliminary_identity_clear']]},indent=2))

if __name__=='__main__':main()
