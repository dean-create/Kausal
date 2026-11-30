import json, shutil, subprocess
from pathlib import Path
base=Path(__file__).resolve().parent;source=base/'source'
second='''      if (!targetCurrent()) {
        req.signal.removeEventListener("abort", disconnected)
        try { await terminal({ outcome: "unknown", reason: "target_changed_before_fetch" }) } catch { return err(409, "实验预算结算失败，已停止新增实验请求。", "experiment_budget_blocked") }
        return targetChanged()
      }
'''
halt='''        if (haltedAccounting.has(policy)) return err(409, "实验预算状态未知或结算失败，不会新增上游调用。", "experiment_budget_blocked")
'''
mutations=[
 ('remove-first','      if (!targetCurrent()) return targetChanged()\n','','前置guard只接受'),
 ('remove-second',second,'','reserve await真窗口失效'),
 ('remove-halt',halt,'','reserve await真窗口失效'),
 ('clone-accounting','const policy = o.accounting, field','const policy = o.accounting ? { ...o.accounting } : undefined, field','同步true紧邻两处检查'),
]
results=[]
for name,old,new,pattern in mutations:
    root=base/('mutant-'+name)/'source'
    if root.exists():raise SystemExit('preserve existing mutation '+name)
    shutil.copytree(source,root,ignore=shutil.ignore_patterns('.cache'));(root/'.cache').mkdir()
    p=root/'packages/model-adapter/src/server.ts';text=p.read_text()
    if text.count(old)!=1:raise SystemExit('unexpected anchor '+name)
    p.write_text(text.replace(old,new))
    command=['/usr/bin/env','-i','HOME='+str(base/'home'),'PATH=/Users/cw/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin','/Users/cw/.bun/bin/bun','--no-env-file','test',str(root/'packages/model-adapter/test/request-guard.test.ts'),'-t',pattern]
    with (base/('mutant-'+name+'.log')).open('w') as log:result=subprocess.run(command,stdout=log,stderr=subprocess.STDOUT,cwd=root)
    results.append({'mutation':name,'exitCode':result.returncode,'command':command})
(base/'mutations-result.json').write_text(json.dumps(results,indent=2,ensure_ascii=False)+'\n')
print(json.dumps([{'mutation':r['mutation'],'exitCode':r['exitCode']}for r in results]))
if any(r['exitCode']==0 for r in results):raise SystemExit('surviving mutation')
