"""Write the public aggregate acquisition record for an OSS wave (no source code, maps, private paths or authored text).

Reads the wave manifest/recipes/status, the private build and pair receipts, the assembled dataset manifest, the
source-context audit summary and the source-project row ledgers, and writes benchmarks/results/<wave>-acquisition.json.

  python3 research/scripts/summarize_oss_wave_public.py --wave oss_wave_v3 --audit .local/source-context-audit-v3 \
      --rows .local/source-project-rows-v3 --output benchmarks/results/oss-wave-v3-acquisition.json
"""
import argparse
import collections
import datetime
import json
from pathlib import Path
import re

ROOT=Path(__file__).resolve().parents[2]
def load(path):return json.loads(Path(path).read_text())
def bundler_versions(log):
    if not log.exists():return None
    text=log.read_text(errors='replace');found=[]
    for pattern,name in((r'vite v([0-9]+\.[0-9]+)','vite'),(r'webpack ([0-9]+\.[0-9]+)\.[0-9]+ compiled','webpack')):
        versions=sorted(set(re.findall(pattern,text)))
        if versions:found.append(name+' '+'/'.join(versions))
    return ', '.join(found)or None
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--wave',default='oss_wave_v3');parser.add_argument('--audit',type=Path,required=True)
    parser.add_argument('--rows',type=Path,required=True);parser.add_argument('--output',type=Path,required=True);parser.add_argument('--notes',type=Path,default=None,help='optional JSON with limits/resources to embed')
    args=parser.parse_args();wave_dir=ROOT/'research'/args.wave;local=ROOT/'.local'/args.wave.replace('_','-')
    manifest=load(wave_dir/'manifest.json');recipes=load(wave_dir/'recipes.json');dataset=load(local/'dataset/manifest.json');audit=load(args.audit/'summary.json')
    history=load(wave_dir/'history-audit.json');reservations=load(wave_dir/'reservations.json')
    dataset_rows=collections.defaultdict(list)
    for split in('train','dev'):
        for line in(local/'dataset'/(split+'.jsonl')).read_text().split('\n'):
            if line:
                row=json.loads(line);target=json.loads(row['messages'][-1]['content']);dataset_rows[row['family']].append((row['task_type'],target.get('language')))
    ledgers={};
    for path in sorted(args.rows.glob('ledger-*.json')):ledgers[path.stem.removeprefix('ledger-')]=load(path)
    families=[];failures=[]
    for app in manifest['apps']:
        key=app['repo'].lower().replace('/','__');directory=local/'apps'/key;recipe=recipes.get(app['repo'],{})
        build=load(directory/'build.json')if(directory/'build.json').exists()else{};summary=load(directory/'pairs-native-summary.json')if(directory/'pairs-native-summary.json').exists()else{}
        family=dataset['families'].get(app['family'],{});by_disposition=audit['byApp'].get(app['family'],{}).get('rows')
        record={'repo':app['repo'],'upstream_url':app['upstream_url'],'revision':app['revision'],'license':app['license'],'framework':app['framework_hint'],'split':app['split'],
            'wave':app['wave'],'origin':app['origin'],'project_id':app['project_id'],'history_clear':app['history_clear'],'owner_has_other_recorded_projects':app['owner_has_other_recorded_projects'],
            'native_build':build.get('stage'),'package_manager':build.get('package_manager'),'bundler':recipe.get('bundler'),'bundler_versions':bundler_versions(directory/'build.log'),
            'js_files':build.get('javascript_files'),'map_files':build.get('map_files'),'js_bytes':build.get('javascript_bytes'),'raw_pairs':summary.get('pairs',0),
            'qualified':bool(family.get('ready')),'selected_rows':family.get('selected',0),'authored_files':family.get('authored_files'),'unit_kinds':family.get('unit_kinds')}
        if app.get('replacement_for'):record['replacement_for']=app['replacement_for']
        languages=collections.Counter(lang for _,lang in dataset_rows.get(app['family'],[]))
        if languages:record['languages']=dict(languages)
        if by_disposition:
            record['dispositions']={d:audit['byApp'][app['family']]['rows'][d]for d in('supported_local','linkable','staged_graph','needs_interface','uncertain')}
        ledger=ledgers.get(app['family'].replace('/','__'))
        if ledger:
            record['source_project_rows']={'considered':ledger['considered'],'adapted':ledger['adapted'],'by_contract':ledger['byContract'],'deferred':ledger['deferred']}
        if not record['qualified']:
            record['pending_reason']=recipe.get('blocked')or recipe.get('unqualified_reason')or('Native build needs repair'if build.get('stage')=='failed'else'not built')
            failures.append({'repo':app['repo'],'split':app['split'],'stage':build.get('stage')or'not attempted','reason':record['pending_reason']})
        families.append(record)
    totals=collections.Counter();by_family={}
    reasons=collections.Counter();contracts=collections.Counter();profiles=collections.Counter()
    for family,ledger in ledgers.items():
        totals['considered']+=ledger['considered'];totals['adapted']+=ledger['adapted'];contracts.update(ledger['byContract']);reasons.update(ledger['deferred'])
        by_family[family]={'adapted':ledger['adapted'],'deferred':sum(ledger['deferred'].values())}
    for path in sorted(args.rows.glob('rows-*.jsonl')):
        for line in path.read_text().split('\n'):
            if line:profiles[json.loads(line)['profile']]+=1
    by_split=collections.defaultdict(lambda:collections.Counter())
    split_of={a['family'].replace('/','__'):a['split']for a in manifest['apps']}
    for family,ledger in ledgers.items():
        by_split[split_of[family]]['adapted']+=ledger['adapted'];by_split[split_of[family]]['considered']+=ledger['considered']
    qualified={s:sum(1 for f in families if f['qualified']and f['split']==s)for s in('dev','train')}
    reserved={s:sum(1 for a in manifest['apps']if a['split']==s)for s in('dev','train')}
    out={'wave':manifest['wave'],'date':datetime.date.today().isoformat(),
        'purpose':'Aggregate of the third OSS source-reconstruction acquisition: identity reservation, native builds with private evaluator maps, pair extraction, context audit and teacher-adapted source-project rows. No source code, maps or private paths are included.',
        'history_check':{'sources_scanned':len(history['history_sources']),'method':'project-history auditor over the Vitamin catalogs named in DIVERSITY.md and the data directories, the three earlier OSS waves (manifests, reservations, candidates, history audits), the source-recovery family split and catalogs, and the 30 listed upstream projects; lineage verification (canonical id, not-a-fork, not-renamed, not-archived, license) against recorded project ids, names, aliases and owners. Sealed held-out files were scanned for project identity strings only; no held-out example content was opened or assembled.',
            'candidates_considered':len(history['candidates']),'rejected_prior_use':[c['repo']for c in history['candidates']if c['historical_matches']],'exclusions':reservations['excluded'],
            'replacements':[{k:v for k,v in r.items()if k!='framework_hint'}for r in reservations.get('replacements',[])]},
        'splits':{'dev_reserved_first':True,'heldout':'none in this wave','reserved':reserved,'qualified_families':qualified,'rows':{s:dataset['splits'][s]['examples']for s in('train','dev','heldout')}},
        'families':families,'failures':failures,
        'context_audit':{'rows':audit['rows'],'splits_audited':audit['splitsAudited'],'heldout_opened':audit['heldoutOpened'],'model_calls':audit['modelCalls'],
            'dispositions_overall':{d:audit['overall']['rows'][d]for d in('supported_local','linkable','staged_graph','needs_interface','uncertain')},
            'dispositions_by_split':{s:{d:v['rows'][d]for d in('supported_local','linkable','staged_graph','needs_interface','uncertain')}for s,v in audit['bySplit'].items()},
            'dispositions_by_task':{s:{d:v['rows'][d]for d in('supported_local','linkable','staged_graph','needs_interface','uncertain')}for s,v in audit['byTask'].items()},
            'app_macro_fraction':audit['overall']['appMacroFraction'],'reasons':audit['reasons'],'closure':audit['closure']},
        'source_project_rows':{'considered':totals['considered'],'adapted':totals['adapted'],'by_contract':dict(contracts),'by_profile':dict(profiles),'by_split':{s:dict(c)for s,c in by_split.items()},
            'deferred_by_reason':dict(reasons),'by_family':by_family,'behavior_verified':False,'note':'supported_local and linkable function rows only; staged_graph and needs_interface rows and all module rows are not adapted by this builder'},
        'dataset_filters':dataset['filters']}
    if args.notes:out.update(load(args.notes))
    args.output.write_text(json.dumps(out,indent=1)+'\n')
    print(json.dumps({'families':len(families),'qualified':qualified,'adapted':totals['adapted'],'failures':len(failures)}))
if __name__=='__main__':main()
