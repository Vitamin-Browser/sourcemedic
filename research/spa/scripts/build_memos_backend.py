"""Compile the pinned real Memos backend without exposing host credentials."""
import hashlib
import datetime
import json
from pathlib import Path
import subprocess
import tarfile
import urllib.request

ROOT=Path(__file__).resolve().parents[1]
SOURCE=ROOT/'benchmarks/training-sources/usememos_memos_a05e7cc30210'
RUN=ROOT/'runs/memos-backend'
TOOLS=ROOT/'benchmarks/build-toolchain'
VERSION='go1.27.4'

def status(phase,**extra):
    (RUN/'status.json').write_text(json.dumps({'phase':phase,**extra},indent=2))

def acquire():
    target=TOOLS/VERSION
    if (target/'receipt.json').exists():return
    with urllib.request.urlopen('https://go.dev/dl/?mode=json&include=all',timeout=60) as response:
        releases=json.load(response)
    release=next(r for r in releases if r['version']==VERSION)
    artifact=next(f for f in release['files'] if f['os']=='linux' and f['arch']=='amd64' and f['kind']=='archive')
    url='https://dl.google.com/go/'+artifact['filename']
    with urllib.request.urlopen(url,timeout=180) as response:payload=response.read()
    if hashlib.sha256(payload).hexdigest()!=artifact['sha256']:raise ValueError('Go archive checksum mismatch')
    target.mkdir(parents=True,exist_ok=True)
    archive=target/'download.tar.gz';archive.write_bytes(payload)
    with tarfile.open(archive) as source:source.extractall(target,filter='data')
    archive.unlink()
    (target/'receipt.json').write_text(json.dumps({'url':url,**artifact},indent=2))

def isolated(arguments,network=False):
    args=['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent',
        '--new-session','--cap-drop','ALL','--clearenv','--setenv','HOME','/tmp',
        '--setenv','PATH','/toolchain/go/bin:/usr/bin:/bin','--setenv','GOROOT','/toolchain/go',
        '--setenv','GOPATH','/cache/gopath','--setenv','GOCACHE','/cache/build',
        '--setenv','GOTOOLCHAIN','local','--setenv','CGO_ENABLED','0','--setenv','GOMAXPROCS','2']
    if network:args+=['--share-net']
    else:args+=['--setenv','GOPROXY','off','--setenv','GOSUMDB','off']
    for location in ['/usr','/lib','/lib64','/bin']:
        if Path(location).exists():args+=['--ro-bind',location,location]
    args+=['--dir','/etc','--ro-bind','/etc/ssl/certs','/etc/ssl/certs',
        '--ro-bind','/etc/resolv.conf','/etc/resolv.conf','--ro-bind','/etc/hosts','/etc/hosts',
        '--ro-bind',str(TOOLS/VERSION),'/toolchain','--ro-bind',str(SOURCE),'/source',
        '--bind',str(RUN/'cache'),'/cache','--bind',str(RUN/'output'),'/out',
        '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--chdir','/source','--',
        '/toolchain/go/bin/go',*arguments]
    subprocess.run(args,check=True,timeout=1500)

def main():
    RUN.mkdir(parents=True,exist_ok=True)
    for name in ('cache','output'):(RUN/name).mkdir(exist_ok=True)
    hashes={name:hashlib.sha256((SOURCE/name).read_bytes()).hexdigest() for name in ('go.mod','go.sum')}
    status('acquiring_pinned_go',source_hashes=hashes);acquire()
    status('downloading_verified_modules_without_host_credentials',source_hashes=hashes)
    isolated(['mod','download'],network=True)
    status('compiling_backend_without_network',source_hashes=hashes)
    commit='a05e7cc30210d53e2f3ad483ab74736ddc601ee8'
    snapshot_date=datetime.datetime.fromtimestamp((SOURCE/'go.mod').stat().st_mtime,datetime.timezone.utc)
    version=f'{snapshot_date.year%100:02}.{snapshot_date.month:02}.{snapshot_date.day}-dev.{commit[:7]}'
    ldflags=f'-X github.com/usememos/memos/internal/version.Version={version} -X github.com/usememos/memos/internal/version.Commit={commit}'
    isolated(['build','-mod=readonly','-buildvcs=false','-p=2','-trimpath','-ldflags',ldflags,'-o','/out/memos','./cmd/memos'])
    if any(hashlib.sha256((SOURCE/name).read_bytes()).hexdigest()!=value for name,value in hashes.items()):raise ValueError('Pinned Go metadata changed')
    binary=RUN/'output/memos'
    status('complete',source_hashes=hashes,binary=str(binary.relative_to(ROOT)),
           binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),native_backend=True,go_version=VERSION,
           injected_version=version,injected_commit=commit)
    print('Real pinned Memos backend compiled.',flush=True)

if __name__=='__main__':
    try:main()
    except Exception as error:
        status('failed',error=str(error));raise
