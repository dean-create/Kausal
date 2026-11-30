import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import * as cp from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync,lstatSync,readSync,openSync,readFileSync,mkdirSync,writeFileSync } from 'node:fs'
import path from 'node:path'
import {createRuntimeIdentityProbe} from './source/apps/gateway/src/runtime-identity'
import {codexLauncherPath} from './source/packages/codex-client/src/identity'
const base=import.meta.dir
const release=path.resolve(base,'../s01-cli-web-LTSVGq/独立 install/versions/f26cade4710cc59f9b0740527cd330b4c4b27b1bd29ab975d0014c072f0d06bd')
const code=[...['server','translate','accounting','index','stream','usage'].map(n=>`packages/model-adapter/src/${n}.ts`),...['rpc','identity','catalog','profile'].map(n=>`packages/codex-client/src/${n}.ts`),...['worker','codex-home','runtime-identity'].map(n=>`apps/gateway/src/${n}.ts`),'config/model-catalog.template.json','config/compact-prompt.md']
const pkg=`@openai/codex-${process.platform}-${process.arch}`,triple=`${process.arch==='arm64'?'aarch64':'x86_64'}-${process.platform==='darwin'?'apple-darwin':'unknown-linux-musl'}`
const chain=['codex.lock','.cache/npm-codex/node_modules/@openai/codex/package.json','.cache/npm-codex/node_modules/@openai/codex/bin/codex.js',`.cache/npm-codex/node_modules/${pkg}/package.json`,`.cache/npm-codex/node_modules/${pkg}/vendor/${triple}/bin/codex`]
function capture(root:string,files:string[]){return Object.fromEntries(files.map(rel=>{const f=path.join(root,rel),s=lstatSync(f,{bigint:true}),h=createHash('sha256'),fd=openSync(f,'r'),buf=Buffer.alloc(1024*1024);try{for(;;){const n=readSync(fd,buf);if(!n)break;h.update(buf.subarray(0,n))}}finally{closeSync(fd)}return[rel,{sha256:h.digest('hex'),stat:[s.dev,s.ino,s.size,s.mode,s.mtimeNs,s.ctimeNs].map(String).join(':')}]}))}
afterEach(()=>mock.restore())
const results:any[]=[]
for(const [name,root]of [['dev',path.join(base,'source')],['release',release]])test(`${name}: one unchanged CLI smoke only`,async()=>{
 const homeRoot=path.join(base,`smoke-${name}-homes`);mkdirSync(homeRoot)
 const files=name==='dev'?[...code,...chain]:['release-manifest.json',...JSON.parse(readFileSync(path.join(root!,'release-manifest.json'),'utf8')).files.map((f:any)=>f.path)]
 const before=capture(root!,files),spawn=spyOn(cp,'spawn'),probe=createRuntimeIdentityProbe({root:root!,homeRoot})
 const first=await probe.read();expect(first.availability).toBe('available');expect(probe.checkCurrent()).toBe(true);expect(await probe.read()).toEqual(first)
 expect(spawn.mock.calls).toHaveLength(1)
 const call=spawn.mock.calls[0] as any[];expect(call[0]).toBe(codexLauncherPath(root!));expect(call[1]).toEqual(['--version']);expect(Object.keys(call[2].env)).toEqual(['PATH','HOME','CODEX_HOME','NO_PROXY','no_proxy'])
 expect(capture(root!,files)).toEqual(before)
 const result={name,identity:first,cliCalls:spawn.mock.calls.length,assetFiles:files.length,assetDrift:0,providerCalls:0,threadOrTurnCalls:0}
 results.push(result);writeFileSync(path.join(base,`smoke-${name}-assets.json`),JSON.stringify(before,null,2)+'\n');writeFileSync(path.join(base,'smoke-summary.json'),JSON.stringify(results,null,2)+'\n');console.log(JSON.stringify(result))
},30000)
