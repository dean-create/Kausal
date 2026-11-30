import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { BudgetOwner } from './budget'
import { createExperimentFactory } from './experiment'
import { parseMainSpec, specCard } from '../../apps/gateway/src/ledger'
const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex')
function fixture(v2=true){
 const base=mkdtempSync(path.resolve(import.meta.dir,'../../.cache/scorer-v2-admission-')),root=path.join(base,'source'),control=path.join(base,'control')
 mkdirSync(path.join(root,'cases/c1'),{recursive:true});mkdirSync(control)
 const files={'case.json':JSON.stringify({id:'c1',data:[]}), 'prompt.txt':'offline fixture'}
 for(const[n,b]of Object.entries(files))writeFileSync(path.join(root,'cases/c1',n),b)
 const oracle={schema:'killstata_score_v2_oracle',version:1,caseId:'c1',taskKind:'describe',estimator:'describe',requiredSections:['engineering','numerical','delivery'],expected:{engineering:[],numerical:[],necessaryDecisions:[],delivery:[]},tolerance:{rel:1e-8,abs:1e-10}}
 for(const[n,b]of Object.entries({'main.ts':'export const fixture=true','legacy.py':'print(1)','strict.py':'print(2)','oracle.json':JSON.stringify(oracle)}))writeFileSync(path.join(root,n),b)
 BudgetOwner.create(control,{ownerId:'admission-fixture',limit:1000});mkdirSync(path.join(control,'approvals'))
 const sourcePaths=['main.ts','legacy.py','strict.py','oracle.json'],pins=Object.fromEntries(sourcePaths.map(n=>[n,hash(readFileSync(path.join(root,n)))])),factory=createExperimentFactory({sourceRoot:root,controlDirectory:control,ownerId:'admission-fixture',limit:1000,sourcePaths,allowedBaseURL:'http://127.0.0.1:1/v1',now:()=>2000})
 const m:any={schema:'killstata_experiment_manifest',version:1,experimentId:'fixture-v2',batchId:'fixture-v2',provider:'deepseek',createdAt:1000,expiresAt:10000,sourcePins:pins,scorer:{path:'legacy.py',sha256:pins['legacy.py'],version:'v1'},roles:['control'],model:'synthetic',baseURL:'http://127.0.0.1:1/v1',maxRequests:1,maxInputBytes:1000,maxOutputTokens:10,reservationTokens:100,estimatedTokens:100,stopConditions:{unknownUsage:'stop',provider402:'stop',scopeViolation:'stop',caseFailure:'stop'},cases:[{id:'c1',directory:'cases/c1',reps:1,files:Object.fromEntries(Object.entries(files).map(([n,b])=>[n,hash(b)])),preset:{mainSpecCard:null,answers:[],readSpecs:{}}}]}
 if(v2)m.scorerV2={path:'strict.py',sha256:pins['strict.py'],version:'2.0.0',deliverySelection:'unique',oracles:{c1:{path:'oracle.json',sha256:pins['oracle.json'],taskKind:'describe'}}}
 const manifest=path.join(base,'manifest.json'),approval=path.join(control,'approvals/a.json'),write=()=>{writeFileSync(manifest,JSON.stringify(m));writeFileSync(approval,JSON.stringify({schema:'killstata_experiment_approval',version:1,manifestSha256:hash(readFileSync(manifest)),approvalRef:'offline human fixture',approvedAt:1500,expiresAt:9000}))};write()
 return {factory,m,manifest,approval,root,control,write}
}
test('v2验入拒错scorer/oracle/任务匹配和无定义选择，早于任何key调用',()=>{for(const mutate of [
 (m:any)=>m.scorerV2.sha256='0'.repeat(64),(m:any)=>m.scorerV2.deliverySelection='latest',(m:any)=>m.scorerV2.oracles.c1.sha256='0'.repeat(64),(m:any)=>delete m.scorerV2.oracles.c1,(m:any)=>m.scorerV2.oracles.c1.taskKind='ols_fe',(m:any)=>m.scorerV2.oracles.c2=m.scorerV2.oracles.c1,
]){const f=fixture();mutate(f.m);f.write();expect(()=>f.factory.verify(f.manifest,f.approval)).toThrow()}})
test('合法v2冻结实际oracle bytes；legacy无v2保持原runSpec',()=>{for(const v2 of [true,false]){const f=fixture(v2);f.factory.prepare(f.manifest,f.approval);const run=f.factory.openRun(f.manifest,f.approval,{caseId:'c1',role:'control',rep:1});try{const cfg=(run.runSpec as any).scorerV2;if(v2){expect(cfg).toBeDefined();expect(cfg.oracle).toEqual(f.m.scorerV2.oracles.c1);expect(Buffer.from(cfg.oracleBytes)).toEqual(readFileSync(path.join(f.root,'oracle.json')));expect(cfg.deliverySelection).toBe('unique')}else expect(cfg).toBeUndefined()}finally{run.close()}}})
test('ARCI仅验入明确的任务和AR-F估计量，错误标签在准入前拒绝',()=>{
 for(const [taskKind,estimator,valid] of [['arci','killstata.ar_f@1',true],['arci','pyfixest.feols@0.60.0',false],['arci',null,false],['iv','killstata.ar_f@1',false]] as const){
  const f=fixture(),file=path.join(f.root,'oracle.json'),value=JSON.parse(readFileSync(file,'utf8'))
  writeFileSync(file,JSON.stringify({...value,taskKind,estimator}));const sha256=hash(readFileSync(file))
  f.m.sourcePins['oracle.json']=sha256;f.m.scorerV2.oracles.c1={path:'oracle.json',sha256,taskKind};f.write()
  if(valid)expect(f.factory.verify(f.manifest,f.approval).manifest.scorerV2!.oracles.c1!.taskKind).toBe('arci')
  else expect(()=>f.factory.verify(f.manifest,f.approval)).toThrow()
 }
})
test('逐题预设的kind和questionId必须明确，拼错字段不能变成无约束规则',()=>{
 for(const extra of [{kind:'all'},{questionId:''},{questionId:42},{questionID:'q1'}]){
  const f=fixture(false);f.m.cases[0].preset.answers=[{match:'.*',answer:'不知道',...extra}];f.write()
  expect(()=>f.factory.verify(f.manifest,f.approval)).toThrow()
 }
})
test('旧预设与具名拒绝/修改预设保留原批准字节',()=>{
 const f=fixture(false),answers=[{match:'普通题',answer:'不知道'},{match:'修改',answer:'拒绝本方案',kind:'main_spec' as const,questionId:'spec'}]
 f.m.cases[0].preset.answers=answers;f.write()
 expect(f.factory.verify(f.manifest,f.approval).manifest.cases[0]!.preset.answers).toEqual(answers)
})
test('实际受管计划的完整主规格卡可预先批准，不能截为七行',()=>{
 const f=fixture(false),card=specCard(parseMainSpec({dependent:'y',explanatory:['x'],controls:[],sample:'完整公开样本',fixedEffects:[],clusterBy:[],inference:'HC1',identification:'条件相关',execution:{version:1,reads:[{name:'a',inputName:'data.csv'}],steps:[],data:'a',model:{vcov:'HC1'}}}))
 expect(card.rows.length).toBeGreaterThan(7)
 f.m.cases[0].preset.mainSpecCard=card;f.write()
 expect(f.factory.verify(f.manifest,f.approval).manifest.cases[0]!.preset.mainSpecCard).toEqual(card)
 const bad=structuredClone(card);bad.rows[0]!.label='遗漏被解释变量';f.m.cases[0].preset.mainSpecCard=bad;f.write()
 expect(()=>f.factory.verify(f.manifest,f.approval)).toThrow()
})
