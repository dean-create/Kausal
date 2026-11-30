"""从既有公开case字节建立独立数值参考，不重跑gen_cases、不覆盖旧oracle。

OLS使用NumPy矩阵HC1并以Statsmodels交叉核；FE使用FWL＋逐cluster score外积，
按已明确pyfixest0.60默认SSC公式调整，再以完整dummy设计的SM cluster及LM系数核。
这里只给数学参考，不证明数据识别或某个模型输出可信；run/spec/hash由来源层核。
"""
from pathlib import Path
import csv,hashlib,io,json,sys
import numpy as np
import pandas as pd
import statsmodels.api as sm
from statsmodels.stats.sandwich_covariance import cov_cluster
from scipy.stats import t
from linearmodels.panel import PanelOLS
ROOT=Path(__file__).resolve().parents[2]
if len(sys.argv)!=2: raise SystemExit("usage: build_numeric.py NEW_OUTPUT_DIRECTORY")
out=Path(sys.argv[1]).absolute();out.mkdir(parents=False,exist_ok=False)
summary=[]
def case_bytes(cid):
 f=ROOT/'evals/cases'/cid/'data.csv';raw=f.read_bytes();spec=json.loads((f.parent/'case.json').read_bytes())
 if spec['id']!=cid or len(spec['data'])!=1 or spec['data'][0]['name']!='data.csv' or spec['data'][0]['sha256']!=hashlib.sha256(raw).hexdigest(): raise ValueError('case input no longer matches its declared bytes')
 return raw
for cid,fe,cluster in [('c02-ols-robust',False,None),('c03-twfe',True,'firm'),('c04-cluster-region',True,'region')]:
 b=case_bytes(cid);d=pd.read_csv(io.BytesIO(b),float_precision='round_trip');y=d.y.to_numpy();X=d[['x','z']].to_numpy();n=len(y)
 if fe:
  D=np.column_stack([np.ones(n),pd.get_dummies(d.firm,drop_first=True,dtype=float).to_numpy(),pd.get_dummies(d.year,drop_first=True,dtype=float).to_numpy()]);A=np.column_stack([X,D]);beta=np.linalg.lstsq(A,y,rcond=None)[0][:2];e=y-A@np.linalg.lstsq(A,y,rcond=None)[0];W=X-D@np.linalg.lstsq(D,X,rcond=None)[0];bread=np.linalg.inv(W.T@W);groups=d[cluster].to_numpy();G=len(np.unique(groups));meat=np.zeros((2,2))
  for g in np.unique(groups):
   score=W[groups==g].T@e[groups==g];meat+=np.outer(score,score)
  raw=bread@meat@bread;levels=[d.firm.nunique(),d.year.nunique()];nested=[d.groupby(c,sort=False)[cluster].nunique().max()==1 for c in ['firm','year']];k=2+sum(levels)-1-sum(v for v,z in zip(levels,nested) if z)+sum(nested);factor=(n-1)/(n-k)*G/(G-1);V=raw*factor;df=G-1;names=['"x"','"z"']
  s=sm.OLS(y,A).fit();sv=cov_cluster(s,groups,use_correction=False)[:2,:2]*factor;np.testing.assert_allclose(V,sv,rtol=1e-8,atol=1e-12)
  p=d.set_index(['firm','year']);lm=PanelOLS(p.y,p[['x','z']],entity_effects=True,time_effects=True).fit();np.testing.assert_allclose(beta,lm.params.to_numpy(),rtol=1e-9,atol=1e-11)
 else:
  A=np.column_stack([np.ones(n),X]);beta=np.linalg.lstsq(A,y,rcond=None)[0];e=y-A@beta;bread=np.linalg.inv(A.T@A);meat=(A*e[:,None]).T@(A*e[:,None]);k=A.shape[1];factor=n/(n-k);V=bread@meat@bread*factor;df=n-k;names=['Intercept','"x"','"z"'];s=sm.OLS(y,A).fit(cov_type='HC1',use_t=True);sv=s.cov_params();np.testing.assert_allclose(beta,s.params,rtol=1e-10,atol=1e-12);np.testing.assert_allclose(V,sv,rtol=1e-9,atol=1e-12)
 se=np.sqrt(np.diag(V));stat=beta/se;pval=2*t.sf(np.abs(stat),df);q=t.ppf(.975,df)
 value={'caseId':cid,'inputSHA256':hashlib.sha256(b).hexdigest(),'names':names,'estimate':beta.tolist(),'vcov':V.tolist(),'std_error':se.tolist(),'t':stat.tolist(),'p':pval.tolist(),'ci_low':(beta-q*se).tolist(),'ci_high':(beta+q*se).tolist(),'physical_count':n,'statistical_nobs':n,'df_t':int(df),'df_k':int(k),'ssc':float(factor),'clusters':{} if cluster is None else {cluster:int(G)},'maxVcovDisagreement':float(np.max(np.abs(V-sv))),'samplePhysicalPositions':list(range(2,n+2))}
 (out/(cid+'.json')).write_text(json.dumps(value,ensure_ascii=False,allow_nan=False,indent=2)+'\n');summary.append({k:value[k]for k in ['caseId','inputSHA256','estimate','df_t','df_k','ssc','clusters','maxVcovDisagreement']})
b=case_bytes('c01-describe');d=pd.read_csv(io.BytesIO(b),float_precision='round_trip');rows=list(csv.DictReader(io.StringIO(b.decode('utf-8'))));ys=[float(row['y'])for row in rows];mean=sum(ys)/len(ys);sd=(sum((v-mean)**2 for v in ys)/(len(ys)-1))**.5;np.testing.assert_allclose([mean,sd],[d.y.mean(),d.y.std(ddof=1)],rtol=1e-12,atol=1e-12)
stats={'n_rows':len(rows),'n_units':len({row['firm']for row in rows}),'n_years':len({row['year']for row in rows}),'n_missing_x':sum(not row['x'].strip()for row in rows),'mean_y':mean,'sd_y':sd};(out/'c01-describe.json').write_text(json.dumps({'caseId':'c01-describe','inputSHA256':hashlib.sha256(b).hexdigest(),'statistics':stats},indent=2)+'\n');print(json.dumps({'oracleNumeric':summary,'describe':stats},ensure_ascii=False))
