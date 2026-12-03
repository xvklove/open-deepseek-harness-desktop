"""Create and replay-verify nine exact binary deltas; preserve original preset versions."""
from pathlib import Path
import gzip
import hashlib
import json
import struct
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[2]
DEFAULT = ROOT / '.artifacts/windows-minis-patch'
BASE_SHA = '4f6c2d0253c8f6a79eb5ec100ffb05c47604f17c43a1438ced1fb54322c03dcc'
TARGET_SHA = 'bea10822b626e655d419dd24841aa6f94a2a228f5d6276fb65bf46af5374465c'
SOURCE_REF = 'v0.2.2-rc.5-minis'
FILES = [
    'Open DeepSeek Harness Desktop.exe',
    'resources/app.asar',
    'resources/harness/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js',
    'resources/harness/node_modules/@deepseek-ai/dsh-agent-loop/lib/types/index.js',
    'resources/harness/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js',
    'resources/harness/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/types/adapter.js',
    'resources/harness/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/types/discovery.js',
    'resources/bundled-plugins/manifest.json',
    'resources/bundled-plugins/local-minis-turn-recovery-1.0.2.tgz',
]
ANCHORS = [
    'resources/harness/package.json',
    'resources/harness/node_modules/@deepseek-ai/dsh-agent-loop/package.json',
    'resources/harness/node_modules/@deepseek-ai/dsh-llm-pi-ai/package.json',
    'resources/runtime/win32-x64/node.exe',
]
def digest(data):
    return hashlib.sha256(data).hexdigest()
def file_hash(p):
    with p.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()
def emit_delta(before, after, dest):
    with dest.open('wb') as output:
        with gzip.GzipFile(filename='', fileobj=output, mode='wb', compresslevel=9, mtime=0) as gz:
            gz.write(b'DSHDP001')
            kind, start, length = None, 0, 0
            def flush():
                if kind == 'copy':
                    gz.write(b'\x00' + struct.pack('<QQ', start, length))
                elif kind == 'literal':
                    gz.write(b'\x01' + struct.pack('<I', length))
                    gz.write(memoryview(after)[start:start + length])
            for offset in range(0, len(after), 4096):
                block = after[offset:offset + 4096]
                next_kind = 'copy' if before[offset:offset + len(block)] == block else 'literal'
                if kind != next_kind or (next_kind == 'literal' and length + len(block) > 16 * 1024 * 1024):
                    flush()
                    kind, start, length = next_kind, offset, 0
                length += len(block)
            flush()
            gz.write(b'\xff')
def replay_verify(before, expected, delta):
    data = gzip.decompress(delta.read_bytes())
    if data[:8] != b'DSHDP001':
        raise ValueError('bad delta magic')
    cursor, written, ended = 8, 0, False
    replay_hash = hashlib.sha256()
    def check(chunk):
        nonlocal written
        if chunk != expected[written:written + len(chunk)]:
            raise ValueError(f'delta reconstruction differs at {written}')
        replay_hash.update(chunk)
        written += len(chunk)
    while cursor < len(data):
        op = data[cursor]
        cursor += 1
        if op == 255:
            ended = True
            break
        if op == 0:
            start, count = struct.unpack_from('<QQ', data, cursor)
            cursor += 16
            if count <= 0 or start + count > len(before):
                raise ValueError('copy outside original')
            for at in range(start, start + count, 1024 * 1024):
                check(before[at:min(at + 1024 * 1024, start + count)])
        elif op == 1:
            count, = struct.unpack_from('<I', data, cursor)
            cursor += 4
            if cursor + count > len(data):
                raise ValueError('truncated literal')
            check(data[cursor:cursor + count])
            cursor += count
        else:
            raise ValueError('unknown delta opcode')
    if not ended or cursor != len(data) or written != len(expected) or replay_hash.hexdigest() != digest(expected):
        raise ValueError('incomplete reconstruction')

def main():
    if len(sys.argv) not in (1, 4):
        raise SystemExit('usage: build-payload.py [original.zip minis.zip output-directory]')
    base, target, output = map(Path, sys.argv[1:]) if len(sys.argv) == 4 else (DEFAULT / 'baseline/DeepSeek-Harness-windows-x64.zip', ROOT / '.artifacts/desktop-windows-ci/DeepSeek-Harness-windows-x64.zip', DEFAULT / 'package')
    if file_hash(base) != BASE_SHA or file_hash(target) != TARGET_SHA:
        raise SystemExit('Input archive SHA-256 differs from the supported releases.')
    (output / 'payload').mkdir(parents=True, exist_ok=True)
    records, anchors = [], []
    with zipfile.ZipFile(base) as a, zipfile.ZipFile(target) as b:
        original_manifest = json.loads(a.read('resources/bundled-plugins/manifest.json'))
        target_manifest = json.loads(b.read('resources/bundled-plugins/manifest.json'))
        recovery = [p for p in target_manifest['plugins'] if p['packageName'] == '@local/minis-turn-recovery']
        if len(recovery) != 1 or any(p['packageName'] == '@local/minis-turn-recovery' for p in original_manifest['plugins']):
            raise ValueError('unexpected recovery manifest identity')
        merged = {**original_manifest, 'plugins': original_manifest['plugins'] + recovery}
        merged_bytes = (json.dumps(merged, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
        for name in ANCHORS:
            before, after = a.read(name), b.read(name)
            if before != after:
                raise ValueError('unchanged anchor differs: ' + name)
            anchors.append({'path': name, 'sha256': digest(before), 'size': len(before)})
        base_names = set(a.namelist())
        for index, name in enumerate(FILES):
            before = a.read(name) if name in base_names else None
            after = merged_bytes if name == 'resources/bundled-plugins/manifest.json' else b.read(name)
            payload = f'payload/{index:03d}.gz'
            destination = output / payload
            emit_delta(before or b'', after, destination)
            replay_verify(before or b'', after, destination)
            records.append({'path': name, 'baseSha256': None if before is None else digest(before), 'baseSize': 0 if before is None else len(before), 'targetSha256': digest(after), 'targetSize': len(after), 'payload': payload, 'payloadSha256': file_hash(destination)})
            print(json.dumps({'file': name, 'targetBytes': len(after), 'payloadBytes': destination.stat().st_size, 'replayed': True}), flush=True)
    m = {'schema': 'open-dsh/windows-minis-rc5-patch/v1', 'patchId': 'minis-rc5-windows-x64-1', 'version': '0.2.2-rc.5', 'platform': 'win32', 'arch': 'x64', 'sourceRef': SOURCE_REF, 'baseArchiveSha256': BASE_SHA, 'targetArchiveSha256': TARGET_SHA, 'files': records, 'anchors': anchors}
    (output / 'manifest.json').write_text(json.dumps(m, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='\n')
    print(json.dumps({'manifest': str(output / 'manifest.json'), 'files': len(records), 'payloadBytes': sum((output / r['payload']).stat().st_size for r in records), 'replayVerified': True}), flush=True)
if __name__ == '__main__':
    main()
