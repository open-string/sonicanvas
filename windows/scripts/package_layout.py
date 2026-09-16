"""Lossless merge of self-contained publish outputs; never pick a DLL version silently."""
from pathlib import Path
import hashlib
import shutil


def merge_runtime(source: Path, destination: Path) -> dict:
    source, destination = source.resolve(), destination.resolve()
    if source == destination or source.is_relative_to(destination) or destination.is_relative_to(source):
        raise ValueError('Publish directories must be separate')
    if not source.is_dir() or not destination.is_dir():
        raise ValueError('Both publish directories must exist')
    pending, shared = [], []
    # Validate the entire merge before copying even one file. An SDK/runtime
    # mismatch must fail the build, preserving both original publish outputs.
    existing = {p.relative_to(destination).as_posix().casefold(): p
                for p in destination.rglob('*')}
    seen = set()
    for path in sorted(source.rglob('*')):
        if path.is_symlink():
            raise ValueError(f'Linked publish member: {path}')
        relative = path.relative_to(source)
        key = relative.as_posix().casefold()
        if key in seen:
            raise ValueError(f'Case-colliding publish member: {relative}')
        seen.add(key)
        target = existing.get(key, destination / relative)
        if target.relative_to(destination).as_posix() != relative.as_posix():
            raise ValueError(f'Case-colliding destination: {relative}')
        if target.is_symlink():
            raise ValueError(f'Linked destination: {target}')
        if path.is_dir():
            if target.exists() and not target.is_dir():
                raise ValueError(f'Publish file/directory collision: {relative}')
            continue
        if target.exists():
            if not target.is_file() or path.read_bytes() != target.read_bytes():
                raise ValueError(f'Conflicting publish member: {relative}')
            shared.append({'path': relative.as_posix(), 'bytes': path.stat().st_size,
                           'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
        else:
            pending.append((path, target))
    for path, target in pending:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)
    return {'layout': 'shared-self-contained-runtime', 'sharedFiles': shared,
            'sharedFileCount': len(shared), 'bytesSaved': sum(p['bytes'] for p in shared),
            'addedFileCount': len(pending)}


def remove_api_docs(folder: Path) -> list[dict]:
    """Only XML IntelliSense documentation, never runtime XML/config or licenses."""
    removed = []
    for name in ('Microsoft.Web.WebView2.Core.xml', 'Microsoft.Web.WebView2.WinForms.xml'):
        path = folder / name
        if path.is_file():
            removed.append({'path': name, 'bytes': path.stat().st_size,
                            'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
            path.unlink()
    return removed
