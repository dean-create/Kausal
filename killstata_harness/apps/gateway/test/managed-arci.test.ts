// Real filesystem/approval/preview/receipt boundaries; the executor is a finite protocol fixture, not Python acceptance.
import { afterEach, expect, mock, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import { createWorkspace, workspacePaths } from "../src/workspaces"
import { captureThreadInstructions } from "../src/codex-home"
import { bindThreadInstructions } from "../src/instruction-snapshots"
import { confirmMainSpec, parseMainSpec } from "../src/ledger"
import { prepareDataChangePreview } from "../src/data-changes"
import { runManagedExecution, readCompletedManagedRun } from "../src/managed-run"
import { assessManagedDelivery, hasManagedEstimationResults } from "../src/managed-delivery"
import { reproduceManaged } from "../src/managed-repro"

const ROOT = path.resolve(import.meta.dir, "../../.."), oldData = process.env.KILLSTATA_DATA_DIR, oldEngine = paths.engine
afterEach(() => { mock.restore(); paths.engine = oldEngine; if (oldData === undefined) delete process.env.KILLSTATA_DATA_DIR; else process.env.KILLSTATA_DATA_DIR = oldData })
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v !== null && typeof v === "object" ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
const document = (value: any) => Buffer.from(JSON.stringify(value) + "\n")
const frame = (raw: Buffer) => { const length = Buffer.alloc(8); length.writeBigUInt64BE(BigInt(raw.length)); return Buffer.concat([length, raw]) }
function fingerprint(mapping: (string | null)[][], components: any[]) {
  const missing = components.map(() => 0), rows = mapping.map(row => Buffer.concat(row.map((id, i) => {
    if(id===null){missing[i]++;return frame(Buffer.from("n"))}
    return frame(Buffer.concat([Buffer.from("s"),frame(Buffer.from(id))]))
  })))
  const identity = { schema: "killstata_lineage_fingerprint", version: 1, components }, header = frame(Buffer.from(canonical({ ...identity, physical_count: rows.length })))
  const digest = (domain: string, values: Buffer[]) => sha(Buffer.concat([Buffer.from(domain + "\0"), header, ...values.map(frame)]))
  return { ...identity, physical_count: rows.length, missing_counts: missing, ordered_hash: digest("KillStata.lineage.ordered.v1", rows), set_hash: digest("KillStata.lineage.set.v1", [...rows].sort(Buffer.compare)), row_ids: rows.map(row => "lineage:v1:" + sha(Buffer.concat([Buffer.from("KillStata.lineage.row.v1\0"), frame(Buffer.from(canonical(identity))), frame(row)]))) }
}
function vectors() { const w = [-1,-1,-1,-1,1,1,1,1], z = [-1,-1,1,1,-1,-1,1,1], u = [-1,1,-1,1,-1,1,-1,1], x = z.map((v,i) => 2*v+u[i]!); return { y: x.map((v,i) => .5*v+w[i]!*z[i]!+.25*u[i]!), x, z, w } }
function readyPreview(run: any, input: any) {
  const values = vectors(), n = values.y.length, versions = { pandas: "fixture-pandas", numpy: "fixture-numpy" }
  const effective = { schema: "killstata_effective_read_spec", version: 1, format: "csv", sheet: null, headerRows: 1, nameRow: 1, namesMode: "last", footerRows: 0, sourcePositionBase: 1, versions }
  const readSha256 = sha(Buffer.concat([Buffer.from("KillStata.read-spec.v1\0"), frame(Buffer.from(canonical(effective)))])), namespace = sha(Buffer.concat([Buffer.from("KillStata.read-namespace.v1\0"), Buffer.from(input.sha256,"hex"), Buffer.from(readSha256,"hex")]))
  const sourcePositions = Array.from({length:n},(_,i)=>i+2), column = "__ks_managed_row_a", components = [{ column, source_ref: "a", namespace }], mapping = sourcePositions.map(p=>[`row:v2:${namespace}:${p}`]), lineage = fingerprint(mapping, components)
  const state = { proof: { schema: "killstata_frame_proof", version: 1, rows: n, columns: [...Object.keys(values).map(name=>({name,dtype:"float64"})),{name:column,dtype:"string"}], contentHash: sha("trusted fixture matrix"), lineage }, mapping,
    statistics: { scope: "full_frame", rows:n, columns: Object.entries(values).map(([name,column],index)=> { const counts = new Map<number,number>(); for(const value of column)counts.set(value,(counts.get(value)??0)+1); return { index,name,pandasDtype:"float64",logicalType:"numeric",observed:n,missing:0,nonFinite:0,uniqueNonMissing:counts.size,constant:counts.size===1,leadingZeroRetainedCount:0,numeric:{n,arithmetic:"float64",min:Math.min(...column),q25:null,median:null,q75:null,max:Math.max(...column),mean:column.reduce((a,b)=>a+b,0)/n,std:null},topValues:[...counts].sort((a,b)=>b[1]-a[1]).slice(0,5).map(([value,count])=>({type:"number",value,truncated:false,count})) } }),keys:[],duplicateRows:0,duplicateExcessRows:0,units:{status:"unknown",count:null,keys:null} } }
  const receipt = { source: "data.csv", sha256: input.sha256, confirmedByUser:false,fromCache:false, rows:n, cols:4, sourcePositions, ...Object.fromEntries(["format","sheet","headerRows","nameRow","namesMode","footerRows"].map(key=>[key,(effective as any)[key]])),versions,effectiveReadSpec:effective,rowIdentity:{version:2,column,namespace,readSha256,evidence:"declared"} }
  return { schema:"killstata_data_change_preview",version:1,status:"ready",algorithmVersion:1,plan:run.spec.execution,planHash:sha(canonical(run.spec.execution)),implementation:{algorithm:"managed_data_preview",algorithmVersion:1,...versions},reads:[{name:"a",inputName:"data.csv",receipt,state}],steps:[],final:state,error:null }
}
export async function fixture(realExec?: Parameters<typeof runManagedExecution>[3]) {
  fs.mkdirSync(path.join(ROOT,".cache"),{recursive:true}); const data = fs.mkdtempSync(path.join(ROOT,".cache/arci-managed-")); process.env.KILLSTATA_DATA_DIR=data
  const engine = path.join(data,"engine"); fs.mkdirSync(path.join(engine,"src/killstata_econometrics_engine"),{recursive:true}); fs.writeFileSync(path.join(engine,"pyproject.toml"),"[project]\nname='finite-arci-transport-fixture'\n"); fs.writeFileSync(path.join(engine,"requirements.lock"),"# no scientific execution in this fixture\n"); fs.writeFileSync(path.join(engine,"src/killstata_econometrics_engine/managed_execution.py"),"# protocol executor fixture, never executed\n"); paths.engine=realExec ? oldEngine : engine
  const w = workspacePaths(createWorkspace("ARCI协议夹具").id), threadId=randomUUID(); bindThreadInstructions(w,threadId,captureThreadInstructions(w))
  const values=vectors(), csv="y,x,z,w\n"+values.y.map((_,i)=>[values.y[i],values.x[i],values.z[i],values.w[i]].join(",")).join("\n")+"\n"; fs.writeFileSync(path.join(w.inputs,"data.csv"),csv)
  const spec=parseMainSpec({dependent:"y",explanatory:["x"],controls:["w"],sample:"合成全部8行",fixedEffects:[],clusterBy:[],inference:"同方差经典AR-F完整95%集合",identification:"仅工程夹具",execution:{version:1,reads:[{name:"a",inputName:"data.csv"}],steps:[],data:"a",model:{engine:"killstata.ar_f@1",intercept:true,alpha:.05,instrument:"z",missing:"error"}}})
  const scope={threadId,turnId:randomUUID(),mode:"default" as const,modeDeveloperInstructionsSHA256:sha("actual default turn"),isCurrent:()=>true}
  const preview=await prepareDataChangePreview(w,spec,scope,realExec ?? (async command=> { const manifest=command[command.indexOf("--manifest")+1]!,output=command[command.indexOf("--output")+1]!,run=JSON.parse(fs.readFileSync(manifest,"utf8")),prepared=JSON.parse(fs.readFileSync(path.join(path.dirname(manifest),"manifest.json"),"utf8")); const p=readyPreview(run,prepared.inputs[0]); fs.mkdirSync(output,{recursive:true}); fs.writeFileSync(path.join(output,"preview.observed.json"),document({schema:"killstata_managed_preview_observations",version:1,...Object.fromEntries(["workspaceId","threadId","turnId","preparedRunId","codeSHA256"].map(k=>[k,run[k]])),preview:p})); return {exitCode:0,timedOut:false,stdout:"finite trusted preview fixture",stderr:""} }))
  const decision=confirmMainSpec(w,threadId,"user-approved",spec,preview.binding)
  const execute = (edit?: (context: {run:any;observed:any;numeric:any;setRaw:(s:string)=>void;output:string})=>void) => async (command:string[]) => {
    const manifest=command[command.indexOf("--manifest")+1]!,output=command[command.indexOf("--output")+1]!,run=JSON.parse(fs.readFileSync(manifest,"utf8")),expectedRaw=fs.readFileSync(path.join(path.dirname(manifest),"expected-preview.json")),p=JSON.parse(expectedRaw.toString()).preview,previewRaw=document(p)
    const numeric:any={schema:"killstata_ar_f_result",version:1,nobs:8,alpha:.05,dfn:1,dfd:5,confidenceSet:{intervals:[{lower:-1,upper:2,lowerClosed:true,upperClosed:true}]}}
    const roles={dependent:run.spec.dependent,endogenous:run.spec.explanatory[0],instrument:run.spec.execution.model.instrument,control:run.spec.controls[0]},header={roles,rows:8,columns:Object.values(roles),dtype:"float64-le"},bytes=Buffer.alloc(8*4*8); let offset=0; for(let i=0;i<8;i++)for(const name of Object.values(roles)){bytes.writeDoubleLE((values as any)[name][i],offset);offset+=8}
    const fit={schema:"killstata_managed_ar_f_observations",version:1,entrypoint:"fit_managed_ar_f",roles,parameters:{alpha:.05,intercept:true,homoskedastic:true,missing:"error"},input:structuredClone(p.final.proof.lineage),expected:structuredClone(p.final.proof.lineage),actual:structuredClone(p.final.proof.lineage),input_mapping:structuredClone(p.final.mapping),used_mapping:structuredClone(p.final.mapping),used_positions:Array.from({length:8},(_,i)=>i),dropped_positions:[],physical_count:8,matrix_sha256:sha(Buffer.concat([Buffer.from("KillStata.ar-f-matrix.v1\0"),frame(Buffer.from(canonical(header))),bytes])),result:numeric}
    const observed:any={schema:"killstata_managed_execution_observations",version:3,resultKind:"arci",...Object.fromEntries(["workspaceId","threadId","turnId","runId","specId","specRevision","codeSHA256"].map(k=>[k,run[k]])),reads:p.reads.map(({state,...read}:any)=>read),steps:[],fit,result:null,preview:{path:"data.preview.observed.json",sha256:sha(previewRaw),bytes:previewRaw.length},environment:{python:"fixture-python",numpy:"fixture-numpy",pandas:"fixture-pandas",scipy:"fixture-scipy"}}
    let raw:string|undefined; edit?.({run,observed,numeric,setRaw:s=>{raw=s},output}); const result=raw===undefined?document(numeric):Buffer.from(raw); observed.result={path:"model.result.json",sha256:sha(result),bytes:result.length}
    fs.mkdirSync(output,{recursive:true}); fs.writeFileSync(path.join(output,"model.result.json"),result); fs.writeFileSync(path.join(output,"model.result.csv"),"lower,upper,lowerClosed,upperClosed\n-1.0,2.0,true,true\n"); fs.writeFileSync(path.join(output,"run.observed.json"),document(observed)); fs.writeFileSync(path.join(output,"data.preview.observed.json"),previewRaw)
    return {exitCode:0,timedOut:false,stdout:"finite trusted execution fixture",stderr:""}
  }
  return {w,spec,scope,preview,decision,execute}
}
async function completed() { const f=await fixture(), run=await runManagedExecution(f.w,f.scope,f.decision.id,f.execute()); const receipt=readCompletedManagedRun(f.w,run.runId)!; return {...f,run,receipt} }
function frozen(f:Awaited<ReturnType<typeof completed>>) { const root=path.join(f.w.repro,"frozen"); fs.mkdirSync(root); for(const a of f.receipt.artifacts){const file=path.join(root,a.path);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,fs.readFileSync(path.join(f.w.outputs,a.path)))};return root }

