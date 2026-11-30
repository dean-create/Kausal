from pathlib import Path
import copy, importlib, json, sys
import numpy as np
import pandas as pd
import pyfixest as pf
import statsmodels.api as sm
import statsmodels.formula.api as smf
from linearmodels.panel import PanelOLS
from linearmodels.iv import IV2SLS
from killstata_econometrics_engine import fit_statsmodels_ols
from killstata_econometrics_engine.research import save_result
from killstata_econometrics_engine.result_schema import read_result_document

out = Path(sys.argv[1]); out.mkdir()
rng = np.random.default_rng(20261114)
d = pd.DataFrame({'entity':np.repeat(np.arange(8), 6), 'year':np.tile(np.arange(6), 8),
                  'x':rng.normal(size=48), 'c':rng.normal(size=48)})
d['y'] = 2.5*d.x + d.c + rng.normal(size=48); d['z'] = d.x + rng.normal(size=48)
d['rid'] = [f'R{i}' for i in range(48)]; d.loc[4,'y'] = np.nan
d.index = [i//2 for i in range(len(d))]
clean=d.dropna().reset_index(drop=True); p = clean.set_index(['entity','year'])
components=[('rid','synthetic:/~source','a'*64)]
bound = fit_statsmodels_ols('y ~ x + c', d, components=components)
design_lost = fit_statsmodels_ols('y ~ x + c', d, components=components)
design_lost.model.exog = design_lost.model.exog + 1
math_lost = fit_statsmodels_ols('y ~ x + c', d, components=components)
math_lost._results.params[0] += 1
cases = {
 'sm-design-lost':(design_lost,d), 'sm-math-lost':(math_lost,d),
 'sm-bound': (bound,d), 'sm-copy-unbound': (copy.copy(bound),d),
 'sm-native':(smf.ols('y ~ x + c',d,eval_env=-1).fit(),d),
 'sm-hc1':(smf.ols('y ~ x',d,eval_env=-1).fit(cov_type='HC1'),d),
 'sm-cluster':(smf.ols('y ~ x',clean,eval_env=-1).fit(cov_type='cluster',cov_kwds={'groups':clean.entity},use_t=True),clean),
 'sm-array':(sm.OLS(clean.y.to_numpy(),sm.add_constant(clean.x.to_numpy())).fit(),clean),
 'lm-panel':(PanelOLS(p.y,p[['x','c']],entity_effects=True,time_effects=True).fit(cov_type='clustered',cluster_entity=True),p),
 'lm-iv':(IV2SLS.from_formula('y ~ 1 + c + [x ~ z]',clean).fit(cov_type='clustered',clusters=clean.entity),clean),
 'pf-fe':(pf.feols('y ~ x + c | entity + year',d,vcov={'CRV1':'entity + year'}),d),
}
for name,(result,data) in cases.items():
 rec=save_result(result,out/(name+'.json'),data=data)
 assert read_result_document(out/(name+'.json')).data == rec
# 旧v1读取不得重写原字节。
fixtures=Path(__file__).resolve().parents[1]/'baseline-engine/tests/fixtures/result-v1'
legacy={}
import hashlib
for path in sorted(fixtures.iterdir()):
 if path.suffix in ('.json','.csv'):
  before=path.read_bytes(); legacy[path.name]=hashlib.sha256(before).hexdigest()
  if path.suffix=='.json':
   doc=read_result_document(path); assert doc.legacy and not doc.provenance_verified
  assert path.read_bytes()==before
(out/'legacy-pins.json').write_text(json.dumps(legacy,indent=2)+'\n')
