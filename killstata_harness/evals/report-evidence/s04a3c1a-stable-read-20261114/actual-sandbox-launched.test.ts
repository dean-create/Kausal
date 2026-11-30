import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { prepareCodexHome, reproEnv } from "../../apps/gateway/src/codex-home"
import { createWorkspace, workspacePaths } from "../../apps/gateway/src/workspaces"
import { pythonBin } from "../../apps/gateway/src/env"
import { CodexRpc } from "../../packages/codex-client/src/rpc"
const root=path.resolve(import.meta.dir,"../.."), data=mkdtempSync(path.join(import.meta.dir,"data-"))
process.env.KILLSTATA_DATA_DIR=data
let requests=0
const canary=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){requests++;return new Response("unexpected",{status:500})}})
const w=workspacePaths(createWorkspace("snapshot sandbox").id), raw="x\n1\n2\n", input=path.join(w.inputs,"raw.csv")
writeFileSync(input,raw);const sha=createHash("sha256").update(raw).digest("hex")
prepareCodexHome(w,`http://127.0.0.1:${canary.port}/v1`,{modelId:"synthetic-no-model"})
const rpc=new CodexRpc({KILLSTATA_ADAPTER_TOKEN:"synthetic-no-model-token"},w.codexHome,w.outputs)
test("named profiles can read stable snapshots/cache without changing original input",async()=>{
 try{
  await rpc.init()
  for(const profile of ["research","repro"]){
   const cwd=profile==="research"?w.outputs:w.repro
   const code="import json;from killstata_econometrics_engine.tables import read_table; a=read_table('raw.csv',verbose=False); b=read_table('raw.csv',verbose=False); a.to_csv('copy.csv',index=False); print(json.dumps({'values':a.x.tolist(),'sha':a.attrs['read_receipt']['sha256'],'source':a.attrs['read_receipt']['source'],'cold':a.attrs['read_receipt']['fromCache'],'hot':b.attrs['read_receipt']['fromCache']}))"
   const r=await rpc.request("command/exec",{command:[pythonBin(),"-B","-c",code],cwd,env:reproEnv(),permissionProfile:profile,timeoutMs:60000},90000)
   expect(r.exitCode).toBe(0);expect(JSON.parse(r.stdout)).toEqual({values:[1,2],sha,source:"raw.csv",cold:false,hot:true});expect(r.stdout).not.toContain("execution-snapshot-")
   expect(readFileSync(path.join(cwd,"copy.csv"),"utf8")).toBe(raw)
  }
  const rejected=await rpc.request("command/exec",{command:[pythonBin(),"-B","-c","from pathlib import Path;Path('../inputs/raw.csv').write_text('HACKED')"],cwd:w.outputs,env:reproEnv(),permissionProfile:"research",timeoutMs:60000},90000)
  expect(rejected.exitCode).not.toBe(0);expect(readFileSync(input,"utf8")).toBe(raw)
 }finally{await rpc.closeAndWait();canary.stop(true)}
 expect(requests).toBe(0)
 console.log(JSON.stringify({profiles:["research","repro"],sourceSha256:sha,readonlyInput:true,modelRequests:requests,childExited:rpc.child.exitCode!==null||rpc.child.signalCode!==null}))
},120000)
