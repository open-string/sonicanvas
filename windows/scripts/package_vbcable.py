"""Preserve and verify the pinned, unmodified basic VB-Audio distribution."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import urllib.request
import zipfile


def package_vbcable(root: Path, destination: Path):
    source = root / 'windows/vbcable'
    metadata = json.loads((source / 'package.json').read_text())
    cache = root / 'build' / metadata['archive']
    cache.parent.mkdir(parents=True, exist_ok=True)
    if not cache.is_file():
        temporary = cache.with_suffix('.download')
        with urllib.request.urlopen(metadata['url'], timeout=120) as response, temporary.open('wb') as output:
            shutil.copyfileobj(response, output)
        temporary.replace(cache)
    if cache.stat().st_size != metadata['bytes'] or hashlib.sha256(cache.read_bytes()).hexdigest() != metadata['sha256']:
        raise RuntimeError('VB-CABLE package differs from the pinned official distribution')
    with zipfile.ZipFile(cache) as archive:
        if archive.testzip() is not None or 'readme.txt' not in archive.namelist():
            raise RuntimeError('Invalid VB-CABLE archive')
    shutil.copytree(source, destination)
    shutil.copy2(cache, destination / metadata['archive'])
    subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                    '-File', str(destination / 'Install-VBCable.ps1'), '-Action', 'Verify'], check=True)
    return metadata
