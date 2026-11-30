import json, shutil, subprocess
from pathlib import Path
base=Path(__file__).resolve().parent;source=base/'source'
mutations=[
 ('remove-version-check','if (rpc.serverVersion !== expected) throw new WorkerInitializationError("version_mismatch")','if (false) throw new WorkerInitializationError("version_mismatch")'),
 ('remove-local-close','try { await rpc.closeAndWait() } catch { throw new WorkerInitializationError("initialization_failed") }','try {} catch { throw new WorkerInitializationError("initialization_failed") }'),
]
results=[]
for name,old,new in mutations:
 root=base/('mutant-'+name)/'source'
 if root.exists():raise SystemExit('preserve existing mutation '+name)
 shutil.copytree(source,root,ignore=shutil.ignore_patterns('.cache','node_modules'))
 (root/'.cache').mkdir();(root/'.cache/tmp').mkdir();(root/'.cache/npm-codex').symlink_to((source/'.cache/npm-codex').resolve(),target_is_directory=True)
 (root/'apps/gateway/node_modules').symlink_to((source/'apps/gateway/node_modules').resolve(),target_is_directory=True)
 p=root/'apps/gateway/src/worker.ts';text=p.read_text()
 if text.count(old)!=1:raise SystemExit('unexpected mutation '+name)
 p.write_text(text.replace(old,new))
 cmd=['/usr/bin/env','-i','HOME='+str(base/'home'),'TMPDIR='+str(root/'.cache/tmp'),'PATH=/Users/cw/.bun/bin:/opt/homebrew/bin:/Users/cw/.killstata-harness/runtime/venv/bin:/usr/bin:/bin','KILLSTATA_PYTHON=/Users/cw/.killstata-harness/runtime/venv/bin/python','/Users/cw/.bun/bin/bun','--no-env-file','test',str(root/'apps/gateway/test/worker-initialization.test.ts'),'-t','真实init错版本']
 with(base/('mutant-'+name+'.log')).open('w')as log:r=subprocess.run(cmd,stdout=log,stderr=subprocess.STDOUT,cwd=root)
 results.append({'mutation':name,'exitCode':r.returncode,'command':cmd})
(base/'mutations-result.json').write_text(json.dumps(results,indent=2,ensure_ascii=False)+'\n');print(json.dumps([{'mutation':r['mutation'],'exitCode':r['exitCode']}for r in results]))
if any(r['exitCode']==0 for r in results):raise SystemExit('surviving mutation')
