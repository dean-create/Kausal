import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { BudgetOwner } from './source/evals/runner/budget'
import { createExperimentFactory } from './source/evals/runner/experiment'
import { parseExperimentCLI } from './source/evals/runner/experiment-cli'
import { createProbeTargetSource } from './source/apps/gateway/src/probe-target'

const ROOT = import.meta.dir, hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
function fixture() {
  const dir = mkdtempSync(path.join(ROOT, 'independent-synthetic-')), sourceRoot = path.join(dir, 'source'), controlDirectory = path.join(dir, 'control')
  mkdirSync(path.join(sourceRoot, 'case'), { recursive: true }); mkdirSync(controlDirectory)
  writeFileSync(path.join(sourceRoot, 'main.ts'), 'export const synthetic=1\n'); writeFileSync(path.join(sourceRoot, 'score.py'), 'print(1)\n')
  const caseFiles = {'case.json':JSON.stringify({id:'review-case',data:[]}), 'prompt.txt':'synthetic'}
  for (const [name, value] of Object.entries(caseFiles)) writeFileSync(path.join(sourceRoot, 'case', name), value)
  BudgetOwner.create(controlDirectory, { ownerId:'synthetic-independent-owner', limit:null }); mkdirSync(path.join(controlDirectory, 'approvals'))
  const policy = { sourceRoot, controlDirectory, ownerId:'synthetic-independent-owner', limit:null, sourcePaths:['main.ts','score.py'], allowedBaseURL:'http://127.0.0.1:19999/v1', provider:'zhipu' as const, modelPrefix:'GLM-' }
  const factory = createExperimentFactory(policy), pins = factory.sourcePins(), now=Date.now()
  const manifest = {schema:'killstata_experiment_manifest',version:1,experimentId:'review',batchId:'review',provider:'zhipu',createdAt:now-1000,expiresAt:now+120000,sourcePins:pins,scorer:{path:'score.py',sha256:pins['score.py'],version:'synthetic'},roles:['primary'],model:'GLM-5.3-Flash',baseURL:policy.allowedBaseURL,maxRequests:1,maxInputBytes:10000,maxOutputTokens:32,reservationTokens:80,estimatedTokens:80,stopConditions:{unknownUsage:'stop',provider402:'stop',scopeViolation:'stop',caseFailure:'stop'},cases:[{id:'review-case',directory:'case',reps:1,files:Object.fromEntries(Object.entries(caseFiles).map(([name, value])=>[name,hash(value)])),preset:{mainSpecCard:null,answers:[],readSpecs:{}}}]}
  const manifestPath=path.join(dir,'manifest.json'),approvalPath=path.join(controlDirectory,'approvals/a.json')
  writeFileSync(manifestPath,JSON.stringify(manifest));writeFileSync(approvalPath,JSON.stringify({schema:'killstata_experiment_approval',version:1,manifestSha256:hash(readFileSync(manifestPath)),approvalRef:'independent-offline-only',approvedAt:now,expiresAt:now+100000}))
  return {dir,sourceRoot,controlDirectory,policy,factory,manifestPath,approvalPath,selection:{caseId:'review-case',rep:1,role:'primary'}}
}

test('独立：GLM open后源码失效，在读取唯一SCNet key闭包前拒绝且账不追加请求',()=>{
  const f=fixture();f.factory.prepare(f.manifestPath,f.approvalPath);const run=f.factory.openRun(f.manifestPath,f.approvalPath,f.selection)
  const cli=parseExperimentCLI(['--target','scnet-glm','--manifest',f.manifestPath,'--approval',f.approvalPath,'--out',path.join(f.dir,'out')],'all')
  let keyReads=0,starts=0
  const desc=Object.getOwnPropertyDescriptor(process.env,'SCNET_API_KEY')
  Object.defineProperty(process.env,'SCNET_API_KEY',{configurable:true,get(){keyReads++;return 'synthetic-independent-key'}})
  try {
    writeFileSync(path.join(f.sourceRoot,'main.ts'),'export const synthetic=2\n')
    expect(()=>run.start({readKey:cli.readKey,start(){starts++}})).toThrow('Source pins')
    expect({keyReads,starts}).toEqual({keyReads:0,starts:0});expect(cli.scanLiterals).toEqual([]);expect(run.snapshot().requestCount).toBe(0)
  } finally {run.close();if(desc)Object.defineProperty(process.env,'SCNET_API_KEY',desc);else delete process.env.SCNET_API_KEY}
})

test('独立：可信policy构造后外部provider/prefix变动不改冻结GLM start归属',()=>{
  const f=fixture();(f.policy as any).provider='deepseek';f.policy.modelPrefix='deepseek'
  f.factory.prepare(f.manifestPath,f.approvalPath);const run=f.factory.openRun(f.manifestPath,f.approvalPath,f.selection)
  try { const value=run.start({readKey:()=> 'synthetic-independent-key',start:o=>o});expect(value.providerId).toBe('zhipu');expect(value.model).toBe('GLM-5.3-Flash');expect(value.accounting).toBe(run.accounting) } finally {run.close()}
})

test('独立：非法provider观察后恢复zhipu不复活旧capture，metadata有限且accounting不执行',async()=>{
  let calls=0;const accounting={maxOutputTokens:32,reserve(){calls++},settle(){calls++}}
  const exp={providerId:'zhipu' as const,accounting,upstream:{model:'GLM-5.3-Flash',baseURL:'http://127.0.0.1:19999/v1',apiKey:'synthetic-independent-key'},controlDir:path.join(ROOT,'synthetic-never-created-control')}
  const runtime={read:async()=>({availability:'available' as const,mode:'dev_source' as const,adapterDigest:'a'.repeat(64),codexDigest:'b'.repeat(64),codexVersion:'0.166.0',bunVersion:'1.3.14'}),checkCurrent:()=>true}
  const source=createProbeTargetSource({runtime,bootId:'independent',probeVersion:'review/v1',experiment:exp}),meta=await source.metadata()
  expect(meta.availability).toBe('available');if(meta.availability!=='available')throw Error('fixture')
  expect(Object.keys(meta).sort()).toEqual(['availability','bindingId','modelId','providerId']);const target=await source.capture(meta.bindingId)
  expect(target.availability).toBe('available');if(target.availability!=='available')throw Error('fixture')
  expect(target.accounting).toBe(accounting);(exp as any).providerId=null
  expect(await source.metadata()).toEqual({availability:'unavailable',reasonCode:'target_changed'});(exp as any).providerId='zhipu'
  expect(target.isCurrent()).toBe(false);expect((await source.metadata()).availability).toBe('unavailable');expect(calls).toBe(0)
  expect(JSON.stringify(meta)).not.toContain(exp.upstream.apiKey)
})
