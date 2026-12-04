"""Pinned current Chrome for Testing binary for the isolated SPA harness."""
import hashlib,json,os,urllib.request,zipfile
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
VERSION='158.0.8127.107'
DEST=ROOT/'benchmarks/build-toolchain'/('chrome-'+VERSION)
DEST.mkdir(parents=True,exist_ok=True)
url=f'https://storage.googleapis.com/chrome-for-testing-public/{VERSION}/linux64/chrome-linux64.zip'
if not (DEST/'receipt.json').exists():
    archive=DEST/'download.zip'
    with urllib.request.urlopen(url,timeout=180) as source,archive.open('wb') as target:
        while chunk:=source.read(1024*1024):target.write(chunk)
    digest=hashlib.sha256(archive.read_bytes()).hexdigest()
    with zipfile.ZipFile(archive) as source:
        for item in source.infolist():
            target=DEST/item.filename
            if not target.resolve().is_relative_to(DEST.resolve()):raise ValueError('Browser archive path escape')
            source.extract(item,DEST)
            mode=item.external_attr>>16
            if mode and target.is_file():target.chmod(mode&0o777)
    archive.unlink()
    (DEST/'receipt.json').write_text(json.dumps({'version':VERSION,'url':url,'download_sha256':digest,
        'browser_sha256':hashlib.sha256((DEST/'chrome-linux64/chrome').read_bytes()).hexdigest()},indent=2))
print('Pinned isolated browser ready: '+VERSION,flush=True)
