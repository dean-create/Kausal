"""固定两阶段CLI边界；合成原观测不冒充实际估计或来源认证。"""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4

from killstata_econometrics_engine.data_changes import prepare_managed_data_with_preview
from killstata_econometrics_engine.managed_lineage import fingerprint_lineage
from test_verification_sample import fixture as sample_fixture

ENGINE=Path(__file__).resolve().parents[1]
CLI=ENGINE/'src/killstata_econometrics_engine/verification_cli.py'
READY='KILLSTATA_VERIFICATION_READY'

def sha(raw):return hashlib.sha256(raw).hexdigest()
def document(value):return (json.dumps(value,ensure_ascii=False,allow_nan=False,sort_keys=True,indent=2)+'\n').encode()
def write(file,raw):
    file.parent.mkdir(parents=True,exist_ok=True)
    if file.exists():file.chmod(0o644)
    file.write_bytes(raw);file.chmod(0o444)
def inventory(root):
    names=sorted(['pyproject.toml','requirements.lock',*[p.relative_to(root).as_posix() for p in (root/'src').rglob('*.py')]])
    files=[{'path':name,'sha256':sha((root/name).read_bytes()),'bytes':(root/name).stat().st_size} for name in names]
    raw=json.dumps(files,ensure_ascii=False,separators=(',',':')).encode()
    return {'digest':sha(b'KillStata.managed-code.v1\0'+raw),'files':files}
def snapshot_engine(destination, *, old=False):
    destination.mkdir(parents=True)
    for p in ENGINE.rglob('*'):
        if p.is_file() and (p.suffix=='.py' and 'src' in p.relative_to(ENGINE).parts or p.name in ('requirements.lock','pyproject.toml')):
            write(destination/p.relative_to(ENGINE),p.read_bytes())
    if old:
        for module,function in [('managed_fit','fit_managed_feols'),('save_result','save_result')]:
            p=destination/f'src/killstata_econometrics_engine/{module}.py'
            write(p,p.read_bytes()+f'\ndef {function}(*a,**k): raise AssertionError("ORIGINAL_FIT_OR_SAVE_CALLED")\n'.encode())
        for module in ('verification','verification_sample'):
            write(destination/f'src/killstata_econometrics_engine/{module}.py',b'raise AssertionError("OLD_VERIFIER_MUST_NOT_LOAD")\n')