test("ARCI原批准/真实FS/v3四产物与cold read，不伪造coefficient字段", async()=>{
  const f=await completed(); expect(f.receipt).toMatchObject({version:3,resultKind:"arci",status:"completed",spec:f.spec}); expect(f.receipt.artifacts.map(a=>path.basename(a.path))).toEqual(["model.result.json","model.result.csv","run.observed.json","data.preview.observed.json"])
  const execution=JSON.parse(fs.readFileSync(path.join(f.w.inputs,".ks-managed",f.run.runId,"execution.json"),"utf8"));expect(execution).toMatchObject({version:3,resultKind:"arci"});expect(f.run.physicalCount).toBe(8);expect(f.run.statisticalNobs).toBe(8)
  expect(f.receipt.resultRecord).not.toHaveProperty("coefficients");expect(f.receipt.observations.fit.used_positions).toEqual([0,1,2,3,4,5,6,7]);expect(readCompletedManagedRun(f.w,f.run.runId)).toEqual(f.receipt)
}, 30000)
// 10种变异各跑一次真实fixture（10次Python拟合），实测约5.7秒；60秒为如实时限，不改断言。
test("同N换行/读法/role/params/df/拓扑/字面量和环境伪造均不发布private completed", async()=>{
  for(const kind of ["mapping","read","roles","params","df","topology","integer","environment","authority","version"]){const f=await fixture();await expect(runManagedExecution(f.w,f.scope,f.decision.id,f.execute(({observed,numeric,setRaw})=>{
    if(kind==="mapping"){observed.fit.used_mapping.reverse();observed.fit.actual=fingerprint(observed.fit.used_mapping,observed.fit.actual.components);observed.fit.expected=observed.fit.actual}
    if(kind==="read")observed.reads[0].receipt.effectiveReadSpec.namesMode="changed";if(kind==="roles")observed.fit.roles.instrument="w";if(kind==="params")observed.fit.parameters.alpha=.1
    if(kind==="df")numeric.dfd=6;if(kind==="topology")numeric.confidenceSet.intervals=[{lower:2,upper:-1,lowerClosed:true,upperClosed:true}]
    if(kind==="integer")setRaw(JSON.stringify(numeric).replace('"lower":-1','"lower":9007199254740993').replace('"upper":2','"upper":9007199254740992'))
    if(kind==="environment")observed.environment.known=true;if(kind==="authority")observed.fit.known=true;if(kind==="version")observed.version=2
  }))).rejects.toThrow();expect(fs.readdirSync(path.join(f.w.codexHome,"harness-runs")).filter(id=>fs.existsSync(path.join(f.w.codexHome,"harness-runs",id,"completed.json")))).toEqual([])}
},60000)
test("Plan/取消/错thread/旧批准保持零执行或无完成记录", async()=>{
  const f=await fixture();let calls=0;const never=async()=>{calls++;throw Error("should not execute")}
  for(const scope of [{...f.scope,mode:"plan" as const},{...f.scope,isCurrent:()=>false},{...f.scope,threadId:randomUUID()}])await expect(runManagedExecution(f.w,scope,f.decision.id,never)).rejects.toThrow();expect(calls).toBe(0)
  let current=true;await expect(runManagedExecution(f.w,{...f.scope,isCurrent:()=>current},f.decision.id,async(...a)=>{const r=await f.execute()(a[0]);current=false;return r})).rejects.toThrow()
}, 30_000)
test("cold private原blob/指令与user绑定不能由公开v3或正确nobs替代", async()=>{
  const f=await completed(),privateDir=path.join(f.w.codexHome,"harness-runs",f.run.runId),file=path.join(privateDir,"completed.json"),original=fs.readFileSync(file)
  for(const mutate of [(r:any)=>{r.resultKind="coefficient"},(r:any)=>{r.executionBinding.baseInstructionsSHA256="0".repeat(64)},(r:any)=>{r.observations.fit.matrix_sha256="0"},(r:any)=>{r.observations.fit.used_positions=[1,0,2,3,4,5,6,7]}]){const r=JSON.parse(original.toString());mutate(r);fs.writeFileSync(file,document(r));expect(()=>readCompletedManagedRun(f.w,f.run.runId)).toThrow();fs.writeFileSync(file,original)}
  const blob=path.join(privateDir,"result.json"),saved=fs.readFileSync(blob);fs.renameSync(blob,blob+".saved");expect(()=>readCompletedManagedRun(f.w,f.run.runId)).toThrow();fs.renameSync(blob+".saved",blob);expect(fs.readFileSync(blob)).toEqual(saved)
}, 30_000)
test("D3识别ARCI且必须显式双locator；正确private v3全matched，公开结果不补来源", async()=>{
  const f=await completed(),root=frozen(f),main=f.receipt.result.path;expect(hasManagedEstimationResults(root,[main])).toBe(true)
  for(const selector of [undefined,{mainResult:main},{runId:f.run.runId}])expect(assessManagedDelivery(f.w,root,f.scope.threadId,[main],selector).checks.some(c=>c.status!=="matched")).toBe(true)
  const selection={runId:f.run.runId,mainResult:main};expect(assessManagedDelivery(f.w,root,f.scope.threadId,[main],selection).checks.every(c=>c.status==="matched")).toBe(true)
  expect(assessManagedDelivery(f.w,root,randomUUID(),[main],selection).checks.some(c=>c.status!=="matched")).toBe(true)
  const ledgerFile=path.join(f.w.root,"ledger",f.scope.threadId+".json"),ledgerRaw=fs.readFileSync(ledgerFile),ledger=JSON.parse(ledgerRaw.toString());ledger.push({...ledger.at(-1),id:"f".repeat(16),at:Date.now()+1,spec:{...f.spec,inference:"后续新规格"}});fs.writeFileSync(ledgerFile,document(ledger));expect(assessManagedDelivery(f.w,root,f.scope.threadId,[main],selection).checks.some(c=>c.status!=="matched")).toBe(true);fs.writeFileSync(ledgerFile,ledgerRaw)
  const completedFile=path.join(f.w.codexHome,"harness-runs",f.run.runId,"completed.json");fs.renameSync(completedFile,completedFile+".saved");expect(assessManagedDelivery(f.w,root,f.scope.threadId,[main],selection).checks.some(c=>c.status!=="matched")).toBe(true)
}, 30_000)
test("clone固定v3原code/input/expected-preview与四产物；缺失任一产物或取消均拒", async()=>{
  const f=await completed(),selected=[{path:f.receipt.result.path,sha256:f.receipt.result.sha256,size:f.receipt.result.bytes,role:"result" as const}],before=fs.readFileSync(path.join(f.w.inputs,"data.csv"))
  for(const missing of [null,"model.result.csv","run.observed.json","data.preview.observed.json","changed-csv"]){const value=await reproduceManaged(f.w,randomUUID(),f.run.runId,selected,async command=>{
    const manifest=command[command.indexOf("--manifest")+1]!,out=command[command.indexOf("--output")+1]!;expect(JSON.parse(fs.readFileSync(manifest,"utf8"))).toMatchObject({version:3,resultKind:"arci"});expect(fs.readFileSync(path.join(path.dirname(manifest),"expected-preview.json"))).toEqual(fs.readFileSync(path.join(f.w.inputs,".ks-managed",f.run.runId,"expected-preview.json")))
    fs.mkdirSync(out,{recursive:true});for(const asset of f.receipt.artifacts)if(path.basename(asset.path)!==missing)fs.writeFileSync(path.join(out,path.basename(asset.path)),fs.readFileSync(path.join(f.w.outputs,asset.path)));if(missing==="changed-csv"){const csv=path.join(out,"model.result.csv"),raw=fs.readFileSync(csv);raw[0]^=1;fs.writeFileSync(csv,raw)}return {exitCode:0,timedOut:false,stdout:"fixture clone",stderr:""}
  });expect(value.status==="reproduced").toBe(missing===null)}expect(fs.readFileSync(path.join(f.w.inputs,"data.csv"))).toEqual(before)
}, 30_000)

