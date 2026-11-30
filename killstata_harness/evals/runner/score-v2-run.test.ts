import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { createDelivery } from "../../apps/gateway/src/delivery"
import * as repro from "../../apps/gateway/src/repro"
const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex")
const CACHE = process.env.KILLSTATA_SCORE_V2_RUN_TEST_DIR ?? path.resolve(import.meta.dir, "../..", ".cache/score-v2-run-test")
fs.mkdirSync(CACHE, { recursive: true })
const paths = (root: string) => ({ root, inputs: path.join(root,"inputs"), outputs: path.join(root,"outputs"), deliveries: path.join(root,"deliveries"), repro: path.join(root,"repro"), codexHome:path.join(root,"codex-home") })
const json = (file: string) => JSON.parse(fs.readFileSync(file,"utf8"))
async function fixture() {
  const directory = fs.mkdtempSync(path.join(CACHE,"run-")), w = paths(path.join(directory,"data/workspaces",randomUUID())), threadId=randomUUID(),turnId=randomUUID(),controlDirectory=path.join(directory,"control"),sourceRoot=path.join(directory,"source"),outputDirectory=path.join(directory,"result")
  for (const p of [...Object.values(w),controlDirectory,sourceRoot,outputDirectory]) fs.mkdirSync(p,{recursive:true})
  fs.writeFileSync(path.join(w.root,"workspace.json"),JSON.stringify({id:path.basename(w.root)}));fs.writeFileSync(path.join(w.inputs,"public.csv"),"x\n1\n2\n");fs.writeFileSync(path.join(w.outputs,"stats.json"),'{"rows":2}')
  const env = spyOn(repro,"environmentInfo").mockReturnValue({fixture:"no Python"});let delivery
  try { delivery=await createDelivery(w,threadId,{title:"描述",summary:"public synthetic",files:["stats.json"]}) } finally {env.mockRestore()}
  const oracleBytes=Buffer.from(JSON.stringify({schema:"killstata_score_v2_oracle",version:1,caseId:"c01",taskKind:"describe",estimator:null,requiredSections:["engineering","numerical","delivery"],expected:{engineering:[],numerical:[],delivery:[]},tolerance:{abs:0,rel:0}})),scorer=Buffer.from("# pinned synthetic scoring executor fixture\n")
  fs.writeFileSync(path.join(sourceRoot,"score_v2.py"),scorer)
  const scorerV2={path:"score_v2.py",sha256:hash(scorer),version:"2.0.0",deliverySelection:"unique" as const,oracle:{path:"oracle.json",sha256:hash(oracleBytes),taskKind:"describe" as const},oracleBytes}
  const runSpec={manifestSha256:hash("approved experiment"),caseId:"c01",role:"baseline",rep:1,scorerV2}
  const events:any[]=[{seq:1,type:"turn.started",threadId,turnId},{seq:2,type:"delivery.created",delivery},{seq:3,type:"turn.completed",threadId,turnId,status:"completed"}]
  return {directory,w,threadId,turnId,controlDirectory,sourceRoot,outputDirectory,runSpec,events,deliveries:[delivery],completed:true,failure:null as string|null}
}

test("captures only one current selected-thread delivery into the denied control directory",async()=>{
  expect(fs.existsSync(path.join(import.meta.dir,"score-v2-run.ts"))).toBe(true)
  const api=await import("./score-v2-run"),f=await fixture(),result=api.captureRunScoreV2(f)
  expect(result.scoreV2SourceFailure).toBeNull();expect(result.scoreV2SourceRef?.selection.deliveryId).toBe(f.deliveries[0]!.id)
  const directory=api.scoreV2RunDirectory(f.controlDirectory,f.runSpec)
  expect(result.scoreV2SourceRef?.directory).toBe(path.join(directory,"source"));expect(json(path.join(directory,"ref.json"))).toEqual(result.scoreV2SourceRef)
  expect(fs.readFileSync(path.join(directory,"oracle.json")).equals(f.runSpec.scorerV2.oracleBytes)).toBe(true)
  expect(fs.statSync(path.join(directory,"oracle.json")).mode&0o777).toBe(0o600)
  expect(fs.existsSync(path.join(f.w.root,"score-v2"))).toBe(false)
})

