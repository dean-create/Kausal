from pathlib import Path
import json,hashlib,subprocess,time
work=Path(__file__).resolve().parent; root=work/'harness'
env={'HOME':str(work/'home'),'TMPDIR':str(work/'tmp'),'PATH':'/Users/cw/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin'}
def run(name,args):
 start=time.monotonic();p=subprocess.run(args,cwd=root,env=env,capture_output=True,text=True);(work/'logs'/f'{name}.log').write_text(p.stdout+p.stderr)
 result={'command':args,'cwd':str(root),'environment':env,'inheritedEnvironment':False,'exitCode':p.returncode,'seconds':round(time.monotonic()-start,3),'realProviderRequests':0,'realCodexCLI':0}
 (work/f'{name}-result.json').write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result))
 return p
if __name__=='__main__':
 import sys
 name=sys.argv[1]
 if name=='related':
  run('related',['/Users/cw/.bun/bin/bun','--no-env-file','test','./evals/runner/budget.test.ts','./evals/runner/budget-uncapped.test.ts','./evals/runner/experiment.test.ts','./evals/runner/experiment-uncapped.test.ts','./evals/runner/experiment-cli.test.ts','./packages/model-adapter/test/accounting.test.ts','./packages/model-adapter/test/request-guard.test.ts','./packages/model-adapter/test/usage.test.ts'])
 elif name=='types':
  run('types',['/Users/cw/.bun/bin/bun','node_modules/typescript/bin/tsc','--noEmit','--strict','--target','ES2022','--module','ESNext','--moduleResolution','Bundler','--skipLibCheck','--types','node,bun-types','--lib','ES2022,DOM,DOM.Iterable,DOM.AsyncIterable','evals/runner/budget.ts','evals/runner/experiment.ts','evals/runner/budget.test.ts','evals/runner/budget-uncapped.test.ts','evals/runner/experiment.test.ts','evals/runner/experiment-uncapped.test.ts','evals/runner/experiment-cli.test.ts','evals/runner/run-one.ts','evals/runner/run-all.ts','packages/model-adapter/test/accounting.test.ts','packages/model-adapter/test/request-guard.test.ts'])
