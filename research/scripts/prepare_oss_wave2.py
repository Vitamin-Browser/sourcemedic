"""Freeze the second OSS wave: canonical identities, lineage, pins and whole-family splits (no heldout).

Reads reservations.json (dev reserved first) and the history audit produced by
audit_oss_candidates.py, verifies lineage against live GitHub metadata and every
recorded project identity, and writes oss_wave_v2/manifest.json before any build.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

ROOT=Path(__file__).resolve().parents[1]
PERMITTED={'MIT','Apache-2.0','GPL-3.0','AGPL-3.0','BSD-2-Clause'}
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def api(path):
    done=subprocess.run(['gh','api',path],capture_output=True,text=True)
    if done.returncode:raise RuntimeError(path+': '+done.stderr[:200])
    return json.loads(done.stdout)
def known_identities(history_root):
    """Repository ids, owner/name strings and owners recorded anywhere in project history."""
    ids=set();names=set();owners=set()
    def add(name,ident=None):
        if name:names.add(name.lower());owners.add(name.split('/')[0].lower())
        if ident:ids.add(int(ident))
    fresh=json.loads((history_root/'data_smeagol_upstream_apps/wave_100/qa/freshness.json').read_text())
    for row in fresh['historical_identities']:
        for key in ('mention','canonical','root'):add(row.get(key))
        add(None,row.get('root_id'))
    for path in sorted((history_root/'data_smeagol_upstream_apps').glob('wave_*/projects.jsonl')):
        for line in path.read_text().splitlines():
            row=json.loads(line)
            for key in ('repository','requested_as','upstream_root'):add(row.get(key))
            add(None,row.get('repository_id'));add(None,row.get('root_id'))
    v1=json.loads((ROOT/'oss_wave_v1/manifest.json').read_text())
    for row in v1['apps']:
        add(row['repo'],row['project_id'])
        for alias in row.get('aliases_checked',[]):add(alias)
    for row in v1['rejected_candidates']:add(row['repo'])
    family=json.loads((ROOT/'spa/benchmarks/family_split.json').read_text())
    for key in ('training_families','development_families','blind_families'):owners.update(x.lower() for x in family[key])
    catalog=json.loads((ROOT/'spa/benchmarks/training-sources/catalog.json').read_text())['sources']
    for row in catalog:add(row['repo'])
    return ids,names,owners
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--history-root',type=Path,required=True)
    parser.add_argument('--wave-dir',type=Path,default=ROOT/'oss_wave_v2');args=parser.parse_args()
    wave=args.wave_dir;res=json.loads((wave/'reservations.json').read_text());audit=json.loads((wave/'history-audit.json').read_text())
    cands={c['repo']:c for c in audit['candidates']};ids,names,owners=known_identities(args.history_root)
    records=[];problems=[]
    for split in ('dev','train'):   # dev is reserved first
        for item in res[split]:
            repo=item['repo'];c=cands[repo];meta=api('repos/'+repo);head=api(f"repos/{repo}/commits/{meta['default_branch']}")
            checks={'history_match_free':not c['historical_matches'],'not_fork':not meta['fork'] and not meta.get('parent') and not meta.get('source'),
                'not_renamed':meta['full_name'].lower()==repo.lower(),'not_archived':not meta['archived'],
                'license_permitted':(meta.get('license')or{}).get('spdx_id')in PERMITTED,
                'project_id_unseen':meta['id']not in ids,'canonical_name_unseen':meta['full_name'].lower()not in names and repo.lower()not in names,
                'alias_names_unseen':all(a.lower()not in names for a in c.get('aliases',[]))}
            sibling=meta['owner']['login'].lower()in owners
            if not all(checks.values()):problems.append((repo,checks))
            records.append({'repo':meta['full_name'],'project_id':meta['id'],'family':meta['full_name'].lower(),'revision':head['sha'],
                'revision_commit_date':head['commit']['committer']['date'],'default_branch':meta['default_branch'],'license':meta['license']['spdx_id'],
                'framework_hint':item['framework_hint'],'archived':meta['archived'],'origin':'Vitamin-generated OSS source reconstruction',
                'split':split,'wave':audit['wave'],'aliases_checked':sorted(set([repo,meta['full_name'],*c.get('aliases',[])])),
                'canonical_fork':False,'history_clear':all(checks.values()),'lineage_checks':checks,'owner_has_other_recorded_projects':sibling,
                'stage':'reserved_pending_native_build','source_maps_are_evaluator_only':True,'app_variants_share_split':True})
    if problems:raise SystemExit('Lineage/history problems: '+json.dumps(problems,indent=1))
    assert len({r['project_id']for r in records})==len(records) and not any(r['split']=='heldout' for r in records)
    manifest={'wave':audit['wave'],'origin':'Generated from fresh canonical OSS app families, not synthetic templates','apps':records,
        'rejected_candidates':res['excluded'],'considered_not_reserved':sorted(set(cands)-{r['repo']for r in records}-{x['repo']for x in res['excluded']}),
        'history_audit_sha256':sha(wave/'history-audit.json'),'candidates_sha256':sha(wave/'candidates.json'),'reservations_sha256':sha(wave/'reservations.json'),
        'history_sources':len(audit['history_sources']),'heldout_split':'none in this wave','prior_waves_checked':['athelas-oss-source-v1'],
        'training_task':'compiled code to authored functions and modules; names are auxiliary targets',
        'policy':{'no_maps_or_authored_source_in_model_inputs':True,'whole_app_split':True,'no_heldout_split_in_this_wave':True,'no_positive_fragment_runtime_rewards':True,
            'compiler_variants_not_independent_families':True,'source_pair_validity':'successful complete native production build and exact pinned source-map alignment',
            'runtime_coverage_reported_separately':True,'no_single_app_dominates_training':True,'dev_reserved_before_train':True}}
    (wave/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    print(json.dumps({'apps':len(records),'splits':{s:sum(r['split']==s for r in records)for s in('dev','train')},'siblings':[r['repo']for r in records if r['owner_has_other_recorded_projects']]},indent=2))
if __name__=='__main__':main()
