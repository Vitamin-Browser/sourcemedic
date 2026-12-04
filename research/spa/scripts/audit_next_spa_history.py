"""Check acquired candidate families before generating any browser tasks."""
import os
import datetime
import hashlib
import json
from pathlib import Path
import re

LAB=Path(__file__).resolve().parents[1]
ROOT=Path(os.environ.get('VITAMIN_HISTORY_ROOT',str(LAB.parent/'external-history')))
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    prior=ROOT/'data_smeagol_upstream_apps/wave_100/qa/freshness.json'
    canonical=json.loads((LAB/'benchmarks/next-training-canonical.json').read_text())
    repos={r['repo']:r for r in canonical['repositories']}
    assert set(repos)=={'actualbudget/actual','jitsi/jitsi-meet'}
    assert all(not r['fork']and not r.get('parent')and not r.get('source')for r in repos.values())
    aliases={'actualbudget/actual':['actualbudget/actual','jlongster/actual','actualbudget/actual-server','jlongster/actual-server','actualbudget.org'],
        'jitsi/jitsi-meet':['jitsi/jitsi-meet','jitsi/meet.jit.si','meet.jit.si']}
    patterns={repo:re.compile('|'.join(re.escape(alias).replace('/',r'(?:/|_|%2[fF])')for alias in names),re.I)for repo,names in aliases.items()}
    paths={ROOT/p for p in json.loads(prior.read_text())['history_files']}
    paths.update((ROOT/'data_smeagol_v3/v14/sources').rglob('*.json'))
    paths.update((ROOT/'data_smeagol_upstream_apps').glob('wave_*/projects.jsonl'))
    for relative in ['sliverback/harness/upstream_apps/diversity/upstreams.json',
        'sliverback/harness/upstream_apps/heldout_pinned_apps.mjs','scripts/smeagol_v12_sources.py',
        'data_smeagol_upstream_apps/train_episodes.jsonl','data_smeagol_upstream_apps/heldout_episodes.jsonl',
        'data_external_rl/swe_js_ts_sft_train.jsonl','data_external_rl/swe_js_ts_heldout.jsonl']:
        paths.add(ROOT/relative)
    files=[];hits={r:[]for r in repos}
    for path in sorted(paths):
        if not path.is_file():raise ValueError('Missing history source '+str(path))
        content=path.read_text(errors='replace');files.append({'path':str(path.relative_to(ROOT)),'sha256':sha(path)})
        for repo,pattern in patterns.items():
            matches=list(pattern.finditer(content))
            if matches:hits[repo].append({'path':str(path.relative_to(ROOT)),'count':len(matches),
                'matched_aliases':sorted({m.group(0)for m in matches})})
    candidates=[]
    for repo in repos:
        source=next(r for r in json.loads((LAB/'benchmarks/training-sources/catalog.json').read_text())['sources']if r['repo']==repo)
        candidates.append({'canonical':repos[repo],'aliases_checked':aliases[repo],'source_revision':source['commit'],
            'historical_matches':hits[repo],'fresh_against_recorded_prior_browser_collections':not hits[repo],
            'split':'train','stage':'acquired; no new browser tasks generated or runtime qualification performed'})
    report={'checked_at':datetime.datetime.now(datetime.timezone.utc).isoformat(),'history_files':files,
        'canonical_receipt_sha256':sha(LAB/'benchmarks/next-training-canonical.json'),'candidates':candidates,
        'scope':'Pre-generation identity check; recheck current provenance when assembling a future wave',
        'source_history_catalog_sha256':sha(prior)}
    (LAB/'benchmarks/next-training-history-audit.json').write_text(json.dumps(report,indent=2))
    print(json.dumps({'history_sources':len(files),'candidates':candidates},indent=2))
    if any(hits.values()):raise ValueError('History overlap needs origin/split review before generation')

if __name__=='__main__':main()
