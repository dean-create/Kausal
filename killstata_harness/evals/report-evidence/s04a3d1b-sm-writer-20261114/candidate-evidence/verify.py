from pathlib import Path
import os, json, subprocess, sys, time
ROOT = Path(__file__).resolve().parents[1]
PYTHON = '/Users/cw/.killstata-harness/runtime/venv/bin/python'
engine = ROOT / ('baseline-engine' if sys.argv[1].startswith('baseline') else 'engine')
env = {'PATH':'/usr/bin:/bin:/usr/sbin:/sbin', 'HOME':str(ROOT/'home'), 'TMPDIR':str(ROOT/'tmp'),
       'XDG_CACHE_HOME':str(ROOT/'cache'), 'NUMBA_CACHE_DIR':str(ROOT/'cache/jit-cache'),
       'PYTHONPATH':str(engine/'src'), 'PYTHONDONTWRITEBYTECODE':'1', 'PYTHONHASHSEED':'0',
       'MPLBACKEND':'Agg', 'OPENBLAS_NUM_THREADS':'1','OMP_NUM_THREADS':'1'}
name = sys.argv[1]
cmd = [PYTHON, '-m', 'pytest', '-q', '-p', 'no:cacheprovider', *sys.argv[2:]]
started=time.time(); completed=subprocess.run(cmd, cwd=engine, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
(ROOT/'evidence'/f'{name}.log').write_text(completed.stdout)
record={'argv':cmd,'cwd':str(engine),'env':env,'exit_code':completed.returncode,'seconds':time.time()-started,'log':f'{name}.log'}
with (ROOT/'evidence/verification.jsonl').open('a') as f: f.write(json.dumps(record)+'\n')
print(json.dumps(record)); print(completed.stdout[-6000:]); sys.exit(completed.returncode)
