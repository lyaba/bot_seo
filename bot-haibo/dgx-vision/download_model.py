#!/usr/bin/env python3
"""Download public official Qwen vision weights with ranged, resumable parts."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import time
import urllib.request

REPO = 'Qwen/Qwen3-VL-8B-Instruct-GGUF'
NAMES = ['Qwen3VL-8B-Instruct-Q4_K_M.gguf', 'mmproj-Qwen3VL-8B-Instruct-Q8_0.gguf']
ROOT = Path(sys.argv[1] if len(sys.argv) > 1 else '/home/marat_admin/bot-seo-vision/models')
ROOT.mkdir(parents=True, exist_ok=True)
with urllib.request.urlopen('https://huggingface.co/api/models/' + REPO + '?blobs=true', timeout=30) as response:
    metadata = json.load(response)
entries = {item['rfilename']: item for item in metadata['siblings']}

for name in NAMES:
    entry = entries[name]
    expected = entry['lfs']['sha256']
    size = entry['lfs']['size']
    destination = ROOT / name
    if destination.exists() and destination.stat().st_size == size:
        with destination.open('rb') as stream:
            actual = hashlib.file_digest(stream, 'sha256').hexdigest()
        if actual == expected:
            print(name + ': checksum verified', flush=True)
            continue
    parts = ROOT / (name + '.parts')
    parts.mkdir(exist_ok=True)
    chunk = 32 * 1024 * 1024
    ranges = [(index, start, min(start + chunk, size) - 1) for index, start in enumerate(range(0, size, chunk))]

    def download(item):
        index, start, end = item
        target = parts / str(index)
        length = end - start + 1
        if target.exists() and target.stat().st_size == length:
            return length
        for attempt in range(4):
            try:
                request = urllib.request.Request('https://huggingface.co/' + REPO + '/resolve/main/' + name,
                    headers={'Range': 'bytes=%d-%d' % (start, end)})
                with urllib.request.urlopen(request, timeout=90) as response:
                    if response.status != 206 or not response.headers.get('Content-Range', '').startswith('bytes %d-%d/' % (start, end)):
                        raise RuntimeError('Server did not confirm requested byte range')
                    with target.open('wb') as output:
                        shutil.copyfileobj(response, output, 1024 * 1024)
                if target.stat().st_size != length:
                    raise RuntimeError('Incomplete model part')
                return length
            except Exception:
                if attempt == 3:
                    raise
                time.sleep(attempt + 1)
    completed = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        for length in pool.map(download, ranges):
            completed += length
            print('%s: %d/%d MiB' % (name, completed // 1048576, size // 1048576), flush=True)
    temporary = ROOT / (name + '.verified-download')
    digest = hashlib.sha256()
    with temporary.open('wb') as output:
        for index, _, _ in ranges:
            with (parts / str(index)).open('rb') as source:
                while True:
                    block = source.read(4 * 1024 * 1024)
                    if not block:
                        break
                    output.write(block)
                    digest.update(block)
    if digest.hexdigest() != expected:
        raise RuntimeError('Official model checksum mismatch: ' + name)
    os.replace(temporary, destination)
    shutil.rmtree(parts)
    print(name + ': official SHA256 verified', flush=True)
