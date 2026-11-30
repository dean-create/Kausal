import json, os, shutil, subprocess
from pathlib import Path
base=Path(__file__).resolve().parent
source=base/'source'
mutations=[
 ('endpoint-query','apps/gateway/src/probe-target.ts','endpoint: upstream.baseURL.replace(/\\/$/, "") + "/chat/completions"','endpoint: new URL(upstream.baseURL).origin + new URL(upstream.baseURL).pathname.replace(/\\/$/, "") + "/chat/completions"','apps/gateway/test/probe-target.test.ts','query不能'),
 ('sticky-current','apps/gateway/src/probe-target.ts','current = current && revision === capturedRevision','current = current','apps/gateway/test/probe-target.test.ts','normal文件代次/route/runtime'),
 ('accounting-reference','apps/gateway/src/probe-target.ts','{ accounting: experiment!.accounting }','{ accounting: { ...experiment!.accounting } }','apps/gateway/test/probe-target.test.ts','experiment first'),
 ('dev-source-omission','apps/gateway/src/runtime-identity.ts',', "probe-target", "settings", "providers", "gateway-experiment"','','apps/gateway/test/runtime-identity.test.ts','固定Target实际新增四源'),
]
results=[]
for name,rel,old,new,test,pattern in mutations:
    root=base/('mutant-'+name+'-final')/'source'
    if root.exists(): raise SystemExit('preserve existing mutation '+name)
    shutil.copytree(source,root,ignore=shutil.ignore_patterns('.cache'))
    (root/'.cache').mkdir()
    target=root/rel
    text=target.read_text()
    if text.count(old)!=1: raise SystemExit('unexpected mutation anchor '+name)
    target.write_text(text.replace(old,new))
    cmd=['/usr/bin/env','-i','HOME='+str(base/'home'),'PATH=/Users/cw/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin','/Users/cw/.bun/bin/bun','--no-env-file','test',str(root/test),'-t',pattern]
    with (base/('mutant-'+name+'-final.log')).open('w') as log:
        result=subprocess.run(cmd,stdout=log,stderr=subprocess.STDOUT,cwd=source)
    results.append({'mutation':name,'exitCode':result.returncode,'expected':'reject mutant','command':cmd})
(base/'mutations-result-final.json').write_text(json.dumps(results,indent=2,ensure_ascii=False)+'\n')
print(json.dumps([{'mutation':r['mutation'],'exitCode':r['exitCode']} for r in results]))
if any(r['exitCode']==0 for r in results): raise SystemExit('surviving mutation')
