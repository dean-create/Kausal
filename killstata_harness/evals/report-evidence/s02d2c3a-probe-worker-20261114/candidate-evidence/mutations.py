import json,shutil,subprocess
from pathlib import Path
b=Path(__file__).resolve().parent;s=b/'source'
mutations=[
 ('ordinary-paths','this.paths = this.probe ? createProbePaths(id) : workspacePaths(id)','this.paths = workspacePaths(id)','probe purpose用私有路径'),
 ('restore-domain-tools','dynamicTools: this.probe ? [] : [deliverToolSpec, specToolSpec]','dynamicTools: [deliverToolSpec, specToolSpec]','probe线程空Domain tools'),
 ('accept-command-approval','case "item/commandExecution/requestApproval": this.probeRefusal ??= "command_approval"; result = { decision: "decline" }','case "item/commandExecution/requestApproval": this.probeRefusal ??= "command_approval"; result = { decision: "accept" }','有限注入command_approval'),
]
results=[]
for name,old,new,pattern in mutations:
 root=b/('mutant-'+name)/'source'
 if root.exists():raise SystemExit('preserve existing mutation '+name)
 shutil.copytree(s,root,ignore=shutil.ignore_patterns('.cache','node_modules'));(root/'.cache').mkdir();(root/'.cache/tmp').mkdir();(root/'.cache/npm-codex').symlink_to((s/'.cache/npm-codex').resolve(),target_is_directory=True);(root/'apps/gateway/node_modules').symlink_to((s/'apps/gateway/node_modules').resolve(),target_is_directory=True)
 p=root/'apps/gateway/src/worker.ts';text=p.read_text()
 if text.count(old)!=1:raise SystemExit('bad mutation anchor '+name)
 p.write_text(text.replace(old,new))
 cmd=['/usr/bin/env','-i','HOME='+str(b/'home'),'TMPDIR='+str(root/'.cache/tmp'),'PATH=/Users/cw/.bun/bin:/opt/homebrew/bin:/Users/cw/.killstata-harness/runtime/venv/bin:/usr/bin:/bin','KILLSTATA_PYTHON=/Users/cw/.killstata-harness/runtime/venv/bin/python','KILLSTATA_RUNTIME_DIR=/Users/cw/.killstata-harness/runtime','/Users/cw/.bun/bin/bun','--no-env-file','test',str(root/'apps/gateway/test/probe-worker.test.ts'),'-t',pattern]
 with(b/('mutant-'+name+'.log')).open('w')as log:r=subprocess.run(cmd,stdout=log,stderr=subprocess.STDOUT,cwd=root)
 results.append({'mutation':name,'exitCode':r.returncode,'command':cmd})
(b/'mutations-result.json').write_text(json.dumps(results,indent=2,ensure_ascii=False)+'\n');print(json.dumps([{'mutation':r['mutation'],'exitCode':r['exitCode']}for r in results]))
if any(r['exitCode']==0 for r in results):raise SystemExit('surviving mutation')