def fixture(parent):
    original=sample_fixture();spec=original[4];old_id=original[2]['runId'];wid=original[2]['workspaceId'];vid=str(uuid4())
    w=parent/wid;inp=w/'inputs/.ks-verifications'/vid;job=w/'repro'/('verification-'+vid);clone=job/'workspace'/wid;old=clone/'inputs/.ks-managed'/old_id
    code=old/'code';verifier=inp/'verifier';snapshot_engine(code,old=True);snapshot_engine(verifier)
    source_code=inventory(code)['digest'];current=inventory(verifier)
    csv=b'y,unused,x,z\n1,a,1,0\n,b,2,0.25\n3,c,3,2\n4,d,4,0\n5,e,5,1\n6,f,6,3\n'
    write(old/'inputs/public.csv',csv)
    manifest={'schema':'killstata_managed_inputs','version':1,'status':'prepared','workspaceId':wid,'workspaceRoot':str(clone),'runId':old_id,'reads':spec['execution']['reads'],
              'inputs':[{'inputName':'public.csv','sha256':sha(csv),'bytes':len(csv),'confirmation':None,'effectiveReadSHA256':None}]}
    write(old/'manifest.json',document(manifest))
    prepared,preview=prepare_managed_data_with_preview(old/'manifest.json',spec['execution']);assert preview['status']=='ready'
    obs=deepcopy(original[2]);record=json.loads(original[3]);fit=obs['fit'];components=prepared['components'];names=[c[0] for c in components]
    positions=[0,2,3,4,5];actual=fingerprint_lineage(prepared['data'].iloc[positions],components=components)
    mapping=[[None if x is None else x for x in values] for values in prepared['data'][names].itertuples(index=False,name=None)]
    fit.update(input=fingerprint_lineage(prepared['data'],components=components),expected=actual,actual=actual,input_mapping=mapping,used_mapping=[mapping[i] for i in positions])
    refs=['y','x','z',*names];fit['column_map']=[{'original':c,'internal':f'ksv{i}'} for i,c in enumerate(refs)]
    record['identity']['code_sha256']=source_code
    record['identity']['inputs']=[{'source_ref':r['name'],'content_sha256':r['receipt']['sha256'],'read_sha256':r['receipt']['rowIdentity']['readSha256']} for r in prepared['reads']]
    record['analysis_sample'].update(identity_columns=names,ordered_hash=actual['ordered_hash'],set_hash=actual['set_hash'])
    result=document(record);preview_raw=document(preview)
    expected={'schema':'killstata_managed_preview_observations','version':1,'workspaceId':wid,'threadId':obs['threadId'],'turnId':obs['turnId'],'preparedRunId':old_id,'codeSHA256':source_code,'preview':preview}
    expected_raw=document(expected);write(old/'expected-preview.json',expected_raw)
    execution={'schema':'killstata_managed_execution','version':2,'workspaceId':wid,'threadId':obs['threadId'],'turnId':obs['turnId'],'runId':old_id,'specId':obs['specId'],'specRevision':1,'codeSHA256':source_code,'spec':spec,
               'preview':{'preparedRunId':old_id,'sha256':sha(expected_raw),'bytes':len(expected_raw)}}
    raw_execution=document(execution);write(old/'execution.json',raw_execution)
    obs.update(codeSHA256=source_code,reads=prepared['reads'],steps=prepared['steps'],preview={'path':'data.preview.observed.json','sha256':sha(preview_raw),'bytes':len(preview_raw)},result={'path':'model.result.json','sha256':sha(result),'bytes':len(result)})
    observed=document(obs)
    for name,raw in [('observed.json',observed),('preview.json',preview_raw),('result.json',result)]:write(inp/'source'/name,raw)
    req={'schema':'killstata_verification_request','version':1,'verificationId':vid,'workspaceId':wid,'threadId':obs['threadId'],'runId':old_id,'specId':obs['specId'],'checks':[],
         'source':{'codeSHA256':source_code,'executionSHA256':sha(raw_execution),'result':{'sha256':sha(result),'bytes':len(result)},'observed':{'sha256':sha(observed),'bytes':len(observed)},'preview':{'sha256':sha(preview_raw),'bytes':len(preview_raw)}},'verifier':current}
    request=inp/'request.json';write(request,document(req))
    return {'w':w,'input':inp,'job':job,'clone':clone,'old':old,'verifier':verifier,'request':request,'req':req,'cli':verifier/'src/killstata_econometrics_engine/verification_cli.py'}


