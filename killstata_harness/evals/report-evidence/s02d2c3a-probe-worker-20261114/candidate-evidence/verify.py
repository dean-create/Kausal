import json,subprocess
from pathlib import Path
b=Path(__file__).resolve().parent;h=b.parents[1];s=b/'source';prefix=['/usr/bin/env','-i','HOME='+str(b/'home'),'TMPDIR='+str(s/'.cache/tmp'),'PATH=/Users/cw/.bun/bin:/opt/homebrew/bin:/Users/cw/.killstata-harness/runtime/venv/bin:/usr/bin:/bin','KILLSTATA_PYTHON=/Users/cw/.killstata-harness/runtime/venv/bin/python','KILLSTATA_RUNTIME_DIR=/Users/cw/.killstata-harness/runtime']
related=[str(s/'apps/gateway/test'/f'{name}.test.ts')for name in ['probe-paths','probe-home','probe-worker','runtime-identity','worker-initialization','usage-worker-order','codex-home-declarations']]+[str(s/'packages/codex-client/test'/f'{name}.test.ts')for name in ['identity','identity-init','process-env','catalog-metadata']]
commands=[('related-final',prefix+['/Users/cw/.bun/bin/bun','--no-env-file','test',*related]),('gateway-settings-h4-final',prefix+['/Users/cw/.bun/bin/bun','--no-env-file','test',str(s/'apps/gateway/test/settings.test.ts'),str(s/'apps/gateway/test/h4.test.ts')]),('types-final',prefix+['/opt/homebrew/bin/node',str(h/'node_modules/typescript/bin/tsc'),'-p',str(b/'tsconfig.json')])]
results=[]
for name,cmd in commands:
 with(b/(name+'.log')).open('w')as log:r=subprocess.run(cmd,stdout=log,stderr=subprocess.STDOUT,cwd=h)
 results.append({'name':name,'exitCode':r.returncode,'command':cmd});print(json.dumps({'name':name,'exitCode':r.returncode}),flush=True)
(b/'verification-result.json').write_text(json.dumps(results,indent=2)+'\n')
if any(r['exitCode']for r in results):raise SystemExit('verification failed')
