"""Record canonical project history checks for the ongoing Memos collection."""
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
    history=json.loads(prior.read_text())
    canonical=json.loads((LAB/'benchmarks/memos-canonical.json').read_text())
    assert canonical['repo']=='usememos/memos' and not canonical['fork']
    paths={ROOT/p for p in history['history_files']}
    for relative in ['sliverback/harness/upstream_apps/diversity/upstreams.json',
        'sliverback/harness/upstream_apps/heldout_pinned_apps.mjs','scripts/smeagol_v12_sources.py',
        'data_smeagol_upstream_apps/train_episodes.jsonl','data_smeagol_upstream_apps/heldout_episodes.jsonl',
        'data_smeagol_upstream_apps/wave_100/projects.jsonl',
        'data_external_rl/swe_js_ts_sft_train.jsonl','data_external_rl/swe_js_ts_heldout.jsonl']:
        paths.add(ROOT/relative)
    paths.update((ROOT/'data_smeagol_v3/v14/sources').rglob('*.json'))
    records=[];matches=[]
    for path in sorted(paths):
        if not path.is_file():raise ValueError('Missing history source '+str(path))
        content=path.read_text(errors='replace')
        # Match known canonical spellings/URLs, not arbitrary mentions of the word "memos".
        hits=[m.start()for m in re.finditer(r'usememos(?:/|_|%2[fF])memos',content,re.I)]
        records.append({'path':str(path.relative_to(ROOT)),'sha256':sha(path),'canonical_mentions':len(hits)})
        if hits:matches.append({'path':str(path.relative_to(ROOT)),'count':len(hits)})
    result={'checked_at':datetime.datetime.now(datetime.timezone.utc).isoformat(),
        'canonical':canonical,'source_history_catalog_sha256':sha(prior),'history_files':records,
        'historical_matches':matches,'fresh_against_recorded_prior_browser_collections':not matches,
        'collection':'ongoing SourceMedic/Athelas Memos training-family collection',
        'rules':['All compiler variants share usememos identity and train split',
            'Later generated browser tasks must reserve usememos as already used',
            'Existing code-naming rehearsal rows are not new browser-project assignments or fresh-project evidence'],
        'source_revision':'a05e7cc30210d53e2f3ad483ab74736ddc601ee8'}
    (LAB/'benchmarks/memos-history-audit.json').write_text(json.dumps(result,indent=2))
    print(json.dumps({k:v for k,v in result.items()if k!='history_files'}))
    if matches:raise ValueError('Canonical history overlap requires item-origin review')

if __name__=='__main__':main()
