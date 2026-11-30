import { expect, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import path from "node:path"
import { createRuntimeIdentityProbe } from "../../apps/gateway/src/runtime-identity"
const root=path.resolve(import.meta.dir,"../.."), homeRoot=path.resolve(root,"../.cache/s02d2b2b-runtime-home-20261113")
test("实际当前dev运行身份：一次CLI，缓存稳定且环境有限",async()=>{
 const spawn=cp.spawn;let cliCalls=0;const methods:string[]=[]
 const watched=spyOn(cp,"spawn").mockImplementation((file:any,args:any,options:any)=>{
  cliCalls++;methods.push(String(args));expect(file).toBe(path.join(root,".cache/npm-codex/node_modules/.bin/codex"));expect(args).toEqual(["--version"])
  expect(Object.keys(options.env).sort()).toEqual(["CODEX_HOME","HOME","NO_PROXY","PATH","no_proxy"])
  return spawn(file,args,options) as any
 })
 try{
  const probe=createRuntimeIdentityProbe({root,homeRoot});expect(probe.checkCurrent()).toBe(false)
  const [one,two]=await Promise.all([probe.read(),probe.read()]);expect(one).toEqual(two);expect(one.availability).toBe("available")
  if(one.availability!=="available")throw Error("runtime unavailable: "+one.reasonCode)
  expect(one.mode).toBe("dev_source");expect(one.codexVersion).toBe("0.166.0");expect(one.bunVersion).toBe(Bun.version)
  expect(probe.checkCurrent()).toBe(true);expect(await probe.read()).toEqual(one);expect(cliCalls).toBe(1);expect(methods).toEqual(["--version"])
  console.log(JSON.stringify({identity:one,cliCalls,checkCurrent:true,threadOrTurnCalls:0,realProviderRequests:0}))
 }finally{watched.mockRestore()}
},15000)
