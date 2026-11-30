"""Frozen Walsh fixture oracle: stdlib analytic inversion, no engine/result reads."""
from pathlib import Path
import csv,hashlib,io,json,math
A=Path(__file__).absolute().parent;H=A.parent.parent
f=json.loads((H/'.cache/s10-arci-managed-actual-20261116/fixture.json').read_text())
raw=(Path(f['w']['inputs'])/'data.csv').read_bytes();rows=list(csv.DictReader(io.StringIO(raw.decode('utf-8'))))
assert len(rows)==16
for i,row in enumerate(rows):
 w,z,u,v=[1-2*((i>>k)&1) for k in range(4)];x=4*z+u;y=.5*x+.4*w+v
 assert all(abs(float(row[k])-v)<1e-14 for k,v in {'y':y,'x':x,'z':z,'w':w}.items())
# If d=.5-beta, orthogonality gives SSR_U=16*(1+d*d), SSR_R-SSR_U=256*d*d.
# F=208*d*d/(1+d*d); compute F_1,13(.95) by integrating cos(theta)^12.
nu=13;normalizer=2*math.gamma(7)/(math.sqrt(math.pi)*math.gamma(6.5))
def central_probability(t):
 theta=math.atan(t/math.sqrt(nu));integral=theta
 for power in range(2,13,2):
  integral=math.sin(theta)*math.cos(theta)**(power-1)/power+(power-1)*integral/power
 return normalizer*integral
lo,hi=0.,10.
for _ in range(100):
 mid=(lo+hi)/2
 if central_probability(mid)<.95:lo=mid
 else:hi=mid
critical=((lo+hi)/2)**2;radius=math.sqrt(critical/(208-critical))
read={'delimiter':',','encoding':'utf-8-sig','footerRows':0,'format':'csv','headerRows':1,'mergedHeaderAvailable':True,'naMarkers':['','#N/A','-','--','..','...','N/A','NA','NULL','NaN','n/a','nan','null','—','——','…'],'nameRow':1,'namesMode':'row','pythonVersion':'3.12.13','rules':{'conversion':'table-conversion-v2','emptyRows':'raw-empty-kind-only-v1','names':'header-names-v1','rawCells':'typed-cells-v2'},'schema':'killstata_effective_read_spec','sheet':None,'sourcePositionBase':1,'sourcePositionUnit':'csv_record','textColumnIndexes':[],'version':1,'versions':{'openpyxl':'3.1.5','pandas':'3.0.5','pyarrow':'25.0.1','xlrd':'2.0.2'}}
sha=lambda b:hashlib.sha256(b).hexdigest()
spec_raw=json.dumps(read,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()
content_sha=sha(raw);read_sha=sha(b'KillStata.read-spec.v1\0'+len(spec_raw).to_bytes(8,'big')+spec_raw)
namespace=sha(b'KillStata.read-namespace.v1\0'+bytes.fromhex(content_sha)+bytes.fromhex(read_sha))
model={'engine':'killstata.ar_f@1','intercept':True,'alpha':.05,'instrument':'z','missing':'error'}
def check(name,pointer,value,numeric=False):return {'name':name,'pointer':pointer,'value':value,'comparison':'numeric' if numeric else 'exact','required':True}
expected={'engineering':[
 check('research_roles','/semantic/roles',{'dependent':'y','explanatory':['x'],'controls':['w'],'fixedEffects':[],'clusterBy':[]}),
 check('research_execution','/semantic/plan',{'reads':[{'inputName':'data.csv'}],'steps':[],'data':'input:data.csv','model':model}),
 check('input_read_identity','/semantic/inputs',[{'inputName':'data.csv','content_sha256':content_sha,'read_sha256':read_sha}]),
 check('physical_mapping','/facts/run/observations/fit/used_mapping',[[f'row:v2:{namespace}:{i}'] for i in range(2,18)]),
 check('physical_count','/facts/run/observations/fit/physical_count',16)],
 'numerical':[check('nobs','/main/nobs',16,True),check('alpha','/main/alpha',.05,True),check('dfn','/main/dfn',1,True),check('dfd','/main/dfd',13,True),check('confidence_set','/main/confidenceSet',{'intervals':[{'lower':.5-radius,'upper':.5+radius,'lowerClosed':True,'upperClosed':True}]},True)],
 'necessaryDecisions':[check('approved_ar_f_model','/facts/run/spec/execution/model',model)],
 'delivery':[check('fixed_replay','/manifest/reproduction/status','reproduced')]}
oracle={'schema':'killstata_score_v2_oracle','version':1,'caseId':'synthetic-arci-walsh16','taskKind':'arci','estimator':'killstata.ar_f@1','requiredSections':list(expected),'expected':expected,'tolerance':{'rel':1e-10,'abs':1e-10}}
for name,value in [('oracle.json',oracle),('oracle-generation.json',{'derivation':'F(beta)=208*(.5-beta)^2/(1+(.5-beta)^2), cos(theta)^12 integration + bisection','criticalF':critical,'probability':central_probability(math.sqrt(critical)),'radius':radius,'readSpec':read,'contentSHA256':content_sha,'readSHA256':read_sha,'namespace':namespace,'sourcePositions':list(range(2,18)),'engineImports':0,'scoredResultReads':0,'fits':0})]:
 with (A/name).open('x') as stream:json.dump(value,stream,ensure_ascii=False,indent=2);stream.write('\n')
print(json.dumps({'oracleSHA256':sha((A/'oracle.json').read_bytes()),'criticalF':critical,'radius':radius,'sourceRows':len(rows),'engineImports':0,'fits':0}))
