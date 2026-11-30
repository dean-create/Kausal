// One explicitly selected Node/Python interoperability run; no Native/Provider or old benchmark.
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fixture } from "./managed-arci.test"
import { runManagedExecution, readCompletedManagedRun, type ManagedExec } from "../src/managed-run"
import { assessManagedDelivery } from "../src/managed-delivery"
import { reproduceManaged } from "../src/managed-repro"
import { paths } from "../src/config"

test("一次真实NodePython受管ARCI preview/confirm/run/D3/clone四产物",async()=>{
  const logDir=fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()),"ks-arci-py-"))
  try{
  const calls:any[]=[];let fits=0
  const actual:ManagedExec=async(command,cwd,env,timeout)=>{
    expect(command.slice(0,4)).toEqual([paths.python,"-P","-m",command[3]])
    const root=path.join(cwd,"arci-real-runtime");for(const name of ["home","tmp","mpl","jit"])fs.mkdirSync(path.join(root,name),{recursive:true})
    const isolated={...env,PATH:path.dirname(paths.python)+":/usr/bin:/bin",HOME:path.join(root,"home"),TMPDIR:path.join(root,"tmp"),MPLCONFIGDIR:path.join(root,"mpl"),NUMBA_CACHE_DIR:path.join(root,"jit"),PYTHONDONTWRITEBYTECODE:"1"}
    if(command[3]==="killstata_econometrics_engine.managed_execution")fits++
    const outcome=await new Promise<{exitCode:number|null;stdout:string;stderr:string;timedOut:boolean}>((resolve,reject)=>{const child=spawn(command[0]!,command.slice(1),{cwd,env:isolated,stdio:["ignore","pipe","pipe"]});let stdout="",stderr="",timedOut=false;child.stdout.on("data",b=>stdout+=b);child.stderr.on("data",b=>stderr+=b);const timer=setTimeout(()=>{timedOut=true;child.kill("SIGKILL")},timeout);child.on("error",error=>{clearTimeout(timer);reject(error)});child.on("close",exitCode=>{clearTimeout(timer);resolve({exitCode,stdout,stderr,timedOut})})})
    calls.push({command,cwd,environment:isolated,outcome});fs.writeFileSync(path.join(logDir,"real-python-calls.json"),JSON.stringify(calls,null,2)+"\n");expect(outcome.exitCode,outcome.stderr).toBe(0);return outcome
  }
  const f=await fixture(actual),run=await runManagedExecution(f.w,f.scope,f.decision.id,actual),receipt=readCompletedManagedRun(f.w,run.runId)!
  expect(receipt).toMatchObject({version:3,resultKind:"arci"});expect(receipt.resultRecord.nobs).toBe(8);expect(receipt.observations.fit.used_positions).toEqual([0,1,2,3,4,5,6,7])
  const frozen=path.join(f.w.repro,"arci-real-frozen");for(const asset of receipt.artifacts){const file=path.join(frozen,asset.path);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,fs.readFileSync(path.join(f.w.outputs,asset.path)))}
  const evidence=assessManagedDelivery(f.w,frozen,f.scope.threadId,[receipt.result.path],{runId:run.runId,mainResult:receipt.result.path});expect(evidence.checks.every(c=>c.status==="matched"),JSON.stringify(evidence)).toBe(true)
  const files=receipt.artifacts.map(a=>({path:a.path,size:a.bytes,sha256:a.sha256,role:"result" as const})),replay=await reproduceManaged(f.w,randomUUID(),run.runId,files,(command,cwd,timeout,env={})=>actual(command,cwd,env,timeout))
  expect(replay.status,JSON.stringify(replay)).toBe("reproduced");expect(replay.files).toHaveLength(4);expect(replay.files.every(f=>f.result==="match")).toBe(true);expect(calls).toHaveLength(3);expect(fits).toBe(2)
  const result={workspace:f.w.root,runId:run.runId,numeric:receipt.resultRecord,environment:receipt.observations.environment,checks:evidence,artifacts:receipt.artifacts.map(a=>({...a,rawBase64:fs.readFileSync(path.join(f.w.outputs,a.path)).toString("base64")})),replay,calls,verification:"unverified",native:0,provider:0,oldC16:0,threeSeeds:0}
  const log=path.join(logDir,"real-combination.json");fs.writeFileSync(log,JSON.stringify(result,null,2)+"\n");console.log(JSON.stringify({arciRealCombination:log,calls:calls.length,fits,nobs:8,resultSHA:receipt.result.sha256,checks:evidence.checks.length,clone:replay.status}))
  }finally{fs.rmSync(logDir,{recursive:true,force:true})}
},60_000)
