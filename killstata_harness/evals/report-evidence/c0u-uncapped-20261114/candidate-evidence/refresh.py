from pathlib import Path
import os,hashlib,json,shutil
work=Path(__file__).resolve().parent;root=work.parent.parent;copy=work/'harness'
protected={'evals/runner/budget.ts','evals/runner/experiment.ts','evals/runner/budget-uncapped.test.ts','evals/runner/experiment-uncapped.test.ts'}
paths=[]
for rel in ['apps','packages','scripts','config','skills','evals/runner','engine/src','engine/python']:
 for base,dirs,files in os.walk(root/rel):
  dirs[:]=[d for d in dirs if d not in ['node_modules','__pycache__','dist','.cache']]
  for name in files:
   if name.endswith('.pyc') or name=='.DS_Store':continue
   p=Path(base)/name
   if p.is_symlink():continue
   paths.append(p)
for rel in ['evals/score.py','engine/requirements.lock','engine/pyproject.toml','codex.lock','package.json','bun.lock','tsconfig.release.json']:paths.append(root/rel)
hashfile=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
rootpins={};changes=[]
for p in sorted(set(paths)):
 rel=str(p.relative_to(root));h=hashfile(p);rootpins[rel]=h;q=copy/rel
 if rel in protected:continue
 old=hashfile(q) if q.exists() else None
 if old!=h:
  if q.exists():
   before=work/'pre-refresh'/rel;before.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(q,before)
  changes.append({'path':rel,'before':old,'after':h});q.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(p,q)
(work/'refresh-differences.json').write_text(json.dumps(changes,indent=2)+'\n');(work/'root-baseline-final.json').write_text(json.dumps(rootpins,indent=2)+'\n')
candidate={rel:hashfile(copy/rel) for rel in rootpins}
for rel in protected:candidate[rel]=hashfile(copy/rel)
(work/'source-before.json').write_text(json.dumps(candidate,indent=2)+'\n')
initial=json.loads((work/'baseline-pins.json').read_text())
for rel in ['evals/runner/budget.ts','evals/runner/experiment.ts']:assert rootpins[rel]==initial[rel],rel
print(json.dumps({'refresh':changes,'rootFiles':len(rootpins),'candidateFiles':len(candidate)}))
