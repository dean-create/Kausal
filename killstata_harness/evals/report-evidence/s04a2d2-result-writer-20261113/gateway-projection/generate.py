from pathlib import Path
import hashlib,json,sys
import pandas as pd
import pyfixest as pf
from killstata_econometrics_engine.research import save_result,load_result
from killstata_econometrics_engine.result_schema import read_result_document
root=Path('/Users/cw/Desktop/KillStata-main/killstata_harness');out=Path(sys.argv[1]);assert not out.exists();out.mkdir(parents=True)
fixtures=root/'engine/tests/fixtures'
a=pd.read_csv(fixtures/'synthetic_panel_predictors.csv');b=pd.read_csv(fixtures/'synthetic_panel_outcomes.csv')
d=a.merge(b,on=['unit_id','year'],how='inner',validate='one_to_one');assert (len(a),len(b),len(d))==(48,50,48)
m=pf.feols('y ~ x | unit_id + year',d,vcov={'CRV1':'unit_id'},ssc=pf.ssc(k_adj=False,G_adj=False))
r=save_result(m,out/'model.json',data=d,label='公开合成格式兼容')
doc=read_result_document(out/'model.json');assert load_result(out/'model.json')==r;assert doc.provenance_verified is False
assert abs(r['coefficients']['estimate'][0]-2.5)<1e-12;assert r['nobs']==48
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
print(json.dumps({'schemaVersion':r['schema_version'],'nobs':r['nobs'],'coefficient':r['coefficients']['estimate'][0],'provenanceVerified':doc.provenance_verified,'jsonSha256':sha(out/'model.json'),'csvSha256':sha(out/'model.csv'),'writerSha256':sha(root/'engine/src/killstata_econometrics_engine/save_result.py'),'sharedValidatorSha256':sha(root/'engine/src/killstata_econometrics_engine/result_schema.py'),'realProviderRequests':0},ensure_ascii=False))
