"""Root-only finite operator; secrets stay in memory and the child environment."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

H = Path(__file__).resolve().parents[2]
REPOSITORY = H.parent
FROZEN = H / '.cache/real-glm-smoke-prepare-20261114/Snapshot-20261114-02'
EVIDENCE = H / 'evals/report-evidence/scnet-glm-text-real-20261114'
EXPECTED = '54f1c8e68fafea43ba3e97877aa1efeb76b504285accee58462134a214587f16'
DRIVER = FROZEN / 'evals/runner/text-transport-once.ts'
MANIFEST = FROZEN / 'batch/manifest.json'
ENV = {
    'HOME': '/Users/cw',
    'PATH': '/Users/cw/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin',
    'KILLSTATA_PYTHON': '/Users/cw/.killstata-harness/runtime/venv/bin/python',
    'KILLSTATA_RUNTIME_DIR': '/Users/cw/.killstata-harness/runtime',
    'PYTHONDONTWRITEBYTECODE': '1',
}

def sha(data):
    return hashlib.sha256(data).hexdigest()

def record(name, value):
    with (EVIDENCE / name).open('x') as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.write('\n')

def verify():
    inventory = json.loads((FROZEN / 'batch/inventory.json').read_text())
    manifest = json.loads(MANIFEST.read_text())
    assert sha(MANIFEST.read_bytes()) == EXPECTED == inventory['manifestSha256']
    drift = [p for p, v in inventory['files'].items()
             if sha((FROZEN / p).read_bytes()) != v['sha256']]
    assert not drift
    for p, digest in manifest['sourcePins'].items():
        assert sha((FROZEN / p).read_bytes()) == digest
    for case in manifest['cases']:
        for p, digest in case['files'].items():
            assert sha((FROZEN / case['directory'] / p).read_bytes()) == digest
    assert (manifest['provider'], manifest['model'], manifest['baseURL'], manifest['maxRequests']) == (
        'zhipu', 'GLM-5.3-Flash', 'https://api.scnet.cn/api/llm/v1', 1)
    assert manifest['expiresAt'] > int(time.time() * 1000)
    return {'manifestSha256': EXPECTED, 'fullSourceMapSha256': inventory['fullSourceMapSha256'],
            'inventoryFiles': len(inventory['files']), 'drift': drift,
            'gitHeadAtFreeze': inventory['gitHead'], 'cleanHeadClaim': False}

def invoke(mode, name, secret=None):
    argv = ['/Users/cw/.bun/bin/bun', '--no-env-file', str(DRIVER), mode,
            '--reviewed-sha256', EXPECTED]
    if mode == '--run-real':
        argv.extend(['--out', str(Path(__file__).parent / 'real-result')])
    env = dict(ENV)
    if secret:
        env['SCNET_API_KEY'] = secret
    started = time.time()
    proc = subprocess.run(argv, cwd=FROZEN, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    output = proc.stdout + proc.stderr
    secret_in_output = bool(secret and secret.encode() in output)
    if secret:
        output = output.replace(secret.encode(), b'[REDACTED]')
    with (EVIDENCE / (name + '.log')).open('xb') as f:
        f.write(output)
    record(name + '.json', {'argv': argv, 'cwd': str(FROZEN), 'environmentWithoutSecret': ENV,
                            'temporarySecretEnvironment': bool(secret), 'exitCode': proc.returncode,
                            'seconds': round(time.time() - started, 3),
                            'secretFoundAndRedactedFromOutput': secret_in_output})
    print(json.dumps({'step': name, 'exitCode': proc.returncode,
                      'seconds': round(time.time() - started, 3)}), flush=True)
    if proc.returncode != 0:
        raise SystemExit(proc.returncode)

if __name__ == '__main__':
    mode = sys.argv[1] if len(sys.argv) == 2 else ''
    if mode == 'prepare':
        EVIDENCE.mkdir(mode=0o700)
        record('root-preflight.json', verify())
        invoke('--initialize-trusted-owner', 'initialize')
        invoke('--prepare-approved', 'approve')
    elif mode == 'run':
        record('root-before-real.json', verify())
        document = (REPOSITORY / 'token.md').read_text()
        blocks = [b for b in re.split(r'\r?\n\s*\r?\n', document)
                  if re.search(r'^\s*modelname\s*[:：]\s*GLM[^\r\n]*$', b, re.M | re.I)
                  and 'api.scnet.cn/api/llm/v1' in b]
        if len(blocks) != 1:
            raise SystemExit('Explicit SCNet GLM credential entry required')
        match = re.search(r'^\s*apikey\s*[:：]\s*(\S+)\s*$', blocks[0], re.M | re.I)
        key = match[1] if match else ''
        if key.endswith('\\'):
            key = key[:-1]
        if not key:
            raise SystemExit('Explicit SCNet GLM key required')
        invoke('--run-real', 'run', secret=key)
    else:
        raise SystemExit('Explicit prepare or run mode required')