class VerificationCLITests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(CLI.exists(),'fixed verification CLI missing')
        cache=ENGINE.parent/'.cache';cache.mkdir(exist_ok=True)
        self.temp=tempfile.TemporaryDirectory(dir=cache);self.addCleanup(self.temp.cleanup)
        self.f=fixture(Path(self.temp.name))
    def call(self,stage,*extra,request=None,pythonpath=None,script=None):
        f=self.f;env=os.environ.copy();env.update(PYTHONDONTWRITEBYTECODE='1',PYTHONPATH=str(pythonpath or (f['old']/'code/src' if stage=='prepare' else f['verifier']/'src')))
        runtime=f['job']/'runtime'
        for name in ('home','tmp','mpl','jit-cache'):(runtime/name).mkdir(parents=True,exist_ok=True)
        env.update(HOME=str(runtime/'home'),TMPDIR=str(runtime/'tmp'),TMP=str(runtime/'tmp'),TEMP=str(runtime/'tmp'),MPLCONFIGDIR=str(runtime/'mpl'),NUMBA_CACHE_DIR=str(runtime/'jit-cache'),XDG_CACHE_HOME=str(runtime/'jit-cache'))
        p=subprocess.run([sys.executable,'-P',str(script or f['cli']),stage,'--request',str(request or f['request']),*extra],env=env,capture_output=True,text=True,timeout=60)
        lines=p.stdout.splitlines();self.assertGreaterEqual(len(lines),2,p.stderr);self.assertEqual(lines[0],READY,p.stdout);self.assertEqual(len(lines),2,p.stdout)
        self.assertNotIn(str(f['w']),p.stdout);self.assertNotIn('Traceback',p.stderr)
        return p,json.loads(lines[1])
    def failed(self,payload,code):
        p,data=payload;self.assertEqual(p.returncode,2,p.stdout);self.assertEqual(data,{'error':{'code':code}})
    def test_real_two_stage_processes_preserve_originals_and_do_not_load_old_verifier_or_fit(self):
        f=self.f;original={str(p):sha(p.read_bytes()) for p in f['input'].rglob('*') if p.is_file()};original.update({str(p):sha(p.read_bytes()) for p in f['old'].rglob('*') if p.is_file()})
        p,sample=self.call('prepare');self.assertEqual(p.returncode,0,p.stdout);self.assertEqual(sample['path'],'sample.json')
        raw=(f['job']/'sample.json').read_bytes();self.assertEqual(sha(raw),sample['sha256']);self.assertEqual(len(raw),sample['bytes'])
        p,report=self.call('verify','--sample-sha256',sample['sha256']);self.assertEqual(p.returncode,0,p.stdout);self.assertEqual(report['path'],'report.json')
        data=(f['job']/'report.json').read_bytes();self.assertEqual(sha(data),report['sha256']);self.assertLessEqual(len(data),2*1024*1024)
        body=json.loads(data);self.assertEqual(body['runId'],f['req']['runId']);self.assertEqual(body['verifier']['codeSHA256'],sha((f['verifier']/'src/killstata_econometrics_engine/verification.py').read_bytes()))
        self.assertEqual({n:sha(Path(n).read_bytes()) for n in original},original)
    def test_unknown_args_stage_and_sample_parameters_are_rejected(self):
        for stage,args in [('prepare',['--tol','999']),('prepare',['--sample-sha256','a'*64]),('anything',[]),('verify',[]),('verify',['--sample-sha256','bad'])]:
            with self.subTest(stage=stage,args=args):self.failed(self.call(stage,*args),'VERIFICATION_INVALID_REQUEST')
    def test_request_unknown_fields_bad_identity_checks_and_verifier_path_are_rejected(self):
        original=deepcopy(self.f['req'])
        for kind in ('extra','scope','version','checks','path'):
            req=deepcopy(original)
            if kind=='extra':req['tol']=999
            elif kind=='scope':req['workspaceId']=str(uuid4())
            elif kind=='version':req['version']=True
            elif kind=='checks':req['checks']=['row_permutation','row_permutation']
            else:req['verifier']['files'][0]['path']='../outside.py'
            write(self.f['request'],document(req))
            with self.subTest(kind=kind):self.failed(self.call('prepare'),'VERIFICATION_INVALID_REQUEST')
        for value in (b'\xff',b'{',b'{"version":1,"version":1}',b'{"n":1e400}'):
            write(self.f['request'],value)
            with self.subTest(raw=value):self.failed(self.call('prepare'),'VERIFICATION_INVALID_REQUEST')
    def test_source_hash_and_code_changes_are_rejected_before_prepare(self):
        for rel in ('source/result.json','verifier/src/killstata_econometrics_engine/data_changes.py'):
            file=self.f['input']/rel;old=file.read_bytes();write(file,old+b' ')
            with self.subTest(rel=rel):self.failed(self.call('prepare'),'VERIFICATION_SOURCE_CHANGED')
            write(file,old)
        file=self.f['old']/'execution.json';write(file,file.read_bytes()+b' ')
        self.failed(self.call('prepare'),'VERIFICATION_SOURCE_CHANGED')
    def test_linked_source_or_ancestor_and_existing_output_are_rejected(self):
        f=self.f;source=f['input']/'source/result.json';target=f['input']/'copy.json';write(target,source.read_bytes());source.unlink();source.symlink_to(target)
        self.failed(self.call('prepare'),'VERIFICATION_SOURCE_CHANGED');source.unlink();write(source,target.read_bytes())
        write(f['job']/'sample.json',b'old')
        self.failed(self.call('prepare'),'VERIFICATION_OUTPUT_EXISTS');self.assertEqual((f['job']/'sample.json').read_bytes(),b'old')
    def test_stage_pythonpath_cannot_mix_old_and_current_packages(self):
        self.failed(self.call('prepare',pythonpath=self.f['verifier']/'src'),'VERIFICATION_INVALID_REQUEST')
        self.failed(self.call('verify','--sample-sha256','a'*64,pythonpath=self.f['old']/'code/src'),'VERIFICATION_INVALID_REQUEST')
    def test_changed_sample_or_reused_report_never_overwrites(self):
        p,sample=self.call('prepare');self.assertEqual(p.returncode,0,p.stdout)
        raw=(self.f['job']/'sample.json').read_bytes();write(self.f['job']/'sample.json',raw+b' ')
        self.failed(self.call('verify','--sample-sha256',sample['sha256']),'VERIFICATION_SOURCE_CHANGED')
        write(self.f['job']/'sample.json',raw);write(self.f['job']/'report.json',b'old-report')
        self.failed(self.call('verify','--sample-sha256',sample['sha256']),'VERIFICATION_OUTPUT_EXISTS');self.assertEqual((self.f['job']/'report.json').read_bytes(),b'old-report')
    def test_missing_source_is_changed_and_empty_code_asset_matches_inventory_contract(self):
        source=self.f['input']/'source/result.json';raw=source.read_bytes();source.unlink()
        self.failed(self.call('prepare'),'VERIFICATION_SOURCE_CHANGED');write(source,raw)
        write(self.f['verifier']/'src/killstata_econometrics_engine/empty.py',b'')
        self.f['req']['verifier']=inventory(self.f['verifier']);write(self.f['request'],document(self.f['req']))
        p,result=self.call('prepare');self.assertEqual(p.returncode,0,p.stdout);self.assertEqual(result['path'],'sample.json')
    def test_read_confirmation_appearing_after_prepare_refuses_publication(self):
        f=self.f;codec=f['verifier']/'src/killstata_econometrics_engine/verification_sample.py'
        target=f['old']/'inputs/.ks-meta/public.csv.read.json'
        injected=f'\n_original_freeze = freeze_verification_sample\ndef freeze_verification_sample(*args):\n    value = _original_freeze(*args)\n    from pathlib import Path\n    target = Path({str(target)!r})\n    target.parent.mkdir(exist_ok=True)\n    target.write_text("changed")\n    return value\n'.encode()
        write(codec,codec.read_bytes()+injected);f['req']['verifier']=inventory(f['verifier']);write(f['request'],document(f['req']))
        self.failed(self.call('prepare'),'VERIFICATION_SOURCE_CHANGED')
        self.assertFalse((f['job']/'sample.json').exists())
    def test_library_stderr_warning_is_not_execution_failure_or_public_output(self):
        f=self.f;math=f['verifier']/'src/killstata_econometrics_engine/verification.py'
        write(math,math.read_bytes()+b'\nimport warnings\nwarnings.simplefilter("always", RuntimeWarning)\nwarnings.warn("private library path must not escape", RuntimeWarning)\n')
        f['req']['verifier']=inventory(f['verifier']);write(f['request'],document(f['req']))
        p,sample=self.call('prepare');self.assertEqual(p.returncode,0,p.stdout)
        p,report=self.call('verify','--sample-sha256',sample['sha256'])
        self.assertEqual(p.returncode,0,p.stdout);self.assertIn('private library path must not escape',p.stderr);self.assertNotIn('private library',p.stdout)
        self.assertEqual(report['path'],'report.json')

    def test_two_stage_cli_supports_unit_step_pipeline(self):
        from killstata_econometrics_engine.managed_fit import fit_managed_feols
        from killstata_econometrics_engine.result_schema import validate_result_record
        from killstata_econometrics_engine.save_result import save_result

        original=sample_fixture();spec=deepcopy(original[4])
        spec['execution']['steps']=[{'kind':'unit','input':'table','output':'u','column':'x','factor':0.01,'from':'分','to':'元'}]
        spec['execution']['data']='u'
        old_id=original[2]['runId'];wid=original[2]['workspaceId'];vid=str(uuid4())
        w=Path(self.temp.name)/'unit-cli'/wid;inp=w/'inputs/.ks-verifications'/vid;job=w/'repro'/('verification-'+vid)
        clone=job/'workspace'/wid;old=clone/'inputs/.ks-managed'/old_id
        code=old/'code';verifier=inp/'verifier';snapshot_engine(code,old=True);snapshot_engine(verifier)
        source_code=inventory(code)['digest'];current=inventory(verifier)
        csv=b'y,unused,x,z\n1,a,100,0\n,b,200,0.25\n3,c,300,2\n4,d,400,0\n5,e,500,1\n6,f,600,3\n'
        write(old/'inputs/public.csv',csv)
        manifest={'schema':'killstata_managed_inputs','version':1,'status':'prepared','workspaceId':wid,'workspaceRoot':str(clone),'runId':old_id,'reads':spec['execution']['reads'],
                  'inputs':[{'inputName':'public.csv','sha256':sha(csv),'bytes':len(csv),'confirmation':None,'effectiveReadSHA256':None}]}
        write(old/'manifest.json',document(manifest))
        prepared,preview=prepare_managed_data_with_preview(old/'manifest.json',spec['execution']);self.assertEqual(preview['status'],'ready')
        model,fit_obs=fit_managed_feols(prepared['data'],spec=spec,components=prepared['components'])
        record=save_result(model,Path(self.temp.name)/'unit-cli-native.json',csv_table=False)
        columns={item['internal']:item['original'] for item in fit_obs['column_map']}
        terms={item['term']:json.dumps(item['column'],ensure_ascii=False) if item['column'] is not None else 'Intercept' for item in fit_obs['term_map']}
        record['dependent']=columns[record['dependent']]
        record['spec']=json.dumps({key:spec[key] for key in ('dependent','explanatory','controls','fixedEffects','clusterBy')},ensure_ascii=False)
        for name in ('coefficients','vcov'):
            record[name]['names']=[terms[n] for n in record[name]['names']]
        record['fixed_effects']=[columns[n] for n in record['fixed_effects']]
        record['clusters']['variables']=[columns[n] for n in record['clusters']['variables']]
        record['clusters']['counts']={columns[n]:cnt for n,cnt in record['clusters']['counts'].items()}
        record['identity']={'run_id':old_id,'spec_id':original[2]['specId'],'spec_revision':1,
                            'inputs':[{'source_ref':r['name'],'content_sha256':r['receipt']['sha256'],'read_sha256':r['receipt']['rowIdentity']['readSha256']} for r in prepared['reads']],
                            'code_sha256':source_code}
        record['analysis_sample']={'count':fit_obs['physical_count'],'identity_columns':[c[0] for c in prepared['components']],
                                   'ordered_hash':fit_obs['actual']['ordered_hash'],'set_hash':fit_obs['actual']['set_hash'],
                                   'source_refs':list(dict.fromkeys(c[1] for c in prepared['components'])),'derivation_refs':['run.observed.json'],
                                   'alignment':'unknown','reason':'unit cli test'}
        validate_result_record(record)
        result=document(record);preview_raw=document(preview)
        expected={'schema':'killstata_managed_preview_observations','version':1,'workspaceId':wid,'threadId':original[2]['threadId'],'turnId':original[2]['turnId'],'preparedRunId':old_id,'codeSHA256':source_code,'preview':preview}
        expected_raw=document(expected);write(old/'expected-preview.json',expected_raw)
        execution={'schema':'killstata_managed_execution','version':2,'workspaceId':wid,'threadId':original[2]['threadId'],'turnId':original[2]['turnId'],'runId':old_id,'specId':original[2]['specId'],'specRevision':1,'codeSHA256':source_code,'spec':spec,
                   'preview':{'preparedRunId':old_id,'sha256':sha(expected_raw),'bytes':len(expected_raw)}}
        raw_execution=document(execution);write(old/'execution.json',raw_execution)
        obs=deepcopy(original[2])
        obs.update(codeSHA256=source_code,reads=prepared['reads'],steps=prepared['steps'],fit=fit_obs,preview={'path':'data.preview.observed.json','sha256':sha(preview_raw),'bytes':len(preview_raw)},result={'path':'model.result.json','sha256':sha(result),'bytes':len(result)})
        observed=document(obs)
        for name,raw in [('observed.json',observed),('preview.json',preview_raw),('result.json',result)]:write(inp/'source'/name,raw)
        req={'schema':'killstata_verification_request','version':1,'verificationId':vid,'workspaceId':wid,'threadId':obs['threadId'],'runId':old_id,'specId':obs['specId'],'checks':['row_permutation'],
             'source':{'codeSHA256':source_code,'executionSHA256':sha(raw_execution),'result':{'sha256':sha(result),'bytes':len(result)},'observed':{'sha256':sha(observed),'bytes':len(observed)},'preview':{'sha256':sha(preview_raw),'bytes':len(preview_raw)}},'verifier':current}
        request=inp/'request.json';write(request,document(req))
        old_f=self.f;self.f={'w':w,'input':inp,'job':job,'clone':clone,'old':old,'verifier':verifier,'request':request,'req':req,'cli':verifier/'src/killstata_econometrics_engine/verification_cli.py'}
        try:
            p,sample=self.call('prepare');self.assertEqual(p.returncode,0,p.stdout)
            p,report=self.call('verify','--sample-sha256',sample['sha256']);self.assertEqual(p.returncode,0,p.stdout)
            body=json.loads((job/'report.json').read_bytes())
            self.assertEqual(body['executionOutcome'],'completed')
            self.assertEqual(next(i for i in body['items'] if i['name']=='row_permutation')['status'],'matched')
        finally:
            self.f=old_f

    def test_prepare_accepts_large_preview_and_observed_above_2mib(self):
        f=self.f;pad=b' '*2_200_000+b'\n'
        expected_raw=(f['old']/'expected-preview.json').read_bytes()+pad
        preview_raw=(f['input']/'source/preview.json').read_bytes()+pad
        observed_raw=(f['input']/'source/observed.json').read_bytes()+pad
        write(f['old']/'expected-preview.json',expected_raw)
        write(f['input']/'source/preview.json',preview_raw)
        write(f['input']/'source/observed.json',observed_raw)
        execution=json.loads((f['old']/'execution.json').read_bytes())
        execution['preview']={'preparedRunId':f['req']['runId'],'sha256':sha(expected_raw),'bytes':len(expected_raw)}
        raw_execution=document(execution);write(f['old']/'execution.json',raw_execution)
        req=deepcopy(f['req'])
        req['source']['executionSHA256']=sha(raw_execution)
        req['source']['observed']={'sha256':sha(observed_raw),'bytes':len(observed_raw)}
        req['source']['preview']={'sha256':sha(preview_raw),'bytes':len(preview_raw)}
        write(f['request'],document(req))
        p,sample=self.call('prepare');self.assertEqual(p.returncode,0,p.stdout)
        self.assertEqual(sample['path'],'sample.json')

if __name__=='__main__':unittest.main()
