
import hashlib, json, os, sys, tempfile
from pathlib import Path
from unittest.mock import patch
from killstata_econometrics_engine import tables, research_identity as identity
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp); (root/'inputs').mkdir(); (root/'outputs').mkdir(); os.chdir(root/'outputs')
    source=root/'inputs/default.csv'; source.write_text('x,code,note\n1,001, a \n\n2,002,NA\n')
    options={'row_id_column':None} if sys.argv[1]=='explicit-none' else {}
    with patch.object(identity,'make_read_identity',side_effect=AssertionError('default identity helper')), patch.object(identity,'_text',side_effect=AssertionError('default identity validation')):
        cold=tables.read_table(source,verbose=False,**options)
        before={p.name:p.read_bytes() for p in Path('.ks-cache').iterdir()}
        hot=tables.read_table(source,verbose=False,**options)
        fresh=tables.read_table(source,cache=False,verbose=False,**options)
        after={p.name:p.read_bytes() for p in Path('.ks-cache').iterdir()}
    assert before==after
    assert cold.attrs['read_receipt']['fromCache'] is False and hot.attrs['read_receipt']['fromCache'] is True
    assert all('rowIdentity' not in f.attrs['read_receipt'] for f in (cold,hot,fresh))
    frames=[{'json':f.to_json(orient='split'),'dtypes':[str(t) for t in f.dtypes],'indexType':type(f.index).__name__,'receipt':f.attrs['read_receipt']} for f in (cold,hot,fresh)]
    print(json.dumps({'frames':frames,'cacheKeys':sorted(before),'cacheJson':{n:v.decode() for n,v in before.items() if n.endswith('.json')}},ensure_ascii=False,sort_keys=True))