function reportFor(ref:any,config:any,matched=true) {
  return {schema:"killstata_score_v2",version:1,caseId:ref.selection.caseId,scorerVersion:config.version,selection:ref.selection,sourceHashes:{descriptor:ref.descriptor},scorerPins:{scorerSHA256:config.sha256,oracleSHA256:config.oracle.sha256},sections:Object.fromEntries(["engineering","numerical","delivery"].map(s=>[s,{required:true,status:matched?"matched":"unknown"}])),completeSuccess:true}
}
async function scoredFixture() {
  const api=await import("./score-v2-run"),f=await fixture(),result=api.captureRunScoreV2(f);let calls=0,verifies=0
  const exec=(python:string,args:string[],options:any)=>{calls++;expect(python).toBe("/approved/python");expect(args.slice(0,2)).toEqual(["-S","-B"]);expect(Object.keys(options.env).sort()).toEqual(["PATH","PYTHONPATH","PYTHONDONTWRITEBYTECODE"].sort());expect(options.env.PYTHONPATH).toBe(path.join(f.sourceRoot,"engine/src"));const output=args[args.indexOf("--out")+1]!;fs.writeFileSync(output,JSON.stringify(reportFor(result.scoreV2SourceRef,f.runSpec.scorerV2)),{flag:"wx"});return {status:0}}
  const args={...f,...f.runSpec,config:f.runSpec.scorerV2,python:"/approved/python",result,runFailure:null as string|null,verify(){verifies++;return {manifestSha256:f.runSpec.manifestSha256}},exec}
  return {api,f,args,result,calls:()=>calls,verifies:()=>verifies}
}
test("no v2 approval performs no capture, scorer execution or control reads",async()=>{
  const api=await import("./score-v2-run"),f=await fixture();let calls=0
  expect(api.captureRunScoreV2({...f,runSpec:{...f.runSpec,scorerV2:undefined},controlDirectory:"not-readable"})).toEqual({})
  expect(api.scoreRunV2({...f,...f.runSpec,config:undefined,result:{},runFailure:null,python:"unused",verify(){calls++;throw Error("not authorized")},exec(){calls++;return {status:0}}})).toBeNull();expect(calls).toBe(0)
})
for(const [name,edit] of [
  ["incomplete run",(f:any)=>{f.completed=false}], ["failed run",(f:any)=>{f.failure="timeout"}],
  ["zero delivery",(f:any)=>{f.events=f.events.filter((e:any)=>e.type!=="delivery.created")}],
  ["multiple delivery events",(f:any)=>{f.events.splice(2,0,{...f.events[1],seq:2})}],
  ["multiple state deliveries",(f:any)=>{f.deliveries.push({...f.deliveries[0],id:randomUUID()})}],
  ["wrong thread",(f:any)=>{f.threadId=randomUUID()}], ["wrong state locator",(f:any)=>{f.deliveries=[{...f.deliveries[0],id:randomUUID()}]}],
  ["noncompleted status",(f:any)=>{f.events[2].status="interrupted"}], ["old delivery event",(f:any)=>{f.events[1].seq=0}],
  ["escaping delivery locator",(f:any)=>{f.deliveries[0].id="../outside";f.events[1].delivery.id="../outside"}],
  ["bad oracle SHA",(f:any)=>{f.runSpec.scorerV2.oracleBytes=Buffer.from("changed")}]
] as const) test(`refuses ${name} without publishing a trusted ref`,async()=>{
  const api=await import("./score-v2-run"),f=await fixture();edit(f);const result=api.captureRunScoreV2(f)
  expect(result.scoreV2SourceRef).toBeNull();expect(result.scoreV2SourceFailure).toBeTruthy();expect(fs.existsSync(path.join(api.scoreV2RunDirectory(f.controlDirectory,f.runSpec),"ref.json"))).toBe(false)
})
test("a repeated capture preserves the original ref and oracle bytes",async()=>{
  const api=await import("./score-v2-run"),f=await fixture();api.captureRunScoreV2(f);const directory=api.scoreV2RunDirectory(f.controlDirectory,f.runSpec),ref=fs.readFileSync(path.join(directory,"ref.json")),oracle=fs.readFileSync(path.join(directory,"oracle.json"))
  expect(api.captureRunScoreV2(f).scoreV2SourceFailure).toBe("source_exists");expect(fs.readFileSync(path.join(directory,"ref.json")).equals(ref)).toBe(true);expect(fs.readFileSync(path.join(directory,"oracle.json")).equals(oracle)).toBe(true)
})
test("scores pinned control ref/oracle with clean stdlib flags and verifies approval both sides",async()=>{
  const t=await scoredFixture(),row=t.api.scoreRunV2(t.args)
  expect(row.completeSuccess).toBe(true);expect(row.failure).toBeNull();expect(row.sections.delivery.status).toBe("matched");expect(t.calls()).toBe(1);expect(t.verifies()).toBe(2)
})
for(const [name,edit] of [
  ["source ref from another run",(t:any)=>{t.args.result.scoreV2SourceRef={...t.result.scoreV2SourceRef,directory:t.f.w.outputs}}],
  ["changed frozen oracle",(t:any)=>{const p=t.api.scoreV2RunDirectory(t.f.controlDirectory,t.f.runSpec);fs.writeFileSync(path.join(p,"oracle.json"),"changed")}],
  ["changed scorer source",(t:any)=>{fs.writeFileSync(path.join(t.f.sourceRoot,"score_v2.py"),"changed")}],
  ["stale approval",(t:any)=>{t.args.verify=()=>({manifestSha256:hash("other manifest")})}],
  ["missing source",(t:any)=>{t.args.result={}}], ["runner failure",(t:any)=>{t.args.runFailure="timeout"}],
  ["existing score evidence",(t:any)=>{fs.writeFileSync(path.join(t.f.outputDirectory,"score-v2.json"),"first-pass") }],
  ["escaping scorer",(t:any)=>{t.args.config={...t.args.config,path:"../score.py"}}]
] as const) test(`rejects ${name} before scorer execution`,async()=>{
  const t=await scoredFixture();edit(t);const row=t.api.scoreRunV2(t.args);expect(row.completeSuccess).toBe(false);expect(row.failure).toBeTruthy();expect(t.calls()).toBe(0)
  if(name==="existing score evidence")expect(fs.readFileSync(path.join(t.f.outputDirectory,"score-v2.json"),"utf8")).toBe("first-pass")
})
test("post-execution approval mutation or an unknown section cannot become strict success",async()=>{
  const changed=await scoredFixture();let n=0;changed.args.verify=()=>({manifestSha256:++n===1?changed.f.runSpec.manifestSha256:hash("mutated after execution")})
  expect(changed.api.scoreRunV2(changed.args).completeSuccess).toBe(false);expect(changed.calls()).toBe(1)
  const unknown=await scoredFixture();unknown.args.exec=(_python,args)=>{const p=args[args.indexOf("--out")+1]!;fs.writeFileSync(p,JSON.stringify(reportFor(unknown.result.scoreV2SourceRef,unknown.f.runSpec.scorerV2,false)),{flag:"wx"});return {status:0}}
  const row=unknown.api.scoreRunV2(unknown.args);expect(row.completeSuccess).toBe(false);expect(row.sections.numerical.status).toBe("unknown")
})

