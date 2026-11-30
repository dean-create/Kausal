from copy import deepcopy
import hashlib
import struct
import pandas as pd
import pytest
from killstata_econometrics_engine import make_read_identity,hash_row_identities
from killstata_econometrics_engine.errors import EngineError

A='a'*64
B='b'*64
COMPONENTS=[('z_id','合成源甲',A),('a_id','synthetic-B',B)]
def frame():
    result=pd.DataFrame({'z_id':['001','原始e\u0301'],'a_id':pd.Series([-(2**63),2**63-1],dtype=object),'noise':[None, {'x':[1]}]})
    result.index=[3,3]
    result.attrs={'managed':True,'matched':True,'receipt':{'rows':999}}
    return result

def framed(b): return struct.pack('>Q',len(b))+b

def test_manual_byte_oracle():
    # Literal canonical bytes and independently packed lengths; no implementation JSON/framing helper.
    spec={'format':'csv','na':['',None],'textColumns':[0,3],'delim':'|'}
    canonical=b'{"delim":"|","format":"csv","na":["",null],"textColumns":[0,3]}'
    read=hashlib.sha256(b'KillStata.read-spec.v1'+bytes([0])+framed(canonical)).digest()
    namespace=hashlib.sha256(b'KillStata.read-namespace.v1'+bytes([0])+bytes.fromhex(A)+read).hexdigest()
    source=iter([2**63-1,7,1])
    actual=make_read_identity(A,spec,source)
    assert actual=={'namespace':namespace,'read_sha256':read.hex(),'row_ids':[f'row:v2:{namespace}:{p}' for p in (2**63-1,7,1)]}
    header=('{"components":[{"column":"z_id","namespace":"'+A+'","source_ref":"合成源甲"},{"column":"a_id","namespace":"'+B+'","source_ref":"synthetic-B"}],"physical_count":2,"schema":"killstata_row_fingerprint","version":1}').encode('utf-8')
    rows=[b'[["s","001"],["i","-9223372036854775808"]]','[["s","原始e\u0301"],["i","9223372036854775807"]]'.encode('utf-8')]
    expected={"version":1,"physical_count":2}
    for key,domain,order in [('ordered_hash',b'KillStata.rows.ordered.v1',rows),('set_hash',b'KillStata.rows.set.v1',sorted(rows))]:
        expected[key]=hashlib.sha256(domain+bytes([0])+framed(header)+b''.join(framed(row) for row in order)).hexdigest()
    assert hash_row_identities(frame(),components=COMPONENTS)==expected


def test_namespace_binding():
    original=hash_row_identities(frame(),components=COMPONENTS)
    changed=[('z_id','合成源甲','c'*64),COMPONENTS[1]]
    result=hash_row_identities(frame(),components=changed)
    assert result['ordered_hash']!=original['ordered_hash']
    assert result['set_hash']!=original['set_hash']


def test_ordered_semantics():
    original=hash_row_identities(frame(),components=COMPONENTS)
    reverse=hash_row_identities(frame().iloc[::-1],components=COMPONENTS)
    assert original['ordered_hash']!=reverse['ordered_hash']
    assert original['set_hash']==reverse['set_hash']


def test_rejection_and_no_mutation():
    original=frame(); before=original.copy(deep=True); attrs=deepcopy(original.attrs)
    duplicate=pd.concat([original,original.iloc[[0]]])
    malformed=[(duplicate,COMPONENTS),(original, [('z_id','合成源甲',A),('z_id','other',B)]),(original.drop(columns='a_id'),COMPONENTS)]
    for data,components in malformed:
        with pytest.raises(EngineError) as e: hash_row_identities(data,components=components)
        assert e.value.code in ('INVALID_ARGUMENT','DATA_COLUMN_MISSING')
    for positions in ([1,1],[False],[0],[2**63],{'x':1},frozenset({1})):
        with pytest.raises(EngineError) as e: make_read_identity(A,{'format':'csv'},positions)
        assert e.value.code=='INVALID_ARGUMENT'
    for spec in ({'x':float('-inf')},{'x':'\ud800'}, {'x':'a'*65529}):
        with pytest.raises(EngineError) as e: make_read_identity(A,spec,[1])
        assert e.value.code=='INVALID_ARGUMENT'
    pd.testing.assert_frame_equal(original,before)
    assert original.attrs==attrs
    assert set(hash_row_identities(original,components=COMPONENTS))=={'version','physical_count','ordered_hash','set_hash'}
