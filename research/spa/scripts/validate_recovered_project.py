"""Fresh dependencies and build outside the research tree, with no credentials."""
import hashlib,json,shutil,subprocess,tempfile
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
PROJECT=ROOT/'runs/memos-workspace'
RUN=ROOT/'runs/memos-feature'
NODE=ROOT/'benchmarks/build-toolchain/node-linux-x64-24.11.1/package'

def hashes(directory):
    return {str(p.relative_to(directory)):hashlib.sha256(p.read_bytes()).hexdigest()
            for p in directory.rglob('*')if p.is_file()}

def isolated(project,args,network=False):
    command=['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent',
        '--new-session','--cap-drop','ALL','--clearenv','--setenv','HOME','/tmp',
        '--setenv','PATH','/node/bin:/usr/bin:/bin']
    if network:command+=['--share-net']
    for location in ['/usr','/lib','/lib64','/bin']:
        if Path(location).exists():command+=['--ro-bind',location,location]
    command+=['--dir','/etc','--ro-bind','/etc/ssl/certs','/etc/ssl/certs',
        '--ro-bind','/etc/resolv.conf','/etc/resolv.conf','--ro-bind','/etc/hosts','/etc/hosts',
        '--ro-bind',str(NODE),'/node','--bind',str(project),'/project',
        '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--chdir','/tmp','--',*args]
    subprocess.run(command,check=True,timeout=300)

expected=hashes(PROJECT/'dist')
with tempfile.TemporaryDirectory(prefix='memos-clean-project-')as temporary:
    clean=Path(temporary)/'project'
    shutil.copytree(PROJECT,clean,ignore=shutil.ignore_patterns('node_modules','dist'))
    isolated(clean,['/usr/bin/npm','--prefix','/project','install','--ignore-scripts','--no-audit','--no-fund'],network=True)
    isolated(clean,['/node/bin/node','/project/scripts/build.mjs','--build','/project'])
    actual=hashes(clean/'dist')
    if actual!=expected:raise ValueError('Fresh standalone build differs from the verified feature build')
    shutil.copy2(clean/'package-lock.json',PROJECT/'package-lock.json')
    report={'passed':True,'freshDependencyInstall':True,'lifecycleScriptsDisabled':True,
        'buildNetworkDisabled':True,'hostCredentialsAvailable':False,'researchTreeMounted':False,
        'cwd':'/tmp','projectPath':'/project','node':'24.11.1','outputFiles':len(actual),
        'byteIdenticalToVerifiedFeatureBuild':True,'lockSha256':hashlib.sha256((PROJECT/'package-lock.json').read_bytes()).hexdigest(),
        'outputHashes':actual}
    (RUN/'clean-project-build.json').write_text(json.dumps(report,indent=2))
print('PASS fresh standalone dependency install and unrelated-directory build; frontend output byte-identical.',flush=True)
