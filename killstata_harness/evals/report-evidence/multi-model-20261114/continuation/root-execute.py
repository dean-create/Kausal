from pathlib import Path
import hashlib
import json
import re
import signal
import subprocess
import time

H=Path(__file__).resolve().parents[2]
OWN=Path(__file__).parent
F=H/'.cache/http402-continuation-prepare-20261114/Snapshot-multi-03'
E=H/'evals/report-evidence/multi-model-20261114/continuation'
E.mkdir(mode=0o700)
TARGETS={
 'scnet-qwen':'b2216f8761c1c98f9e9b559bd317e55a0bed740c9138039eea79098114a8d939',
 'scnet-kimi':'c98e893e7456a3f1af932ecbabec91e58d632130d8bd04acbfaee020a2001af0',
 'scnet-minimax':'dd2d030b68b131d2baa26efb5fe9b40e4723af6ad9a7806960aeec00dcbe5851',
}
ENV={'HOME':'/Users/cw','PATH':'/Users/cw/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin',
     'KILLSTATA_PYTHON':'/Users/cw/.killstata-harness/runtime/venv/bin/python',
     'KILLSTATA_RUNTIME_DIR':'/Users/cw/.killstata-harness/runtime','PYTHONDONTWRITEBYTECODE':'1'}
sha=lambda b:hashlib.sha256(b).hexdigest()
def save(name,value):
    with (E/name).open('x') as f:json.dump(value,f,ensure_ascii=False,indent=2);f.write('\n')
def verify():
    inv=json.loads((F/'batch/inventory.json').read_text())
    drift=[p for p,v in inv['files'].items() if sha((F/p).read_bytes())!=v['sha256']]
    assert not drift
    assert inv['fullSourceMapSha256']=='a3370ceadae7395c3e5b122469dc085a2cfd6501529acbe7e0996abba7a0fd24'
    assert sha((F/'batch/http402-authorization.json').read_bytes())=='5846294ea7834d605b127ec68ff6033580b03681458cdef51abfd7cde1dd797c'
    for target,digest in TARGETS.items():
        p=F/'batch'/(target+'.json');assert sha(p.read_bytes())==digest
        m=json.loads(p.read_text());assert m['baseURL']=='https://api.scnet.cn/api/llm/v1'
        assert (m['maxRequests'],m['maxOutputTokens'],m['reservationTokens'])==(6,4096,1004096)
        assert m['expiresAt']>int(time.time()*1000)
        assert all(sha((F/p).read_bytes())==v for p,v in m['sourcePins'].items())
        for case in m['cases']:assert all(sha((F/case['directory']/p).read_bytes())==v for p,v in case['files'].items())
    return {'sourceFiles':len(inv['files']),'sourceDrift':drift,'fullSourceMapSha256':inv['fullSourceMapSha256'],'manifests':TARGETS}
def invoke(name,argv,secret=None):
    env=dict(ENV)
    if secret:env['SCNET_API_KEY']=secret
    started=time.time();proc=subprocess.Popen(argv,cwd=F,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    save(name+'.started.json',{'pid':proc.pid,'argv':argv,'cwd':str(F),'environmentWithoutSecret':ENV,'temporarySecretEnvironment':bool(secret)})
    try:stdout,stderr=proc.communicate()
    except KeyboardInterrupt:
        proc.send_signal(signal.SIGINT);proc.communicate();raise
    output=stdout+stderr;exposed=bool(secret and secret.encode() in output)
    if secret:output=output.replace(secret.encode(),b'[REDACTED]')
    with (E/(name+'.log')).open('xb') as f:f.write(output)
    result={'exitCode':proc.returncode,'seconds':round(time.time()-started,3),'secretFoundAndRedacted':exposed}
    save(name+'.json',result);print(json.dumps({'step':name,**result}),flush=True)
    return proc.returncode

if __name__=='__main__':
    save('root-before-real.json',verify())
    assert invoke('authorize',['/Users/cw/.bun/bin/bun','--no-env-file',str(OWN/'authorize.ts')])==0
    document=(H.parent/'token.md').read_text()
    blocks=re.split(r'\r?\n\s*\r?\n',document)
    matches=[b for b in blocks if 'api.scnet.cn/api/llm/v1' in b and re.search(r'^\s*modelname\s*[:：]\s*GLM',b,re.M|re.I)]
    if len(matches)!=1:raise SystemExit('Explicit SCNet credential required')
    match=re.search(r'^\s*apikey\s*[:：]\s*(\S+)\s*$',matches[0],re.M|re.I)
    key=match[1] if match else ''
    if key.endswith('\\'):key=key[:-1]
    if not key:raise SystemExit('Explicit SCNet key required')
    results=[];stop=None
    for target,digest in TARGETS.items():
        verify()
        base=['/Users/cw/.bun/bin/bun','--no-env-file',str(F/'evals/runner/multi-model-driver.ts')]
        flags=['--target',target,'--reviewed-sha256',digest]
        if invoke('prepare-'+target,base+['--prepare-approved']+flags):stop='PREPARE_FAILED';break
        code=invoke('run-'+target,base+['--run-approved']+flags+['--out',str(OWN/target)],key)
        p=OWN/target/'batch-result.json'
        if not p.exists():stop='MISSING_BATCH_RESULT';break
        result=json.loads(p.read_text());results.append(result)
        if result.get('globalOwnerBlocked') is not False:stop='SHARED_OWNER_BLOCKED';break
        if code not in (0,1):stop='DRIVER_FAILED';break
    save('root-after-real.json',verify())
    comparison={'schema':'http402-finite-model-comparison','version':1,'authorizationRef':'user-http402-exception-20261114',
       'models':results,'stopReason':stop,'sameOwner':True,'noRetries':True,
       'actualUpstreamRequests':sum(x['actualUpstreamRequests'] for x in results),
       'knownTokens':sum(x['knownTokensThisBatch'] for x in results)}
    save('comparison.json',comparison);print(json.dumps({'modelsCompleted':len(results),'stopReason':stop,'summary':str(E/'comparison.json')}),flush=True)
