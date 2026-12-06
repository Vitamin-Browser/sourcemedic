"""Acquire pinned complete app trees; no third-party code runs on the host."""
from concurrent.futures import ThreadPoolExecutor,as_completed
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import tarfile
import urllib.request

ROOT=Path(__file__).resolve().parents[1];LOCAL=ROOT.parent/'.local/oss-wave-v1'
LIMITS={'archive_mb':250,'tree_mb':2048};RECIPES={}
def digest(path):
    h=hashlib.sha256()
    with path.open('rb')as f:
        while chunk:=f.read(1024*1024):h.update(chunk)
    return h.hexdigest()
def acquire(row):
    key=row['repo'].lower().replace('/','__');out=LOCAL/'apps'/key;out.mkdir(parents=True,exist_ok=True)
    receipt=out/'source.json'
    if receipt.exists():
        prior=json.loads(receipt.read_text())
        if prior['revision']!=row['revision']:raise ValueError('Pinned source changed; refuse replacement')
        return prior
    if row.get('reuse_acquired_only_tree'):
        tree=ROOT/row['reuse_acquired_only_tree'];archive_sha=None
    else:
        archive=out/'download.tar.gz';url=f'https://codeload.github.com/{row["repo"]}/tar.gz/{row["revision"]}'
        with urllib.request.urlopen(urllib.request.Request(url,headers={'User-Agent':'SourceMedic-paired-source'}),timeout=120)as response,archive.open('wb')as f:
            total=0
            while chunk:=response.read(1024*1024):
                total+=len(chunk)
                if total>LIMITS['archive_mb']*1024*1024:
                    archive.unlink(missing_ok=True)
                    raise ValueError('Archive exceeds acquisition bound; partial download removed')
                f.write(chunk)
        archive_sha=digest(archive);stage=out/'extracting'
        if stage.exists():shutil.rmtree(stage)
        stage.mkdir()
        with tarfile.open(archive)as package:
            members=package.getmembers()
            if len(members)>150000 or sum(m.size for m in members)>LIMITS['tree_mb']*1024**2:raise ValueError('Tree exceeds acquisition bound')
            package.extractall(stage,filter='data')
        children=list(stage.iterdir());assert len(children)==1 and children[0].is_dir()
        tree=out/'source';children[0].rename(tree);stage.rmdir();archive.unlink()
        for sub in RECIPES.get(row['repo'],{}).get('submodules',[]):  # pinned git submodules are absent from GitHub archives; recipes name each pinned gitlink
            place=tree/sub['path'];assert place.is_dir()and not any(place.iterdir()),'Submodule path is not an empty placeholder'
            subarchive=out/'submodule.tar.gz';url=f'https://codeload.github.com/{sub["repo"]}/tar.gz/{sub["sha"]}'
            with urllib.request.urlopen(urllib.request.Request(url,headers={'User-Agent':'SourceMedic-paired-source'}),timeout=120)as response:subarchive.write_bytes(response.read(LIMITS['archive_mb']*1024*1024))
            substage=out/'submodule-extracting'
            if substage.exists():shutil.rmtree(substage)
            substage.mkdir()
            with tarfile.open(subarchive)as package:package.extractall(substage,filter='data')
            (child,)=list(substage.iterdir());place.rmdir();child.rename(place);substage.rmdir();subarchive.unlink()
    inventory=[];licenses={}
    for p in sorted(tree.rglob('*')):
        if p.is_symlink()or not p.is_file()or any(x in {'node_modules','.git','.yarn'}for x in p.relative_to(tree).parts):continue
        relative=p.relative_to(tree).as_posix()
        if p.suffix in {'.js','.jsx','.ts','.tsx','.mjs','.cjs','.vue','.svelte','.css','.scss','.json','.html'}or p.name.endswith('.lock')or p.name in {'pnpm-lock.yaml','yarn.lock'}:
            inventory.append({'path':relative,'sha256':digest(p),'bytes':p.stat().st_size})
        if p.parent==tree and p.name.lower().startswith(('license','copying')):licenses[p.name]=digest(p)
    if not licenses:raise ValueError('Missing source license')
    record={**row,'tree':str(tree),'archive_sha256':archive_sha,'inventory':inventory,'license_files':licenses,
        'third_party_scripts_executed':False,'stage':'acquired_pending_native_build'}
    receipt.write_text(json.dumps(record,indent=2)+'\n');return record
def main():
    global LOCAL
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--wave',default='oss_wave_v1',help='Wave directory under research/; outputs go to .local/<wave with dashes>');parser.add_argument('--only',action='append');parser.add_argument('--max-archive-mb',type=int,default=250);parser.add_argument('--max-tree-mb',type=int,default=2048)
    args=parser.parse_args();LIMITS.update(archive_mb=args.max_archive_mb,tree_mb=args.max_tree_mb);LOCAL=ROOT.parent/'.local'/args.wave.replace('_','-')
    rows=json.loads((ROOT/args.wave/'manifest.json').read_text())['apps'];LOCAL.mkdir(exist_ok=True)
    if(ROOT/args.wave/'recipes.json').exists():RECIPES.update(json.loads((ROOT/args.wave/'recipes.json').read_text()))
    if args.only:rows=[row for row in rows if row['repo']in args.only]
    report={'apps':[],'failures':[]}
    with ThreadPoolExecutor(max_workers=3)as pool:
        futures={pool.submit(acquire,row):row for row in rows}
        for future in as_completed(futures):
            row=futures[future]
            try:
                got=future.result();report['apps'].append({k:v for k,v in got.items()if k!='inventory'})
                print(json.dumps({'repo':row['repo'],'stage':got['stage'],'source_files':len(got['inventory'])}),flush=True)
            except Exception as error:
                failure={'repo':row['repo'],'revision':row['revision'],'error':str(error)}
                directory=LOCAL/'apps'/row['repo'].lower().replace('/','__');directory.mkdir(parents=True,exist_ok=True)
                (directory/'acquisition-failure.json').write_text(json.dumps(failure,indent=2)+'\n')
                report['failures'].append(failure);print(json.dumps(failure),flush=True)
            (LOCAL/'acquisition.json').write_text(json.dumps(report,indent=2)+'\n')
    if report['failures']:raise RuntimeError('Some sources need acquisition repair; see acquisition.json')

if __name__=='__main__':main()