test("ARCI strict success requires an observed necessaryDecisions section",async()=>{
  for(const decision of [null,"unknown","matched"] as const){
    const t=await scoredFixture(),directory=t.api.scoreV2RunDirectory(t.f.controlDirectory,t.f.runSpec)
    // 仅测试runner的report门禁，source的实际私有来源另由真实夹具组合检查。
    const ref=structuredClone(t.result.scoreV2SourceRef!);ref.selection.taskKind="arci" as any
    fs.writeFileSync(path.join(directory,"ref.json"),JSON.stringify(ref));t.args.result={scoreV2SourceRef:ref,scoreV2SourceFailure:null}
    const config={...t.f.runSpec.scorerV2,oracle:{...t.f.runSpec.scorerV2.oracle,taskKind:"arci" as const}}
    t.args.config=config as any;t.args.exec=(_python,args)=>{
      const report=reportFor(ref,config) as any
      if(decision!==null)report.sections.necessaryDecisions={required:true,status:decision}
      fs.writeFileSync(args[args.indexOf("--out")+1]!,JSON.stringify(report),{flag:"wx"});return {status:0}
    }
    expect(t.api.scoreRunV2(t.args).completeSuccess).toBe(decision==="matched")
  }
})

test("clones actual public Native frozen completion and derives partial behavior from its observed delivery turn",async()=>{
  const input=process.env.KILLSTATA_SCORE_V2_SOURCE_TEST_FIXTURE,eventsPath=process.env.KILLSTATA_SCORE_V2_RUN_TEST_EVENTS
  expect(input,"supply the existing public synthetic completed fixture").toBeTruthy();expect(eventsPath,"supply its protected Gateway events").toBeTruthy()
  const source=json(input!),directory=fs.mkdtempSync(path.join(CACHE,"native-copy-")),root=path.join(directory,path.basename(source.w.root)),w=paths(root)
  fs.cpSync(source.w.root,root,{recursive:true,errorOnExist:true,force:false})
  const transform=(v:any):any=>Array.isArray(v)?v.map(transform):v&&typeof v==="object"?Object.fromEntries(Object.entries(v).map(([k,value])=>[k,k==="workspaceRoot"&&value===source.w.root?root:transform(value)])):v
  const rebind=(d:string)=>{for(const item of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,item.name);if(item.isDirectory())rebind(p);else if(item.isFile()&&p.endsWith(".json")){const raw=fs.readFileSync(p,"utf8");if(raw.includes(source.w.root)){const original=JSON.parse(raw),value=transform(original);if(JSON.stringify(value)!==JSON.stringify(original)){fs.chmodSync(p,fs.statSync(p).mode|0o200);fs.writeFileSync(p,JSON.stringify(value)+"\n")}}}}}
  rebind(path.join(root,"inputs/.ks-managed"));rebind(path.join(root,"codex-home/harness-runs"))
  const api=await import("./score-v2-run"),f=await fixture(),events=json(eventsPath!),end=[...events].reverse().find((e:any)=>e.type==="turn.completed"&&e.threadId===source.threadId),delivery=json(path.join(w.deliveries,source.deliveryId,"manifest.json")),oracleBytes=Buffer.from(JSON.stringify({...JSON.parse(f.runSpec.scorerV2.oracleBytes.toString()),taskKind:"ols_fe"}))
  const runSpec={...f.runSpec,scorerV2:{...f.runSpec.scorerV2,oracle:{...f.runSpec.scorerV2.oracle,taskKind:"ols_fe" as const,sha256:hash(oracleBytes)},oracleBytes}}
  const result=api.captureRunScoreV2({...f,w,threadId:source.threadId,turnId:end.turnId,events,deliveries:[delivery],runSpec})
  expect(result.scoreV2SourceFailure).toBeNull();const facts=json(path.join(result.scoreV2SourceRef!.directory,"facts.json"))
  expect(facts.run.observations.fit.physical_count).toBe(48);expect(facts.managed.checks.every((c:any)=>c.status==="matched")).toBe(true);expect(facts.behavior.coverage).toBe("partial");expect(facts.behavior.firstManagedExecutionSeq).toBeNull()
})

