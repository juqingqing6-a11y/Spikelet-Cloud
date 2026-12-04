"""Private, content-versioned ZIP cache for already generated batch results."""
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import time
import weakref
import zipfile

DETAIL_NAME = 'Batch_TraitsOfCompleteSpikelets.csv'
_guard = threading.Lock()
_locks = weakref.WeakValueDictionary()


class ArchiveChanged(Exception):
    pass


def inventory(folder):
    entries = []
    for path in sorted(folder.rglob('*')):
        if path.is_symlink():
            raise ValueError('Symlinks are not valid batch export inputs.')
        if not path.is_file() or path.name.endswith('_TraitsOfCompleteSpikelets.csv'):
            continue
        stat = path.stat()
        entries.append((path.relative_to(folder).as_posix(), stat.st_size, stat.st_mtime_ns))
    return entries


def prune(cache, keep, max_bytes=2 * 1024**3, ttl=86400):
    now = time.time()
    entries = []
    for path in cache.iterdir():
        if re.fullmatch(r'[0-9a-f]{64}\.zip', path.name) and not path.is_symlink():
            try:
                stat = path.stat()
                entries.append((stat.st_mtime, stat.st_size, path))
            except FileNotFoundError:
                pass
    total = sum(size for _, size, _ in entries)
    for modified, size, path in sorted(entries):
        if path != keep and (now - modified > ttl or total > max_bytes):
            try:
                path.unlink()
                total -= size
            except OSError:
                pass  # An open Windows download can hold the file until later.


def archive_for(folder, detail_csv, cache, scope, expected_token=None):
    folder = Path(folder).resolve()
    if not folder.is_dir():
        raise FileNotFoundError('Batch results no longer exist.')
    entries = inventory(folder)
    identity = [str(folder), scope, entries, hashlib.sha256(detail_csv).hexdigest()]
    token = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    if expected_token is not None and expected_token != token:
        raise ArchiveChanged('Batch results changed; start the download again.')
    cache = Path(cache)
    cache.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = cache / (token + '.zip')
    with _guard:
        lock = _locks.get(token)
        if lock is None:
            lock = threading.Lock()
            _locks[token] = lock
    with lock:
        if target.is_file() and not target.is_symlink():
            try:
                os.utime(target, None)
                return target, token, True
            except FileNotFoundError:
                pass  # Concurrent cache eviction; rebuild below.
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=cache, prefix='.building-', suffix='.tmp', delete=False) as stream:
                temporary = Path(stream.name)
                with zipfile.ZipFile(stream, 'w', zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
                    for name, _, _ in entries:
                        compression = zipfile.ZIP_STORED if Path(name).suffix.lower() in {'.jpg', '.jpeg', '.png', '.webp'} else zipfile.ZIP_DEFLATED
                        archive.write(folder / name, name, compress_type=compression)
                    archive.writestr(DETAIL_NAME, detail_csv)
            if inventory(folder) != entries:
                raise ArchiveChanged('Batch results are still changing; retry when analysis finishes.')
            os.replace(temporary, target)
            temporary = None
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        prune(cache, target)
        return target, token, False
