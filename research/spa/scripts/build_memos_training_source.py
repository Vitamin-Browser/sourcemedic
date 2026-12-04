"""Build the pinned native Memos frontend in isolation; maps stay evaluator-only.

Dependency download runs without host credentials. Package scripts/configuration
execute only behind Bubblewrap. Build has no network and no dependency stubs.
This does not declare training rows ready: map alignment and runtime come next.
"""
import base64
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import urllib.request

ROOT=Path(__file__).resolve().parents[1]
TOOLS=ROOT/'benchmarks/build-toolchain'
SOURCE=ROOT/'benchmarks/training-sources/usememos_memos_a05e7cc30210/web'
RUN=ROOT/'runs/memos-native-build'

def save(name,value):
    (RUN/name).write_text(json.dumps(value,indent=2))

def acquire(package,version):
    destination=TOOLS/(package+'-'+version)
    if (destination/'receipt.json').exists():return destination/'package'
    with urllib.request.urlopen(f'https://registry.npmjs.org/{package}/{version}',timeout=60) as response:
        metadata=json.load(response)
    dist=metadata['dist']
    with urllib.request.urlopen(dist['tarball'],timeout=120) as response:payload=response.read()
    algorithm,wanted=dist['integrity'].split('-',1)
    if algorithm!='sha512' or base64.b64encode(hashlib.sha512(payload).digest()).decode()!=wanted:
        raise ValueError('Toolchain package integrity mismatch')
    destination.mkdir(parents=True,exist_ok=True)
    archive=destination/'download.tgz';archive.write_bytes(payload)
    with tarfile.open(archive) as source:source.extractall(destination,filter='data')
    archive.unlink()  # Active extracted build tool, no duplicate backup archive.
    (destination/'receipt.json').write_text(json.dumps({'package':package,'version':version,
        'url':dist['tarball'],'integrity':dist['integrity'],'sha256':hashlib.sha256(payload).hexdigest()},indent=2))
    return destination/'package'

def isolated(arguments,network=False):
    args=['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent',
        '--new-session','--cap-drop','ALL','--clearenv','--setenv','HOME','/tmp',
        '--setenv','PATH','/toolchain/node-linux-x64-24.11.1/package/bin:/usr/bin:/bin',
        '--setenv','CI','true','--setenv','NODE_OPTIONS','--max-old-space-size=3072']
    if network:args+=['--share-net']
    for location in ['/usr','/lib','/lib64','/bin']:
        if Path(location).exists():args+=['--ro-bind',location,location]
    args+=['--dir','/etc','--ro-bind','/etc/ssl/certs','/etc/ssl/certs',
        '--ro-bind','/etc/resolv.conf','/etc/resolv.conf','--ro-bind','/etc/hosts','/etc/hosts',
        '--ro-bind',str(TOOLS),'/toolchain','--bind',str(SOURCE),'/source',
        '--bind',str(RUN/'pnpm-store'),'/pnpm-store',
        '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--chdir','/source','--',
        '/toolchain/node-linux-x64-24.11.1/package/bin/node',
        '/toolchain/pnpm-11.0.1/package/bin/pnpm.cjs',*arguments]
    subprocess.run(args,check=True,timeout=1500)

def main():
    RUN.mkdir(parents=True,exist_ok=True);TOOLS.mkdir(parents=True,exist_ok=True)
    (RUN/'pnpm-store').mkdir(exist_ok=True)
    save('status.json',{'phase':'acquiring_pinned_build_tools','training_ready':False})
    acquire('node-linux-x64','24.11.1');acquire('pnpm','11.0.1')
    lock=hashlib.sha256((SOURCE/'pnpm-lock.yaml').read_bytes()).hexdigest()
    save('status.json',{'phase':'installing_without_lifecycle_scripts','training_ready':False,'lock_sha256':lock})
    isolated(['install','--frozen-lockfile','--ignore-scripts','--store-dir','/pnpm-store'],network=True)
    save('status.json',{'phase':'building_native_frontend_without_network','training_ready':False})
    isolated(['exec','vite','build','--sourcemap','hidden'])
    if hashlib.sha256((SOURCE/'pnpm-lock.yaml').read_bytes()).hexdigest()!=lock:raise ValueError('Frozen lock changed')
    catalog=json.loads((ROOT/'benchmarks/training-sources/catalog.json').read_text())
    entry=next(s for s in catalog['sources'] if s['family']=='usememos')
    for item in entry['inventory']:
        original=SOURCE.parent/item['path']
        if hashlib.sha256(original.read_bytes()).hexdigest()!=item['sha256']:raise ValueError('Pinned source changed: '+item['path'])
    output=SOURCE/'dist';files=[p for p in output.rglob('*') if p.is_file()]
    maps=[p for p in files if p.suffix=='.map'];javascript=[p for p in files if p.suffix in ('.js','.mjs')]
    if not maps or not javascript:raise ValueError('Native build did not produce JavaScript and evaluator maps')
    fixture=ROOT/'benchmarks/memos-training';fixture.mkdir(exist_ok=True)
    capture=fixture/'capture';oracle=fixture/'evaluator-only'
    for directory in (capture,oracle):
        if directory.exists():shutil.rmtree(directory)
        directory.mkdir()
    inventory=[]
    for file in files:
        relative=file.relative_to(output);target=(oracle if file.suffix=='.map' else capture)/relative
        target.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(file,target)
        inventory.append({'path':str(relative),'sha256':hashlib.sha256(file.read_bytes()).hexdigest(),'bytes':file.stat().st_size,'role':'evaluator_map' if file.suffix=='.map' else 'recovery_input'})
    save('status.json',{'phase':'native_build_complete_pending_labels_and_runtime','training_ready':False,
        'family':'usememos','partition':'train','commit':entry['commit'],'lock_sha256':lock,
        'javascript_files':len(javascript),'javascript_bytes':sum(p.stat().st_size for p in javascript),
        'maps':len(maps),'native_configuration':True,'dependency_stubs':False,'source_maps_in_recovery_input':False,
        'files':inventory})
    # dist is an intermediate copy; retain the active capture and evaluator labels.
    shutil.rmtree(output)
    print('Native frontend built; labels and runtime still required before training.',flush=True)

if __name__=='__main__':
    try:main()
    except Exception as error:
        RUN.mkdir(parents=True,exist_ok=True)
        save('status.json',{'phase':'failed','training_ready':False,'error':str(error)})
        raise