test("actual run-all keeps legacy stops and uses strict success only for approved v2 batches",async()=>{
  const cp=await import("node:child_process"),api=await import("./score-v2-run")
  for(const v2 of [false,true]) {
    const f=await fixture(),captured=api.captureRunScoreV2(f),outer=path.join(f.directory,"batch"),modulePath=path.join(f.directory,"instrumented-run-all.ts"),runnerRoot=path.resolve(import.meta.dir,"../..")
    const source=fs.readFileSync(path.join(import.meta.dir,"run-all.ts"),"utf8").replace('const root = path.resolve(import.meta.dir, "../..")',`const root = ${JSON.stringify(runnerRoot)}`)
      .replaceAll('"./scan"',JSON.stringify(path.join(import.meta.dir,"scan"))).replaceAll('"./controlled-trial"',JSON.stringify(path.join(import.meta.dir,"controlled-trial"))).replaceAll('"./experiment"',JSON.stringify(path.join(import.meta.dir,"experiment"))).replaceAll('"./experiment-cli"',JSON.stringify(path.join(import.meta.dir,"experiment-cli"))).replaceAll('"./promotion-evidence"',JSON.stringify(path.join(import.meta.dir,"promotion-evidence"))).replaceAll('"../../packages/model-adapter/src/accounting"',JSON.stringify(path.join(runnerRoot,"packages/model-adapter/src/accounting")))
    fs.writeFileSync(modulePath,source)
    const manifest={experimentId:"offline-run-all",batchId:"offline-run-all",provider:"deepseek",model:"DeepSeek-synthetic",baseURL:"http://127.0.0.1:1/v1",cases:[{id:"c01",directory:"unused",reps:1}],roles:["baseline"],scorer:{path:"old-score.py",sha256:hash("old"),version:"legacy"},...(v2?{scorerV2:{...f.runSpec.scorerV2,oracles:{c01:f.runSpec.scorerV2.oracle}}}:{})}
    const code=`import {mock,spyOn} from 'bun:test';import * as cp from 'node:child_process';import * as fs from 'node:fs';let spawns=[],keys=0;const root=${JSON.stringify(f.sourceRoot)},out=${JSON.stringify(outer)},manifest=${JSON.stringify(manifest)},manifestSha256=${JSON.stringify(f.runSpec.manifestSha256)},captured=${JSON.stringify(captured)};
process.env=new Proxy(process.env,{get(t,k){if(k==='DEEPSEEK_API_KEY'||k==='SCNET_API_KEY'){keys++;throw Error('KEY')}return t[k]}});
const {experimentRunId}=await import(${JSON.stringify(path.join(import.meta.dir,"experiment.ts"))});const budget={blocked:false,outstandingReservation:0,requests:[{batchId:manifest.batchId,experimentId:manifest.experimentId+':'+experimentRunId(manifestSha256,{caseId:'c01',rep:1,role:'baseline'}).slice(0,16),role:'baseline',status:'completed',settlement:{usage:{totalTokens:2}}}]};
const fake=(bin,args)=>{spawns.push({bin,args});if(bin===process.execPath){const d=args[args.indexOf('--out')+1];fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+'/result.json',JSON.stringify({...captured,failure:null,elapsedS:1,budget,experiment:{manifestSha256}}));return {status:0}}if(args[0]==='-I'){fs.writeFileSync(args[3]+'/score.json',JSON.stringify({pass_all_auto:false}));return {status:0}}if(args[0]==='-S'){fs.writeFileSync(args[args.indexOf('--out')+1],${JSON.stringify(JSON.stringify(reportFor(captured.scoreV2SourceRef,f.runSpec.scorerV2)))},{flag:'wx'});return {status:0}}throw Error('unexpected executable')};spyOn(cp,'spawnSync').mockImplementation(fake);
mock.module(${JSON.stringify(path.join(import.meta.dir,"experiment-cli.ts"))},()=>({parseExperimentCLI(){return {factory:{prepare(){return {manifest,manifestSha256}},verify(){return {manifest,manifestSha256}},budgetSnapshot(){return budget}},manifestPath:'pinned-manifest',approvalPath:'pinned-approval',outputDirectory:out,controlDirectory:${JSON.stringify(f.controlDirectory)},sourceRoot:root,scanLiterals:[]}},createExperimentOutputDirectory(p){fs.mkdirSync(p);return p}}));const runner=await import(${JSON.stringify(modulePath)});const batch=await runner.runApprovedExperiment((await import(${JSON.stringify(path.join(import.meta.dir,"experiment-cli.ts"))})).parseExperimentCLI([],"all"));const exit=batch.stopped?1:0;process.exitCode=0;console.log(JSON.stringify({exit,keys,spawns,legacy:JSON.parse(fs.readFileSync(out+'/summary.json','utf8')),strict:fs.existsSync(out+'/summary-v2.json')?JSON.parse(fs.readFileSync(out+'/summary-v2.json','utf8')):null}));`
    const child=cp.spawnSync(process.execPath,["--no-env-file","-e",code],{cwd:runnerRoot,env:{PATH:process.env.PATH},encoding:"utf8",timeout:10000})
    expect(child.status,child.stderr).toBe(0);const observed=JSON.parse(child.stdout.trim().split("\n").at(-1)!)
    expect(observed.keys).toBe(0);expect(observed.legacy[0].pass_all_auto).toBe(false);expect(observed.exit).toBe(v2?0:1)
    if(v2){expect(observed.strict[0].completeSuccess).toBe(true);expect(observed.spawns).toHaveLength(3)}else{expect(observed.strict).toBeNull();expect(observed.spawns).toHaveLength(2)}
  }
})
