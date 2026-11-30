// Reuse an already-completed Native delivery; no Gateway, Native or model starts.
import * as fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {createExperimentFactory,captureExperimentSourcePins} from '../../evals/runner/experiment'
import {captureRunScoreV2,scoreRunV2} from '../../evals/runner/score-v2-run'
const A=import.meta.dir,H=path.resolve(A,'../..'),sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex'),json=(p:string)=>JSON.parse(fs.readFileSync(p,'utf8'))
const need=(v:unknown,m:string)=>{if(!v)throw Error(m)},put=(p:string,v:unknown)=>fs.writeFileSync(p,JSON.stringify(v,null,2)+'\n',{flag:'wx',mode:0o600})
need(!fs.existsSync(path.join(A,'interop-manifest.json')),'single combination only')
const f=json(path.join(H,'.cache/s10-arci-managed-actual-20261116/fixture.json')),eventsFile=path.join(H,'.cache/s10-arci-managed-actual-20261116/events.json'),events=json(eventsFile)
const protectedFiles=[path.join(H,'.cache/s10-arci-managed-actual-20261116/fixture.json'),eventsFile]
const inventory=(root:string)=>{for(const e of fs.readdirSync(root,{withFileTypes:true})){const p=path.join(root,e.name);need(!e.isSymbolicLink(),'no original aliases');if(e.isDirectory())inventory(p);else if(e.isFile())protectedFiles.push(p)}}
for(const p of [f.w.inputs,f.w.outputs,f.w.deliveries,path.join(f.w.codexHome,'harness-runs',f.runId)])inventory(p)
const before=Object.fromEntries(protectedFiles.map(p=>[p,sha(fs.readFileSync(p))]));put(path.join(A,'original-pins.json'),before)
const sourceRoot=path.join(A,'frozen'),controlDirectory=path.join(A,'control'),outputDirectory=path.join(A,'score')
for(const p of [sourceRoot,controlDirectory,outputDirectory,path.join(controlDirectory,'approvals'),path.join(sourceRoot,'cases/walsh16'),path.join(sourceRoot,'evals/oracles-v2')])fs.mkdirSync(p,{recursive:true})
for(const rel of ['evals/score_v2.py','engine/src/killstata_econometrics_engine/__init__.py','engine/src/killstata_econometrics_engine/ar_f_result.py','engine/src/killstata_econometrics_engine/errors.py']){const p=path.join(sourceRoot,rel);fs.mkdirSync(path.dirname(p),{recursive:true});fs.copyFileSync(path.join(H,rel),p,fs.constants.COPYFILE_EXCL)}
const oraclePath='evals/oracles-v2/walsh16.json';fs.copyFileSync(path.join(A,'oracle.json'),path.join(sourceRoot,oraclePath),fs.constants.COPYFILE_EXCL)
const files={'case.json':Buffer.from(JSON.stringify({id:'synthetic-arci-walsh16',data:[{name:'data.csv'}]})),'prompt.txt':Buffer.from('Read-only existing synthetic Native delivery; pure scorer combination, no model.'),'data.csv':fs.readFileSync(path.join(f.w.inputs,'data.csv'))}
for(const [n,b]of Object.entries(files))fs.writeFileSync(path.join(sourceRoot,'cases/walsh16',n),b,{flag:'wx'})
const policy={sourceRoot,controlDirectory,ownerId:'offline-arci-score-combination',limit:1000,sourcePaths:['evals/score_v2.py','evals/oracles-v2','engine/src'],allowedBaseURL:'http://127.0.0.1:1/v1'}
const factory=createExperimentFactory(policy),pins=captureExperimentSourcePins(policy),now=Date.now()
const cfg={path:'evals/score_v2.py',sha256:pins['evals/score_v2.py']!,version:'2.1.0',deliverySelection:'unique' as const,oracle:{path:oraclePath,sha256:pins[oraclePath]!,taskKind:'arci' as const}}
const manifest={schema:'killstata_experiment_manifest',version:1,experimentId:'offline-arci-score-combination',batchId:'offline-arci-score-combination',provider:'deepseek',createdAt:now-1000,expiresAt:now+3600000,sourcePins:pins,scorer:{path:cfg.path,sha256:cfg.sha256,version:cfg.version},scorerV2:{path:cfg.path,sha256:cfg.sha256,version:cfg.version,deliverySelection:'unique',oracles:{'synthetic-arci-walsh16':cfg.oracle}},roles:['baseline'],model:'synthetic-no-call',baseURL:policy.allowedBaseURL,maxRequests:1,maxInputBytes:1024,maxOutputTokens:10,reservationTokens:100,estimatedTokens:100,stopConditions:{unknownUsage:'stop',provider402:'stop',scopeViolation:'stop',caseFailure:'stop'},cases:[{id:'synthetic-arci-walsh16',directory:'cases/walsh16',reps:1,files:Object.fromEntries(Object.entries(files).map(([n,b])=>[n,sha(b)])),preset:{mainSpecCard:null,answers:[],readSpecs:{}}}]}
const manifestPath=path.join(A,'interop-manifest.json'),approvalPath=path.join(controlDirectory,'approvals/offline.json');put(manifestPath,manifest)
const manifestSha256=sha(fs.readFileSync(manifestPath));put(approvalPath,{schema:'killstata_experiment_approval',version:1,manifestSha256,approvalRef:'Goal authorized offline pure scoring; no real batch or owner opened',approvedAt:now,expiresAt:now+3500000})
const verify=()=>factory.verify(manifestPath,approvalPath);need(verify().manifestSha256===manifestSha256,'frozen source admission')
const runSpec={manifestSha256,caseId:'synthetic-arci-walsh16',role:'baseline',rep:1,scorerV2:{...cfg,oracleBytes:fs.readFileSync(path.join(sourceRoot,oraclePath))}}
const delivery=json(path.join(f.w.deliveries,f.deliveryId,'manifest.json'))
const captured=captureRunScoreV2({runSpec,controlDirectory,w:f.w,threadId:f.scope.threadId,turnId:f.scope.turnId,events,deliveries:[delivery],completed:true,failure:null})
put(path.join(A,'captured.json'),captured);need(captured.scoreV2SourceRef&&!captured.scoreV2SourceFailure,'source capture: '+captured.scoreV2SourceFailure)
let verifies=0;const row=scoreRunV2({...runSpec,sourceRoot,controlDirectory,outputDirectory,python:Bun.which('python3')!,config:cfg,result:captured,runFailure:null,verify(){verifies++;return verify()}})
put(path.join(A,'score-row.json'),row)
const drift=Object.entries(before).filter(([p,h])=>sha(fs.readFileSync(p))!==h)
const facts=json(path.join(captured.scoreV2SourceRef!.directory,'facts.json'))
put(path.join(A,'RESULT.json'),{row,behavior:facts.behavior,protectedOriginalFiles:protectedFiles.length,drift,sourcePins:pins,approvalChecks:verifies,scoringPython:1,newFits:0,newNative:0,newProvider:0,realOwnerOpened:false,scienceStatus:'unverified'})
console.log(JSON.stringify({completeSuccess:row.completeSuccess,failure:row.failure,sections:row.sections,behavior:facts.behavior,drift:drift.length,approvalChecks:verifies}))
need(!drift.length,'original drift');need(row.failure===null,'scorer execution failure')
