"""Root-only fixed comparison; one finite batch per model, no retries or owner reset."""
from pathlib import Path
import hashlib
import json
import re
import signal
import subprocess
import time

H = Path(__file__).resolve().parents[2]
OWN = Path(__file__).parent
F = H / '.cache/multi-model-prepare-20261114/Snapshot-multi-01'
E = H / 'evals/report-evidence/multi-model-20261114'
E.mkdir(mode=0o700, exist_ok=True)
TARGETS = {
 'scnet-glm': '54b868ed4fc55bb78ba6409b8b023b09cc13c07576d7b35cf0a287e0b6670aa3',
 'scnet-deepseek': 'c3d567b93df6f6a27d8b35f7a9fa23c96c90e892e264d4391b0d6ce58c8ae86a',
 'scnet-qwen': 'ad90dc36ab49f643eba57bbea24a8408b78c018c53b41bc749e0b20a341ae498',
 'scnet-kimi': '5f850e1352b06d1a2a230fa0415b04327f1d61d53500b7c702776bbbfabb11d3',
 'scnet-minimax': 'be375582884f75f850749c739bf829ed8b679a0753e6792cc8e8df675a62fc7f',
}
ENV = {'HOME': '/Users/cw', 'PATH': '/Users/cw/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin',
       'KILLSTATA_PYTHON': '/Users/cw/.killstata-harness/runtime/venv/bin/python',
       'KILLSTATA_RUNTIME_DIR': '/Users/cw/.killstata-harness/runtime', 'PYTHONDONTWRITEBYTECODE': '1'}
sha = lambda b: hashlib.sha256(b).hexdigest()
def save(name, value):
    with (E / name).open('x') as f:
        json.dump(value, f, ensure_ascii=False, indent=2); f.write('\n')
def verify():
    inv = json.loads((F / 'batch/inventory.json').read_text())
    drift = [p for p,v in inv['files'].items() if sha((F/p).read_bytes()) != v['sha256']]
    assert not drift
    assert inv['fullSourceMapSha256'] == '8cba8236468af957ba3877873f56668ec79309aee36eabee1e13312d5f4af806'
    for target, digest in TARGETS.items():
        p = F / 'batch' / (target + '.json')
        assert sha(p.read_bytes()) == digest
        m = json.loads(p.read_text())
        assert m['baseURL'] == 'https://api.scnet.cn/api/llm/v1'
        assert (m['maxRequests'],m['maxOutputTokens'],m['reservationTokens']) == (6,4096,1004096)
        assert m['expiresAt'] > int(time.time()*1000)
        assert all(sha((F/p).read_bytes()) == v for p,v in m['sourcePins'].items())
        for case in m['cases']:
            assert all(sha((F/case['directory']/p).read_bytes()) == v for p,v in case['files'].items())
    return {'inventoryFiles': len(inv['files']), 'sourceDrift': drift,
            'fullSourceMapSha256': inv['fullSourceMapSha256'], 'manifestSha256': TARGETS,
            'gitHeadAtFreeze': inv['gitHead'], 'cleanHeadClaim': False}

def invoke(target, mode, secret=None):
    name = ('prepare-' if mode == '--prepare-approved' else 'run-') + target
    argv = ['/Users/cw/.bun/bin/bun', '--no-env-file', str(F/'evals/runner/multi-model-driver.ts'),
            mode, '--target', target, '--reviewed-sha256', TARGETS[target]]
    if mode == '--run-approved':
        argv.extend(['--out',str(OWN/target)])
    env = dict(ENV)
    if secret:
        env['SCNET_API_KEY'] = secret
    started = time.time()
    proc = subprocess.Popen(argv,cwd=F,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    save(name+'.started.json',{'pid':proc.pid,'argv':argv,'cwd':str(F),'environmentWithoutSecret':ENV,
          'temporarySecretEnvironment':bool(secret),'startedAt':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())})
    try:
        stdout,stderr = proc.communicate()
    except KeyboardInterrupt:
        proc.send_signal(signal.SIGINT); stdout,stderr = proc.communicate()
        raise
    output = stdout+stderr
    exposed = bool(secret and secret.encode() in output)
    if secret:
        output = output.replace(secret.encode(),b'[REDACTED]')
    with (E/(name+'.log')).open('xb') as f:f.write(output)
    record={'exitCode':proc.returncode,'seconds':round(time.time()-started,3),'secretFoundAndRedacted':exposed}
    save(name+'.json',record)
    print(json.dumps({'step':name,**record}),flush=True)
    return proc.returncode

if __name__ == '__main__':
    save('root-before-real.json',verify())
    blocks=(H.parent/'token.md').read_text().split('\n\n')
    matches=[b for b in blocks if 'api.scnet.cn/api/llm/v1' in b and re.search(r'^\s*modelname\s*[:：]\s*GLM',b,re.M|re.I)]
    if len(matches)!=1:raise SystemExit('Explicit SCNet GLM credential entry required')
    match=re.search(r'^\s*apikey\s*[:：]\s*(\S+)\s*$',matches[0],re.M|re.I)
    key=match[1] if match else ''
    if key.endswith('\\'):key=key[:-1]
    if not key:raise SystemExit('Explicit SCNet key required')
    results=[]; stop=None
    for target in TARGETS:
        verify()
        if invoke(target,'--prepare-approved'):
            stop='PREPARE_FAILED';break
        code=invoke(target,'--run-approved',key)
        file=OWN/target/'batch-result.json'
        if not file.exists():stop='MISSING_BATCH_RESULT';break
        result=json.loads(file.read_text());results.append(result)
        if result.get('globalOwnerBlocked') is not False:
            stop='SHARED_OWNER_BLOCKED';break
        if code not in (0,1):stop='DRIVER_FAILED';break
    save('root-after-real.json',verify())
    save('comparison.json',{'schema':'three-synthetic-model-comparison','version':1,'models':results,
        'stopReason':stop,'noRetries':True,'sameOwner':True,'scope':'three_synthetic_tasks_only',
        'actualUpstreamRequests':sum(x['actualUpstreamRequests'] for x in results),
        'knownTokens':sum(x['knownTokensThisBatch'] for x in results)})
    print(json.dumps({'modelsCompleted':len(results),'stopReason':stop,
         'summary':str(E/'comparison.json')}),flush=True)
