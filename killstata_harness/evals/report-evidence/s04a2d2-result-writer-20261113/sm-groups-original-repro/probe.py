import importlib.util,json,hashlib
from pathlib import Path
import numpy as np
import pandas as pd
import statsmodels.formula.api as smf
from killstata_econometrics_engine.research import save_result
root=Path('/Users/cw/Desktop/KillStata-main/killstata_harness');out=root/'.cache/sm-twoway-counts-probe-20261113'
rng=np.random.default_rng(20261113)
d=pd.DataFrame({'unit_id':np.repeat(np.arange(8),6),'year':np.tile(np.arange(6),8)})
d['x']=rng.normal(size=len(d));d['y']=2.5*d.x+.5*d.unit_id+.4*d.year+rng.normal(size=len(d))
m=smf.ols('y ~ x',d).fit(cov_type='cluster',cov_kwds={'groups':d[['unit_id','year']]},use_t=True)
old=save_result(m,out/'current-v1.json',data=d)
path=root/'.cache/s04a2d2-result-writer-4pxhomkm/src/killstata_econometrics_engine/save_result.py'
spec=importlib.util.spec_from_file_location('killstata_econometrics_engine.candidate_writer_probe',path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
new=module.save_result(m,out/'candidate-v2.json',data=d)
print(json.dumps({'actualGroupShape':list(np.asarray(m.cov_kwds['groups']).shape),'actualCounts':[int(d[c].nunique()) for c in ['unit_id','year']],'current':old['clusters'],'candidate':new['clusters'],'candidateEvidence':{k:v for k,v in new['evidence'].items() if k.startswith('/clusters')},'distribution':new['inference'],'finiteSE':bool(np.isfinite(m.bse).all()),'nobs':int(m.nobs)},ensure_ascii=False,indent=2))
