"""Summarize authoritative per-app receipts, including incomplete coverage."""
import argparse
import collections
import hashlib
import json
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2];LOCAL=ROOT/'.local/oss-wave-v1'
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def main():
    global LOCAL
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--wave',default='oss_wave_v1');parser.add_argument('--dataset',type=Path,default=None);args=parser.parse_args()
    LOCAL=ROOT/'.local'/args.wave.replace('_','-');args.dataset=args.dataset or LOCAL/'dataset'
    wave=json.loads((ROOT/'research'/args.wave/'manifest.json').read_text())
    dataset=args.dataset/'manifest.json';assembly=json.loads(dataset.read_text())if dataset.exists()else {}
    apps=[];totals=collections.Counter();licenses=[]
    recipes_file=ROOT/'research'/args.wave/'recipes.json';recipes=json.loads(recipes_file.read_text())if recipes_file.exists()else{}
    for row in wave['apps']:
        directory=LOCAL/'apps'/row['repo'].lower().replace('/','__')
        record={k:row[k]for k in ['repo','revision','split','license']};record.update(acquired=False,native_built=False,raw_pairs=0,selected_examples=0,runtime_qualified=False)
        for name in ['source','build','pairs-native-summary']:
            file=directory/(name+'.json')
            if not file.exists():continue
            data=json.loads(file.read_text());record[name+'_receipt_sha256']=sha(file)
            if name=='source':
                record['acquired']=True
                for name_,digest in data['license_files'].items():
                    original=Path(data['tree'])/name_
                    if sha(original)!=digest:raise ValueError('License file changed')
                    dest=args.dataset/'notices'/row['repo'].lower().replace('/','__')/name_;dest.parent.mkdir(parents=True,exist_ok=True);dest.write_bytes(original.read_bytes())
                    licenses.append({'repo':row['repo'],'revision':row['revision'],'license':row['license'],'file':str(dest.relative_to(args.dataset)),'sha256':digest})
            if name=='build':record.update(native_built=data['stage']=='native_built',build_stage=data['stage'])
            if name=='pairs-native-summary':record['raw_pairs']=data['pairs']
        family=assembly.get('families',{}).get(row['family'],{})
        record.update(selected_examples=family.get('selected',0),family_qualified=family.get('ready',False))
        repairs=assembly.get('repair_curriculum',{}).get('families',{}).get(row['family'],0)
        record['selected_examples']+=repairs
        if not record['acquired']:record['pending_reason']='Bounded acquisition failed'if(directory/'acquisition-failure.json').exists()else'Not acquired'
        elif not record['native_built']:record['pending_reason']=recipes.get(row['repo'],{}).get('blocked')or('Native build needs repair'if record.get('build_stage')=='failed'else'Native adapter/build pending')
        elif not record['family_qualified']:record['pending_reason']=recipes.get(row['repo'],{}).get('unqualified_reason')or'Source-body coverage below family threshold'
        apps.append(record)
        for key in ['acquired','native_built','family_qualified']:totals[key]+=int(record[key])
        totals['raw_pairs']+=record['raw_pairs']
    report={'wave':wave['wave'],'reserved_app_families':len(apps),'totals':dict(totals),'dataset_splits':assembly.get('splits',{}),
        'apps':apps,'maps_in_model_inputs':False,'whole_app_recovery_qualified':False,'training_claim':'Native build/source-aligned supervision; runtime qualification is separate'}
    (LOCAL/'status.json').write_text(json.dumps(report,indent=2)+'\n')
    (args.dataset/'notices.json').write_text(json.dumps(licenses,indent=2)+'\n')
    (ROOT/'research'/args.wave/'status.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps({k:v for k,v in report.items()if k!='apps'},indent=2))
if __name__=='__main__':main()
