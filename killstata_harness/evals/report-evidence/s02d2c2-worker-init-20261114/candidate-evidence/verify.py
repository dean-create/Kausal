import json,subprocess
from pathlib import Path
b=Path(__file__).resolve().parent;h=b.parents[1];source=b/'source';prefix=['/usr/bin/env','-i','HOME='+str(b/'home'),'TMPDIR='+str(source/'.cache/tmp'),'PATH=/Users/cw/.bun/bin:/opt/homebrew/bin:/Users/cw/.killstata-harness/runtime/venv/bin:/usr/bin:/bin','KILLSTATA_PYTHON=/Users/cw/.killstata-harness/runtime/venv/bin/python']
related=[str(source/'packages/codex-client/test'/f'{name}.test.ts')for name in ['identity','identity-init','process-env','catalog-metadata']]+[str(source/'apps/gateway/test'/f'{name}.test.ts')for name in ['worker-initialization','usage-worker-order','codex-home-declarations']]
commands=[('related-final',prefix+['/Users/cw/.bun/bin/bun','--no-env-file','test',*related]),('gateway-settings-final',prefix+['/Users/cw/.bun/bin/bun','--no-env-file','test',str(source/'apps/gateway/test/settings.test.ts')]),('types-final',prefix+['/opt/homebrew/bin/node',str(h/'node_modules/typescript/bin/tsc'),'-p',str(b/'tsconfig.json')])]
results=[]
for name,cmd in commands:
 with(b/(name+'.log')).open('w')as log:r=subprocess.run(cmd,cwd=h,stdout=log,stderr=subprocess.STDOUT)
 results.append({'name':name,'exitCode':r.returncode,'command':cmd});print(json.dumps({'name':name,'exitCode':r.returncode}),flush=True)
(b/'verification-result.json').write_text(json.dumps(results,indent=2)+'\n')
if any(r['exitCode'] for r in results):raise SystemExit('verification failed')
