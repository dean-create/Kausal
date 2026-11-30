import hashlib,json,os,pathlib,shutil,subprocess
r=pathlib.Path(__file__).parent
python='/Users/cw/.killstata-harness/runtime/venv/bin/python'
env={'PATH':'/usr/bin:/bin','PYTHONPATH':str(r/'src'),'PYTHONHASHSEED':'0','PYTEST_DISABLE_PLUGIN_AUTOLOAD':'1','TMPDIR':str(r/'tmp'),'MPLCONFIGDIR':str(r/'mpl-cache'),'XDG_CACHE_HOME':str(r/'xdg-cache'),'NUMBA_CACHE_DIR':str(r/'jit-cache')}
results=[]
def run(label,files,cwd=r,overrides=None):
    command=[python,'-B','-m','pytest',*files,'-q']
    runenv={**env,**(overrides or {})}
    done=subprocess.run(command,cwd=cwd,env=runenv,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
    (r/(label+'.log')).write_text(done.stdout)
    results.append({'label':label,'command':command,'cwd':str(cwd),'pythonpath':runenv['PYTHONPATH'],'exitCode':done.returncode,'outputTail':done.stdout.splitlines()[-2:]})
    print(json.dumps(results[-1]),flush=True)
run('fresh-related-and-independent',['tests/test_tables.py','tests/test_source_snapshot.py','tests/test_table_snapshot.py','tests/test_execute.py','tests/test_review_stable_reader.py'])
table=r/'src/killstata_econometrics_engine/tables.py'
mutations=[('bypass-snapshot','read_path = Path(snapshot)','read_path = path',[str(r/'tests/test_table_snapshot.py')+'::TableSnapshotTests::test_original_changed_before_parse_cannot_poison_key_of_restored_a',str(r/'tests/test_review_stable_reader.py')+'::StableReaderReview::test_replacement_after_copy_keeps_captured_version_and_receipt']),('receipt-rehash-original','"sha256": source_sha256, "format": fmt','"sha256": _sha256(path), "format": fmt',[str(r/'tests/test_table_snapshot.py')+'::TableSnapshotTests::test_original_changed_after_parse_keeps_captured_hash_and_cleans_copy',str(r/'tests/test_table_snapshot.py')+'::TableSnapshotTests::test_hash_once_for_snapshot_confirmation_cache_and_receipt'])]
for name,before,after,tests in mutations:
    m=r/'mutations'/name
    shutil.copytree(r/'src',m/'src',ignore=shutil.ignore_patterns('__pycache__'))
    target=m/'src/killstata_econometrics_engine/tables.py'
    source=target.read_text();assert source.count(before)==1
    target.write_text(source.replace(before,after))
    run('mutation-'+name,tests,cwd=m,overrides={'PYTHONPATH':str(m/'src')})
(r/'run-results.json').write_text(json.dumps(results,indent=2))
if results[0]['exitCode']!=0 or any(result['exitCode']!=1 for result in results[1:]): raise SystemExit(1)
