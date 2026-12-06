"""Build real app production stages with evaluator maps, isolated from host secrets."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor,as_completed
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import threading
import urllib.request

ROOT=Path(__file__).resolve().parents[1];LOCAL=ROOT.parent/'.local/oss-wave-v1';TOOLS=LOCAL/'tools';LOCK=threading.Lock()
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
LOADED_BUILDER_SHA=sha(Path(__file__))
def write(path,value):path.write_text(json.dumps(value,indent=2)+'\n')
def tool(package,version):
    with LOCK:
        dest=TOOLS/(package.replace('/','__').replace('@','')+'-'+version)
        if (dest/'receipt.json').exists():return dest/'package'
        request=urllib.request.Request(f'https://registry.npmjs.org/{package}/{version}',headers={'User-Agent':'SourceMedic-native-build'})
        with urllib.request.urlopen(request,timeout=60)as response:metadata=json.load(response)
        dist=metadata['dist']
        with urllib.request.urlopen(dist['tarball'],timeout=120)as response:payload=response.read()
        algorithm,wanted=dist['integrity'].split('-',1)
        if algorithm!='sha512'or base64.b64encode(hashlib.sha512(payload).digest()).decode()!=wanted:raise ValueError('Tool integrity mismatch')
        dest.mkdir(parents=True,exist_ok=True);archive=dest/'download.tgz';archive.write_bytes(payload)
        with tarfile.open(archive)as source:source.extractall(dest,filter='data')
        archive.unlink();write(dest/'receipt.json',{'package':package,'version':version,'integrity':dist['integrity'],'sha256':hashlib.sha256(payload).hexdigest()})
        return dest/'package'
def isolated(tree,cache,node,manager,cli,args,workdir,environment,network,log,overlays=None):
    command=['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session',
        '--cap-drop','ALL','--clearenv','--setenv','HOME','/tmp','--setenv','PATH','/cache/bin:/node/bin:/source/node_modules/.bin:/usr/bin:/bin',
        '--setenv','CI','true','--setenv','NODE_OPTIONS','--max-old-space-size=4096','--setenv','npm_config_cache','/cache/npm',
        '--setenv','YARN_CACHE_FOLDER','/cache/yarn','--setenv','HUSKY','0','--setenv','COREPACK_ENABLE_PROJECT_SPEC','0']
    if network:command+=['--share-net']
    for location in ['/usr','/lib','/lib64','/bin']:
        if Path(location).exists():command+=['--ro-bind',location,location]
    command+=['--dir','/etc','--ro-bind','/etc/ssl/certs','/etc/ssl/certs','--ro-bind','/etc/resolv.conf','/etc/resolv.conf',
        '--ro-bind','/etc/hosts','/etc/hosts','--ro-bind',str(node),'/node','--ro-bind',str(manager),'/manager',
        '--bind',str(tree),'/source','--bind',str(cache),'/cache','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--chdir','/source/'+workdir]
    for relative,file in (overlays or {}).items():command+=['--ro-bind',str(file),'/source/'+relative]
    for key,value in environment.items():command+=['--setenv',key,value]
    command+=['--','/node/bin/node','/manager/'+cli,*args]
    subprocess.run(command,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=1800)
def build(row,recipe):
    key=row['repo'].lower().replace('/','__');directory=LOCAL/'apps'/key
    source=json.loads((directory/'source.json').read_text());tree=Path(source['tree']);status=directory/'build.json'
    if status.exists():
        prior=json.loads(status.read_text())
        if prior.get('stage')=='native_built'and prior.get('revision')==row['revision']and prior.get('recipe')==recipe and prior.get('source_receipt_sha256')==sha(directory/'source.json'):
            return prior
    cache=directory/'dependency-cache';cache.mkdir(exist_ok=True)
    workspace=tree/recipe['workdir'];package=json.loads((workspace/'package.json').read_text())
    top=json.loads((tree/'package.json').read_text())if(tree/'package.json').exists()else package
    selected=top.get('packageManager',package.get('packageManager',''))
    selected=recipe.get('package_manager_override',selected)  # recipes may select a newer manager when the project declares none (recorded in the recipe)
    if selected.startswith('pnpm@')or(workspace/'pnpm-lock.yaml').exists()or(tree/'pnpm-lock.yaml').exists():
        kind='pnpm';version=selected.split('@',1)[1].split('+')[0]if selected.startswith('pnpm@')else'9.11.0';manager=tool('pnpm',version)
        cli=json.loads((manager/'package.json').read_text())['bin']['pnpm']
        if cli=='pnpm':
            native=tool('@pnpm/exe.linux-x64',version)
            shutil.copy2(native/'pnpm',manager/'pnpm-native');(manager/'pnpm-native').chmod(0o755)
            cli='bin/pnpm.mjs'
        install=['install','--frozen-lockfile','--ignore-scripts','--store-dir','/cache/pnpm-store'];run=['exec','vite','build','--sourcemap','hidden']
    elif selected.startswith('yarn@')or(workspace/'yarn.lock').exists():
        version=selected.split('@',1)[1].split('+')[0]if selected.startswith('yarn@')else'1.22.22';kind='yarn'
        manager=tool('yarn'if version.startswith('1.')else'@yarnpkg/cli-dist',version);cli='bin/yarn.js'
        install=['install','--frozen-lockfile','--ignore-scripts','--non-interactive']if version.startswith('1.')else['install','--immutable','--mode=skip-build']
        run=['run','vite','build','--sourcemap','hidden']if version.startswith('1.')else['exec','vite','build','--sourcemap','hidden']
    else:
        kind='npm';version=recipe.get('npm_version','10.9.8');manager=tool('npm',version);cli='bin/npm-cli.js'  # recipes may select the npm major whose lockfile format the project uses
        if not (workspace/'package-lock.json').exists()and recipe.get('allow_generated_lock'):
            install=['install','--ignore-scripts','--no-audit','--no-fund']
        else:install=['ci','--ignore-scripts','--no-audit','--no-fund']
        run=['exec','--','vite','build','--sourcemap','hidden']
    node_version=recipe.get('node_version','24.15.0');node=tool('node-linux-x64',node_version)
    if recipe.get('synthetic_git_head'):  # archives carry no git metadata; expose only the pinned commit id to build-time revision readers
        (tree/'.git').mkdir(exist_ok=True);(tree/'.git/HEAD').write_text(row['revision']+'\n');(tree/'.git/objects').mkdir(exist_ok=True);(tree/'.git/refs').mkdir(exist_ok=True)  # minimal skeleton so `git rev-parse HEAD` also reports the pin
    (cache/'bin').mkdir(exist_ok=True)
    launcher=cache/'bin'/kind;launcher.write_text('#!/bin/sh\nexec /node/bin/node /manager/'+cli+' "$@"\n');launcher.chmod(0o755)
    record={**row,'recipe':recipe,'package_manager':kind,'package_manager_version':version,'node':'24.15.0',
        'stage':'installing','lifecycle_scripts':False,'dependency_stubs':False,'source_maps_in_model_inputs':False,
        'native_configuration':True,'production_stage_only':True,'omitted_non_emitting_stages':['formatting','lint','standalone typecheck'],
        'runtime_qualified':False,'builder_sha256':LOADED_BUILDER_SHA}
    record['node']=node_version
    write(status,record)
    environment={key:(row['revision']if value=='PINNED_REVISION'else'2026-12-04T00:00:00Z'if value=='PINNED_COMMIT_TIME'else value)for key,value in recipe.get('environment',{}).items()}
    def make_overlays(name):
        overlays={};records=[]
        for relative,patches in recipe.get(name,{}).items():
            original=tree/relative;value=json.loads(original.read_text())
            for patch in patches:
                parent=value
                for key in patch['path'][:-1]:parent=parent.setdefault(key,{})
                parent[patch['path'][-1]]=patch['value']
            file=directory/name/relative;file.parent.mkdir(parents=True,exist_ok=True);write(file,value)
            overlays[relative]=file;records.append({'path':relative,'pinned_sha256':sha(original),'instrumented_sha256':sha(file),'patches':patches})
        return overlays,records
    overlays,overlay_records=make_overlays('json_overrides');install_overlays,install_records=make_overlays('install_json_overrides')
    record['configuration_instrumentation']=overlay_records;record['dependency_resolution_instrumentation']=install_records
    try:
        with (directory/'build.log').open('a')as log:
            isolated(tree,cache,node,manager,cli,install,recipe.get('install_workdir',recipe['workdir']),{k:v for k,v in environment.items()if k!='NODE_ENV'},True,log,install_overlays)
            record['stage']='building_without_network';write(status,record)
            for step in recipe.get('prepare_args',[]):isolated(tree,cache,node,manager,cli,step,recipe['workdir'],environment,False,log,overlays)
            isolated(tree,cache,node,manager,cli,recipe.get('build_args',run),recipe['workdir'],environment,False,log,overlays)
        output=tree/recipe['output']
        if not output.is_dir():raise ValueError('Native output missing at '+recipe['output'])
        generated_types=[]
        for item in source['inventory']:
            p=tree/item['path']
            if p.is_file()and sha(p)!=item['sha256']:
                if p.name.endswith('.d.ts')and any(marker in p.read_text(errors='replace')[:1000].lower()for marker in ['generated by','automatically generated','do not edit']):
                    generated_types.append({'path':item['path'],'pinned_sha256':item['sha256'],'generated_sha256':sha(p),'excluded_from_targets':True})
                else:raise ValueError('Pinned source or lockfile mutated: '+item['path'])
        capture=directory/'capture/native';maps=directory/'maps/native'
        if capture.exists():shutil.rmtree(capture)
        if maps.exists():shutil.rmtree(maps)
        capture.mkdir(parents=True);maps.mkdir(parents=True);inventory=[]
        for p in sorted(output.rglob('*')):
            if not p.is_file():continue
            relative=p.relative_to(output);dest=(maps if p.suffix=='.map'else capture)/relative
            dest.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(p,dest)
            inventory.append({'path':relative.as_posix(),'sha256':sha(p),'bytes':p.stat().st_size,'role':'evaluator_map'if p.suffix=='.map'else'shipped_input'})
        js=[p for p in inventory if p['role']=='shipped_input'and p['path'].endswith(('.js','.mjs'))]
        mapped=[p for p in inventory if p['role']=='evaluator_map']
        if not js or not mapped:raise ValueError('Native build has no emitted JS/maps')
        record.update(stage='native_built',javascript_files=len(js),javascript_bytes=sum(p['bytes']for p in js),map_files=len(mapped),files=inventory,generated_type_declarations=generated_types,
            source_receipt_sha256=sha(directory/'source.json'),capture=str(capture),evaluator_maps=str(maps))
        if(workspace/'package-lock.json').exists():record['effective_npm_lock_sha256']=sha(workspace/'package-lock.json')
        write(status,record);print(json.dumps({'repo':row['repo'],'stage':'native_built','javascript_files':len(js),'maps':len(mapped)}),flush=True)
        return record
    except Exception as error:
        record.update(stage='failed',error=str(error));write(status,record);print(json.dumps({'repo':row['repo'],'error':str(error)}),flush=True);return record
def main():
    global LOCAL,TOOLS
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--wave',default='oss_wave_v1',help='Wave directory under research/; outputs go to .local/<wave with dashes>');parser.add_argument('--repo',action='append');parser.add_argument('--workers',type=int,default=2);args=parser.parse_args();LOCAL=ROOT.parent/'.local'/args.wave.replace('_','-');TOOLS=LOCAL/'tools'
    rows=json.loads((ROOT/args.wave/'manifest.json').read_text())['apps'];recipes=json.loads((ROOT/args.wave/'recipes.json').read_text());TOOLS.mkdir(parents=True,exist_ok=True)
    rows=[r for r in rows if r['repo']in recipes and not recipes[r['repo']].get('blocked')and(not args.repo or r['repo']in args.repo)]  # recipes may record a blocked reason instead of a build
    with ThreadPoolExecutor(max_workers=args.workers)as pool:
        futures={pool.submit(build,row,recipes[row['repo']]):row for row in rows}
        for future in as_completed(futures):
            try:future.result()
            except Exception as error:print(json.dumps({'repo':futures[future]['repo'],'setup_error':str(error)}),flush=True)

if __name__=='__main__':main()
