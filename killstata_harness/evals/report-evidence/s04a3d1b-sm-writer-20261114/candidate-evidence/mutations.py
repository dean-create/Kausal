from pathlib import Path
import shutil, json, subprocess,time,difflib
root=Path(__file__).resolve().parents[1]
base=root/'engine'
settings=json.loads((root/'evidence/verification.jsonl').read_text().splitlines()[0])
rel='src/killstata_econometrics_engine/save_result.py'
original=(base/rel).read_text()
mutations=[('lookup-removed','binding = _lookup_model_sample(model)','binding = None',
            'test_read_fit_save_load_projects_actual_positions_with_declared_evidence'),
           ('attrs-fallback','binding = _lookup_model_sample(model)','binding = _lookup_model_sample(model) or getattr(model, "attrs", None)',
            'test_native_copies_and_refits_remain_unbound_despite_attrs'),
           ('matched','source_refs=source_refs, reason=reason)','source_refs=source_refs, alignment="matched", reason=reason)',
            'test_read_fit_save_load_projects_actual_positions_with_declared_evidence')]
results={}
for name,old,new,test in mutations:
 assert original.count(old)==1
 folder=root/'mutations'/name
 shutil.copytree(base,folder,ignore=shutil.ignore_patterns('__pycache__','.pytest_cache','.ks-cache'))
 changed=original.replace(old,new); (folder/rel).write_text(changed)
 (root/'evidence'/('mutation-'+name+'.patch')).write_text(''.join(difflib.unified_diff(original.splitlines(True),changed.splitlines(True),fromfile=rel,tofile=rel)))
 env=dict(settings['env'],PYTHONPATH=str(folder/'src'))
 argv=[settings['argv'][0],'-m','pytest','-q','-p','no:cacheprovider',f'tests/test_result_model_sample_statsmodels.py::StatsmodelsSampleWriterTests::{test}']
 start=time.time(); p=subprocess.run(argv,cwd=folder,env=env,capture_output=True,text=True)
 (root/'evidence'/('mutation-'+name+'.log')).write_text(p.stdout+p.stderr)
 result={'argv':argv,'cwd':str(folder),'env':env,'exit_code':p.returncode,'seconds':time.time()-start,'log':'mutation-'+name+'.log'}
 with (root/'evidence/verification.jsonl').open('a') as f:f.write(json.dumps(result)+'\n')
 results[name]=result
 print(name,p.returncode,(p.stdout+p.stderr)[-1500:]); assert p.returncode==1 and 'AssertionError' in p.stdout
(root/'evidence/mutation-results.json').write_text(json.dumps(results,indent=2)+'\n')
