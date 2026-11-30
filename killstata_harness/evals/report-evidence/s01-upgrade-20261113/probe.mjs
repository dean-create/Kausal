import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const harness=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')
const fixture=path.join(harness,'.cache/s01-cli-web-tYJp76'),install=path.join(fixture,'独立 install'),data=path.join(fixture,'研究 data')
const cli=path.join(fixture,'package/dist/cli.mjs'),oldSource=path.join(harness,'.cache/archive-real-t2n5jj09/extracted'),newSource=path.join(harness,'.cache/s01-final-release-EhAjCD/release')
const evidence=path.join(harness,'evals/report-evidence/s01-upgrade-20261113'),scratch=path.join(harness,'.cache/launcher-integration-review-20261113/upgrade-real')
const oldId='4a29ac0ec516e2d1f11c0f3a3ebb4570b7de377ad93a5805c9abce5e48870131',newId='f26cade4710cc59f9b0740527cd330b4c4b27b1bd29ab975d0014c072f0d06bd'
const manifestName='release-manifest.json',currentFile=path.join(install,'current.json'),runFile=path.join(install,'.run.lock')
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function fileHash(file){const fd=openSync(file,'r'),h=createHash('sha256'),b=Buffer.allocUnsafe(65536);let count=0;try{for(;;){const n=readSync(fd,b,0,b.length,count);if(!n)break;h.update(b.subarray(0,n));count+=n}}finally{closeSync(fd)}return h.digest('hex')}
function tree(dir){const result=[];function visit(parent){for(const name of readdirSync(parent).sort()){if(/^\.env(?:\.|$)|^(?:credentials(?:\.|$)|auth\.json$)/i.test(name))throw new Error('Refusing credential/environment file inventory');const full=path.join(parent,name),st=lstatSync(full);if(st.isSymbolicLink())throw new Error('Unexpected fixture symlink '+full);if(st.isDirectory())visit(full);else{assert(st.isFile());result.push({path:path.relative(dir,full).split(path.sep).join('/'),size:st.size,mode:st.mode&0o777,sha256:fileHash(full)})}}}visit(dir);return result}
function delta(before,after){const a=new Map(before.map(f=>[f.path,f])),b=new Map(after.map(f=>[f.path,f]));return [...new Set([...a.keys(),...b.keys()])].filter(name=>JSON.stringify(a.get(name))!==JSON.stringify(b.get(name)))}
function save(name,value){writeFileSync(path.join(evidence,name),JSON.stringify(value,null,2)+'\n')}
function current(){const bytes=readFileSync(currentFile);return {sha256:sha(bytes),bytes,value:JSON.parse(bytes)}}
function snapshotCurrent(label){const p=current();save(label,{sha256:p.sha256,value:p.value});return p}
function groupMembers(group){const rows=spawnSync('/bin/ps',['-axo','pid=,ppid=,pgid=,stat='],{encoding:'utf8'});assert.equal(rows.status,0);return rows.stdout.split('\n').map(s=>s.trim().split(/\s+/)).filter(s=>Number(s[2])===group).map(([pid,ppid,pgid,stat])=>({pid:Number(pid),ppid:Number(ppid),pgid:Number(pgid),stat}))}
function sourcePins(){const files=['scripts/release-manifest.ts','apps/gateway/src/main.ts','apps/gateway/src/http.ts','apps/web/src/components/Composer.tsx',...readdirSync(path.join(harness,'packages/launcher/src')).filter(n=>n.endsWith('.ts')).map(n=>'packages/launcher/src/'+n)];return Object.fromEntries(files.sort().map(f=>[f,fileHash(path.join(harness,f))]))}
const redact=text=>text.replace(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/g,'[启动链接已隐藏]').replaceAll('S01_UPGRADE_SYNTHETIC_NO_MODEL','[合成测试凭据]')
mkdirSync(scratch,{recursive:true});mkdirSync(path.join(scratch,'home'),{recursive:true});mkdirSync(evidence,{recursive:true})
assert(!existsSync(path.join(evidence,'result.json')),'Evidence already exists; do not overwrite')
assert(!existsSync(runFile),'Original launcher is still active/interrupted')
assert.equal(sha(readFileSync(path.join(oldSource,manifestName))),oldId)
assert.equal(sha(readFileSync(path.join(newSource,manifestName))),newId)
assert.equal(current().value.releaseId,newId)
const baseline=tree(data),sourceBefore=sourcePins(),oldBefore=tree(oldSource),newBefore=tree(newSource)
save('research-before.json',{root:data,files:baseline});save('sourcepin-before.json',{source:sourceBefore,cli:fileHash(cli),oldManifest:oldId,newManifest:newId,oldFiles:oldBefore,newFiles:newBefore})
snapshotCurrent('current-before.json')
let upstreamCalls=0
const upstream=http.createServer((_req,res)=>{upstreamCalls++;res.writeHead(503,{'content-type':'application/json'});res.end('{"error":"model requests forbidden in upgrade probe"}')})
await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve))
const env={PATH:'/usr/bin:/bin',HOME:path.join(scratch,'home'),DEEPSEEK_API_KEY:'S01_UPGRADE_SYNTHETIC_NO_MODEL',UPSTREAM_BASE_URL:`http://127.0.0.1:${upstream.address().port}/v1`}
const active=new Set(),stages=[]
const common=['--install-dir',install,'--data-dir',data,'--port','0','--no-open']
const waitFor=async(test,label,ms=120000)=>{const start=Date.now();while(!test()){if(Date.now()-start>ms)throw new Error('Timed out '+label);await new Promise(r=>setTimeout(r,20))}}
async function runStage(label,args,wantReady){
  console.log(JSON.stringify({phase:label,state:'starting'}))
  let stdout='',stderr='',finished=false,group
  const child=spawn(process.execPath,[cli,...args,...common],{cwd:scratch,env,stdio:['ignore','pipe','pipe']})
  active.add(child)
  child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk)
  const exited=new Promise(resolve=>child.once('close',(code,signal)=>{finished=true;active.delete(child);resolve({code,signal})}))
  try{
    await waitFor(()=>finished||stdout.includes('KillStata 已启动，请打开：'),label+' ready')
    const ready=stdout.includes('KillStata 已启动，请打开：')
    if(wantReady){assert(ready,redact(stderr));const lock=JSON.parse(readFileSync(runFile));assert.equal(lock.pid,child.pid);assert.equal(lock.state,'running');group=lock.processGroup;assert(groupMembers(group).some(p=>!p.stat.startsWith('Z')));save(label+'-ready.json',{launcherPid:child.pid,lock,current:snapshotCurrent(label+'-current.json').value,processes:groupMembers(group)});child.kill('SIGINT')}
    else {assert(!ready,'Bad candidate became ready');if(existsSync(runFile)){const lock=JSON.parse(readFileSync(runFile));group=lock.processGroup}}
    await waitFor(()=>finished,label+' exit',15000)
    const outcome=await exited,remaining=group?groupMembers(group).filter(p=>!p.stat.startsWith('Z')):[]
    assert.equal(remaining.length,0,'Owned child group is still alive')
    assert(!existsSync(runFile),'Run lock was retained after confirmed exit')
    assert.equal(outcome.code,wantReady?0:1,redact(stderr));assert.equal(outcome.signal,null)
    const files=tree(data),changed=delta(baseline,files);assert.deepEqual(changed,[],'Research tree changed')
    save(label+'-research.json',{files,changed})
    writeFileSync(path.join(evidence,label+'-stdout.log'),redact(stdout));writeFileSync(path.join(evidence,label+'-stderr.log'),redact(stderr))
    const result={label,launcherPid:child.pid,ready,outcome,processGroup:group??null,remainingProcesses:remaining,runLockPresent:existsSync(runFile),researchFiles:files.length,researchChanged:changed,current:snapshotCurrent(label+'-stopped-current.json').value}
    stages.push(result);save(label+'-result.json',result);console.log(JSON.stringify({phase:label,state:'finished',outcome,ready,researchChanged:changed.length}));return result
  }catch(error){writeFileSync(path.join(evidence,label+'-stdout.log'),redact(stdout));writeFileSync(path.join(evidence,label+'-stderr.log'),redact(stderr));save(label+'-failure.json',{error:error.message,launcherPid:child.pid,finished,current:current().value,runLockPresent:existsSync(runFile)});throw error}
}
try{
  const upgraded=await runStage('01-old-release',['run','--from',oldSource,'--manifest-sha',oldId],true)
  assert.equal(upgraded.current.releaseId,oldId);assert.equal(upgraded.current.previous.releaseId,newId)
  const rollback=await runStage('02-rollback',['rollback'],true)
  assert.equal(rollback.current.releaseId,newId);assert.equal(rollback.current.previous.releaseId,oldId)
  const beforeBad=current(),bad=path.join(scratch,'bad-candidate');assert(!existsSync(bad))
  mkdirSync(bad)
  const candidateManifest=JSON.parse(readFileSync(path.join(newSource,manifestName)))
  let copied=0
  for(const asset of candidateManifest.files){const from=path.join(newSource,asset.path),to=path.join(bad,asset.path);mkdirSync(path.dirname(to),{recursive:true});copyFileSync(from,to);chmodSync(to,asset.mode);const a=lstatSync(from),b=lstatSync(to);assert(!(a.dev===b.dev&&a.ino===b.ino),'Copy unexpectedly hard-linked');copied+=asset.size}
  copyFileSync(path.join(newSource,manifestName),path.join(bad,manifestName))
  const entry=Buffer.from('process.exit(23);\n'),asset=candidateManifest.files.find(a=>a.path===candidateManifest.entrypoint)
  writeFileSync(path.join(bad,candidateManifest.entrypoint),entry);chmodSync(path.join(bad,candidateManifest.entrypoint),asset.mode);asset.size=entry.length;asset.sha256=sha(entry)
  const candidateBytes=Buffer.from(JSON.stringify(candidateManifest,null,2)+'\n'),badId=sha(candidateBytes);writeFileSync(path.join(bad,manifestName),candidateBytes)
  save('bad-candidate.json',{source:newSource,directory:bad,independentCopy:true,copiedAssetBytes:copied,changedAsset:candidateManifest.entrypoint,trustedManifestSha256:badId})
  await runStage('03-bad-start',['run','--from',bad,'--manifest-sha',badId],false)
  assert(current().bytes.equals(beforeBad.bytes),'Failed candidate changed current pointer bytes')
  const repair=spawnSync(process.execPath,[cli,'repair','--install-dir',install,'--data-dir',data],{cwd:scratch,env,encoding:'utf8'});assert.equal(repair.status,0,redact(repair.stderr));assert(!existsSync(runFile));save('repair-after-bad.json',{status:repair.status,stdout:redact(repair.stdout),stderr:redact(repair.stderr),runLockPresent:existsSync(runFile)})
  const after=tree(data),sourceAfter=sourcePins(),oldAfter=tree(oldSource),newAfter=tree(newSource)
  assert.deepEqual(delta(baseline,after),[]);assert.deepEqual(sourceAfter,sourceBefore);assert.deepEqual(oldAfter,oldBefore);assert.deepEqual(newAfter,newBefore);assert.equal(upstreamCalls,0)
  save('research-after.json',{root:data,files:after,changed:delta(baseline,after)});save('sourcepin-after.json',{source:sourceAfter,cli:fileHash(cli),oldFiles:oldAfter,newFiles:newAfter,oldSourceChanged:delta(oldBefore,oldAfter),newSourceChanged:delta(newBefore,newAfter)})
  const result={status:'passed',node:process.version,platform:process.platform,fixture,install,data,cliSha256:fileHash(cli),stages,badCandidate:badId,badCandidateCurrentUnchanged:true,researchFileCount:baseline.length,researchChanged:[],sourceChanged:[],oldReleaseChanged:[],newReleaseChanged:[],upstreamCalls,realProviderCalls:0,finalCurrent:current().value,runLockPresent:existsSync(runFile)}
  save('result.json',result);console.log(JSON.stringify(result,null,2))
}catch(error){save('failure.json',{error:error.stack,stages,upstreamCalls,current:current().value,runLockPresent:existsSync(runFile)});throw error}
finally{for(const child of active){child.kill('SIGINT');await new Promise(resolve=>{child.once('close',resolve);setTimeout(resolve,10000).unref()})}await new Promise(resolve=>upstream.close(resolve))}
