#!/usr/bin/env python3
"""Acquire complete pinned source trees without running third-party build scripts."""
import hashlib
import json
from pathlib import Path
import shutil
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
SOURCES = [
    ('actualbudget/actual', '53b3b132b6f5de145c8496151ed2c5994d5b1808', 'MIT'),
    ('usememos/memos', 'a05e7cc30210d53e2f3ad483ab74736ddc601ee8', 'MIT'),
    ('jitsi/jitsi-meet', 'fa45d7fcc55456c1ddd0b8e33fa6d15fca542212', 'Apache-2.0'),
]


def sha(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        while chunk := stream.read(1024 * 1024): digest.update(chunk)
    return digest.hexdigest()


def main():
    split = json.loads((ROOT / 'benchmarks/family_split.json').read_text())
    assert all(repo.split('/')[0] in split['training_families'] for repo, _, _ in SOURCES)
    directory = ROOT / 'benchmarks/training-sources'
    directory.mkdir(exist_ok=True)
    manifest_path = directory / 'catalog.json'
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {'partition': 'train', 'sources': []}
    for repo, commit, license_name in SOURCES:
        if any(r['repo'] == repo and r['commit'] == commit for r in manifest['sources']): continue
        name = repo.replace('/', '_') + '_' + commit[:12]
        target = directory / name
        archive = directory / (name + '.tar.gz')
        url = f'https://codeload.github.com/{repo}/tar.gz/{commit}'
        print(json.dumps({'downloading': repo, 'commit': commit}), flush=True)
        request = urllib.request.Request(url, headers={'User-Agent': 'SourceMedic-SPA-research'})
        with urllib.request.urlopen(request, timeout=90) as response, archive.open('wb') as stream:
            size = 0
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                if size > 300 * 1024 * 1024: raise ValueError('Source archive exceeds acquisition budget')
                stream.write(chunk)
        digest = sha(archive)
        temporary = directory / (name + '.extracting')
        if temporary.exists(): shutil.rmtree(temporary)
        temporary.mkdir()
        with tarfile.open(archive, 'r:gz') as package:
            members = package.getmembers()
            if len(members) > 100000 or sum(m.size for m in members) > 2 * 1024**3:
                raise ValueError('Source tree exceeds extraction budget')
            package.extractall(temporary, filter='data')
        top = list(temporary.iterdir())
        if len(top) != 1 or not top[0].is_dir(): raise ValueError('Unexpected source archive layout')
        if target.exists(): raise ValueError('Unrecorded source directory already exists; inspect before replacing')
        top[0].rename(target); temporary.rmdir()
        code = []
        for path in target.rglob('*'):
            if path.is_symlink() or not path.is_file() or path.suffix not in ('.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'): continue
            if any(part in ('node_modules', '.git', '__tests__', 'test', 'tests', 'e2e') for part in path.relative_to(target).parts): continue
            if any(s in path.name for s in ('.test.', '.spec.')) or path.name.endswith('.d.ts'): continue
            code.append({'path': str(path.relative_to(target)), 'bytes': path.stat().st_size, 'sha256': sha(path)})
        licenses = {p.name: sha(p) for p in target.iterdir() if p.is_file() and p.name.lower().startswith(('license', 'copying'))}
        if not licenses: raise ValueError('Missing repository license: ' + repo)
        record = {'repo': repo, 'family': repo.split('/')[0], 'commit': commit, 'license': license_name,
            'license_files_sha256': licenses, 'archive_sha256': digest, 'archive_bytes': size,
            'tree': str(target.relative_to(ROOT)), 'code_files': len(code), 'code_bytes': sum(p['bytes'] for p in code),
            'inventory': code, 'source_sampling': False, 'third_party_scripts_executed': False,
            'stage': 'acquired_not_training_ready'}
        manifest['sources'].append(record)
        temporary_manifest = manifest_path.with_suffix('.tmp')
        temporary_manifest.write_text(json.dumps(manifest, indent=2)); temporary_manifest.replace(manifest_path)
        archive.unlink()  # The pinned extracted tree is active; a duplicate archive is unnecessary.
        print(json.dumps({k: v for k, v in record.items() if k != 'inventory'}), flush=True)


if __name__ == '__main__': main()
