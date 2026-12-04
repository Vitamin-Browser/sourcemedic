"""Select only existing train-wave units for compiled-verified repair trajectories."""
import collections,hashlib,json,random,subprocess
from pathlib import Path
from assemble_oss_reconstruction import content
ROOT=Path(__file__).resolve().parents[2];LOCAL=ROOT/'.local/oss-wave-v1'
def main():
    groups=collections.defaultdict(list)
    for file in sorted((LOCAL/'apps').glob('*/pairs-*.jsonl')):
        for line in file.open():
            row=json.loads(line)
            if row['split']!='train'or row['unitKind']!='function'or not 150<=len(row['source'])<=5000:continue
            user,target=content(row)
            if len(json.dumps(user))>32000:continue
            key=hashlib.sha256((row['family']+json.dumps(user,sort_keys=True)).encode()).hexdigest()
            groups[row['family']].append({'id':'repair-parent-'+key[:24],'family':row['family'],'split':'train','unit':user,'teacher':target,
                'provenance':{k:row[k]for k in ['repo','revision','wave','origin','authoredPath','authoredSha256','authoredStart','authoredEnd','compiledChunkSha256','mapSha256','profile','license']}})
    selected=[]
    for family,rows in sorted(groups.items()):
        random.Random('repair-parent:'+family).shuffle(rows)
        # Hard compiler variants are a curriculum, not independent app families.
        rows.sort(key=lambda r:r['provenance']['profile']=='native-production')
        selected.extend(rows[:1000])
    out=LOCAL/'repair-training';out.mkdir(exist_ok=True)
    file=out/'parents.jsonl'
    if file.exists():raise ValueError('Repair parents already frozen')
    file.write_text(''.join(json.dumps(row)+'\n'for row in selected))
    print(json.dumps({'candidate_parents':len(selected),'families':dict(collections.Counter(r['family']for r in selected))},indent=2))
if __name__=='__main__':main()