test("旧Feols v2固定字节仍可cold读回和新执行替身，v1历史记录仍可读",async()=>{
  // Existing public synthetic receipt only; do not rerun its Python/Feols baseline.
  const index=path.join(paths.harnessRoot,".cache/policy-fixture-migration-20261115/managed-frozen-FIteRJ/index.json")
  const original=fs.existsSync(index) ? JSON.parse(fs.readFileSync(index,"utf8")) : await (await import("./fixtures/policy-v2")).policyManagedFixture()
  const base=fs.mkdtempSync(path.join(ROOT,".cache/legacy-managed-")),root=path.join(base,path.basename(original.w.root));fs.cpSync(original.w.root,root,{recursive:true,preserveTimestamps:true})
  const w=Object.fromEntries(Object.entries(original.w).map(([key,value])=>[key,(value as string).replace(original.w.root,root)])) as ReturnType<typeof workspacePaths>
  function rebase(directory:string){for(const name of fs.readdirSync(directory)){const file=path.join(directory,name),stat=fs.lstatSync(file);if(stat.isDirectory())rebase(file);else if(name.endsWith(".json")){const v=JSON.parse(fs.readFileSync(file,"utf8"));let changed=false;const visit=(x:any)=>{if(x&&typeof x==="object")for(const k of Object.keys(x)){if(k==="workspaceRoot"&&x[k]===original.w.root){x[k]=root;changed=true}else visit(x[k])}};visit(v);if(changed){fs.chmodSync(file,0o600);fs.writeFileSync(file,document(v));fs.chmodSync(file,stat.mode&0o777)}}}}
  rebase(path.join(w.inputs,".ks-managed"));rebase(path.join(w.codexHome,"harness-runs"));process.env.KILLSTATA_DATA_DIR=base
  const oldRun=original.completed.runId,receipt=readCompletedManagedRun(w,oldRun)!,privateRoot=path.join(w.codexHome,"harness-runs",oldRun),resultRaw=fs.readFileSync(path.join(privateRoot,"result.json"));expect(receipt.version).toBe(2);expect(receipt.observations.fit.physical_count).toBe(63);expect(receipt.observations.fit.statistical_nobs).toBe(126)
  paths.engine=path.join(w.inputs,".ks-managed",oldRun,"code");const cache=path.join(w.codexHome,"harness-prefix-cache");if(fs.existsSync(cache))fs.renameSync(cache,cache+".preserved")
  const scope={...original.scope,isCurrent:()=>true},produced=await runManagedExecution(w,scope,original.decision.id,async command=>{
    const run=JSON.parse(fs.readFileSync(command[command.indexOf("--manifest")+1]!,"utf8")),output=command[command.indexOf("--output")+1]!,result=JSON.parse(resultRaw.toString()),observed=structuredClone(receipt.observations)
    for(const key of ["workspaceId","threadId","turnId","runId","specId","specRevision","codeSHA256"])observed[key]=run[key]
    Object.assign(result.identity,{run_id:run.runId,spec_id:run.specId,code_sha256:run.codeSHA256});const raw=document(result);observed.result={path:"model.result.json",sha256:sha(raw),bytes:raw.length}
    fs.mkdirSync(output,{recursive:true});fs.writeFileSync(path.join(output,"model.result.json"),raw);fs.writeFileSync(path.join(output,"run.observed.json"),document(observed));fs.writeFileSync(path.join(output,"model.result.csv"),fs.readFileSync(path.join(w.outputs,`managed/${oldRun}/model.result.csv`)));fs.writeFileSync(path.join(output,"data.preview.observed.json"),fs.readFileSync(path.join(privateRoot,"data.preview.observed.json")));return {exitCode:0,timedOut:false,stdout:"frozen Feols result protocol replay; no fit",stderr:""}
  });expect(readCompletedManagedRun(w,produced.runId)!.version).toBe(2);expect(produced.statisticalNobs).toBe(126);expect(fs.readFileSync(path.join(privateRoot,"result.json"))).toEqual(resultRaw)
  // A finite historical-envelope adapter: v1 has the same protected facts without preview fields.
  const v1=structuredClone(receipt) as any,executionFile=path.join(w.inputs,".ks-managed",oldRun,"execution.json"),execution=JSON.parse(fs.readFileSync(executionFile,"utf8"));execution.version=1;delete execution.preview;const executionRaw=document(execution);fs.chmodSync(executionFile,0o600);fs.writeFileSync(executionFile,executionRaw);fs.chmodSync(executionFile,0o444)
  v1.version=1;delete v1.preview;v1.executionSHA256=sha(executionRaw);v1.observations.version=1;delete v1.observations.preview;const observedRaw=document(v1.observations);v1.observed={sha256:sha(observedRaw),bytes:observedRaw.length};v1.artifacts=v1.artifacts.slice(0,3);Object.assign(v1.artifacts[2],v1.observed);fs.writeFileSync(path.join(privateRoot,"observed.json"),observedRaw);fs.writeFileSync(path.join(privateRoot,"completed.json"),document(v1));expect(readCompletedManagedRun(w,oldRun)!.version).toBe(1)
}, 30_000)
