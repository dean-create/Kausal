from pathlib import Path
import subprocess,json,time,hashlib
r=Path(__file__).resolve().parents[1]
record=json.loads((r/'evidence/verification.jsonl').read_text().splitlines()[0]); env=record['env']
for name in ('baseline-engine','engine'):
 env=dict(env,PYTHONPATH=str(r/name/'src'))
 argv=[record['argv'][0],str(r/'evidence/compatibility-extended.py'),str(r/'evidence'/('compat-extended-'+name))]
 start=time.time(); p=subprocess.run(argv,cwd=r/name,env=env,capture_output=True,text=True)
 (r/'evidence'/('compat-extended-'+name+'.log')).write_text(p.stdout+p.stderr)
 result={'argv':argv,'cwd':str(r/name),'env':env,'exit_code':p.returncode,'seconds':time.time()-start,'log':'compat-extended-'+name+'.log'}
 with (r/'evidence/verification.jsonl').open('a') as f:f.write(json.dumps(result)+'\n')
 print(name,p.returncode,flush=True); assert p.returncode==0,p.stdout+p.stderr
baseline=r/'evidence/compat-extended-baseline-engine'; candidate=r/'evidence/compat-extended-engine'
comparisons={}
for old in sorted(baseline.iterdir()):
 new=candidate/old.name; same=old.read_bytes()==new.read_bytes()
 comparisons[old.name]={'same_bytes':same,'before_sha256':hashlib.sha256(old.read_bytes()).hexdigest(),'after_sha256':hashlib.sha256(new.read_bytes()).hexdigest()}
 assert same or old.name=='sm-bound.json',old.name
assert not comparisons['sm-bound.json']['same_bytes']
a=json.loads((baseline/'sm-bound.json').read_text()); b=json.loads((candidate/'sm-bound.json').read_text())
for name in set(a)-{'identity','analysis_sample','evidence'}:assert a[name]==b[name],name
(r/'evidence/compatibility-extended-results.json').write_text(json.dumps(comparisons,indent=2)+'\n')
print('byte comparisons',len(comparisons),'same',sum(v['same_bytes'] for v in comparisons.values()),'bound v2 changed only identity/analysis_sample/evidence',flush=True)
