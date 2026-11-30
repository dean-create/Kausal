// 无项目依赖、无Provider：有限FD3/FileSink与HTTP生命周期对照。
import { spawn, spawnSync } from 'node:child_process'
import { createServer, get } from 'node:http'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const script=fileURLToPath(import.meta.url),dir=path.dirname(script),bun='/Users/cw/.bun/bin/bun',node='/opt/homebrew/bin/node'
const arg=k=>{const i=process.argv.indexOf(k);return i<0?undefined:process.argv[i+1]},sleep=ms=>new Promise(r=>setTimeout(r,ms))
const env={PATH:'/Users/cw/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin',HOME:path.join(dir,'home'),NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost'}
mkdirSync(env.HOME,{recursive:true})
const error=e=>({name:typeof e?.name==='string'?e.name:null,code:typeof(e?.code??e?.cause?.code)==='string'?(e.code??e.cause.code):null,errno:typeof(e?.errno??e?.cause?.errno)==='number'?(e.errno??e.cause.errno):null})
const fd=o=>{for(const v of[o?._handle?.fd,o?.fd])if(Number.isInteger(v)&&v>=0)return v;return null}
const fds=()=>{try{return readdirSync('/dev/fd').map(Number).filter(Number.isInteger).sort((a,b)=>a-b)}catch{return[]}}
function lsofFd(options){try{const r=spawnSync('/usr/sbin/lsof',['-a','-p',String(process.pid),...options,'-F','f'],{env,encoding:'utf8',timeout:1000});const matches=[...r.stdout.matchAll(/^f(\d+)/gm)].map(m=>Number(m[1]));return matches[0]??null}catch{return null}}
function gc(){if(globalThis.Bun?.gc){Bun.gc(true);return true}if(globalThis.gc){globalThis.gc();return true}return false}

async function listener(kind){
 let stopped=false,closes=0;const errors=[]
 let server,port
 if(kind==='bun'){
  server=Bun.serve({hostname:'127.0.0.1',port:0,idleTimeout:0,fetch(){return new Response('ok')}});port=server.port
 }else{
  server=createServer((_q,r)=>{r.end('ok')});server.on('close',()=>closes++);server.on('error',e=>errors.push(error(e)))
  await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r)});port=server.address().port
 }
 const listenerFd=fd(server)??lsofFd(['-iTCP:'+port,'-sTCP:LISTEN'])
 return{port,fd:listenerFd,state:()=>({stopCalled:stopped,stoppedFlag:typeof server.stopped==='boolean'?server.stopped:null,listening:typeof server.listening==='boolean'?server.listening:null,closeEvents:closes,serverErrors:errors.slice()}),stop:async()=>{stopped=true;if(kind==='bun')server.stop(true);else{server.closeAllConnections?.();await new Promise(r=>server.close(r))}}}
}
async function fetchProbe(port,close=false){try{const r=await fetch(`http://127.0.0.1:${port}/state`,{signal:AbortSignal.timeout(600),...(close?{headers:{connection:'close'}}:{})});await r.arrayBuffer();return{ok:r.status===200,status:r.status}}catch(e){return{ok:false,...error(e)}}}
async function httpProbe(port){return new Promise(resolve=>{let done=false;const finish=v=>{if(!done){done=true;resolve(v)}};const q=get({hostname:'127.0.0.1',port,path:'/state',agent:false},r=>{r.resume();r.on('end',()=>finish({ok:r.statusCode===200,status:r.statusCode}))});q.on('error',e=>finish({ok:false,...error(e)}));q.setTimeout(600,()=>{q.destroy();finish({ok:false,code:'probe_timeout'})})})}
async function nodeProbe(port){
 const source=`import{get}from'node:http';const q=get({hostname:'127.0.0.1',port:${port},path:'/state',agent:false},r=>{r.resume();r.on('end',()=>console.log(JSON.stringify({ok:r.statusCode===200,status:r.statusCode})))});q.on('error',e=>console.log(JSON.stringify({ok:false,code:e.code??null,errno:e.errno??null})));q.setTimeout(600,()=>{q.destroy();console.log(JSON.stringify({ok:false,code:'probe_timeout'}))})`
 const child=spawn(node,['--input-type=module','-e',source],{env,stdio:['ignore','pipe','ignore']});let data=''
 child.stdout.on('data',b=>{if(data.length<2000)data+=String(b)})
 const timer=setTimeout(()=>child.kill('SIGKILL'),1000);await new Promise(r=>child.once('close',r));clearTimeout(timer)
 try{return JSON.parse(data.trim().split('\n')[0])}catch{return{ok:false,code:'node_client_exit'}}
}
async function probes(server,independent=false){const result={fetch:await fetchProbe(server.port),freshHttp:await httpProbe(server.port),fetchClose:await fetchProbe(server.port,true)};if(independent)result.independentNode=await nodeProbe(server.port);return result}
const failed=p=>Object.values(p).some(v=>!v.ok)

async function childFD(runtime,timeout){
 const before=fds(),record={timeout,ready:false,fdAtSpawn:null,fdAtClose:null,fdEnd:false,fdClose:false,fdError:null,childError:null,exitCode:null,signal:null,forced:false}
 const source=timeout?`setInterval(()=>{},1000)`:`import{writeSync,closeSync}from'node:fs';try{writeSync(3,'ready\\n');closeSync(3)}catch(e){process.stderr.write(JSON.stringify({code:e.code??null})+'\\n');process.exit(2)}setInterval(()=>{},1000)`
 const child=spawn(runtime,runtime===bun?['--no-env-file','--eval',source]:['--input-type=module','--eval',source],{env,detached:true,stdio:['ignore','pipe','pipe','pipe']})
 const channel=child.stdio[3];record.fdAtSpawn=fd(channel);record.addedFDs=fds().filter(x=>!before.includes(x))
 child.stdout.resume();let stderr='';child.stderr.on('data',b=>{if(stderr.length<1024)stderr+=String(b)})
 const kill=()=>{try{process.kill(-child.pid,'SIGTERM')}catch{}}
 channel.on('data',()=>{record.ready=true;kill()});channel.on('end',()=>record.fdEnd=true);channel.on('close',()=>record.fdClose=true);channel.on('error',e=>record.fdError=error(e))
 const timer=setTimeout(kill,timeout?50:900),force=setTimeout(()=>{record.forced=true;try{process.kill(-child.pid,'SIGKILL')}catch{};channel.destroy()},1400)
 await new Promise(resolve=>child.once('close',(code,signal)=>{record.exitCode=code;record.signal=signal;resolve()}));clearTimeout(timer);clearTimeout(force)
 record.fdAtClose=fd(channel);record.fdDestroyedAtClose=channel.destroyed
 try{record.childError=JSON.parse(stderr.trim()).code??null}catch{}
 try{process.kill(child.pid,0);record.childAliveAfterClose=true}catch{record.childAliveAfterClose=false}
 return{record,channel}
}

async function worker(){
 const host=arg('--worker'),kinds=host==='bun'?['http','bun']:['http'],results=[],deadline=Date.now()+90000
 for(const kind of kinds)for(const childRuntime of[bun,node]){
  const s=await listener(kind),rows=[],rounds=childRuntime===bun?12:4
  try{for(let i=0;i<rounds&&Date.now()<deadline;i++){
   let c=await childFD(childRuntime,i%4===0);const record=c.record;c=null;gc();await sleep(2)
   const checks=await probes(s,i%4===0);rows.push({i,child:record,checks,server:s.state(),fdCount:fds().length})
   if(failed(checks))break
  }}finally{await s.stop()}
  results.push({candidate:'fd3-fixed-listener',host,kind,childRuntime:childRuntime===bun?'bun':'node',rows})
 }
 for(const kind of kinds)for(const mode of['destroy-before','destroy-after','gc']){
  const rows=[]
  for(let i=0;i<4&&Date.now()<deadline;i++){
   let c=await childFD(bun,i%2===0);const child=c.record
   if(mode==='destroy-before'){c.channel.destroy();await sleep(1)}
   const s=await listener(kind)
   try{
    const before=await probes(s)
    if(mode==='destroy-after')c.channel.destroy()
    c=null;gc();await sleep(2)
    const after=await probes(s,true)
    rows.push({i,child,listenerFD:s.fd,reusedDirectFD:child.fdAtClose!==null&&child.fdAtClose===s.fd,before,after,server:s.state(),fdCount:fds().length})
    if(failed(before)||failed(after))break
   }finally{await s.stop()}
  }
  results.push({candidate:'fd3-reused-listener',host,kind,mode,rows})
 }
 if(host==='bun')for(const kind of kinds)for(const mode of['single-end-gc','double-end','double-end-gc']){
  const rows=[]
  for(let i=0;i<4&&Date.now()<deadline;i++){
   const file=path.join(dir,`sink-${kind}-${mode}-${i}.bin`);let writer=Bun.file(file).writer();writer.write(new Uint8Array(32));const writerFD=lsofFd(['--',file]);await writer.end()
   const s=await listener(kind)
   try{
    const before=await probes(s);let secondEnd=null
    if(mode!=='single-end-gc'){try{const value=await writer.end();secondEnd={ok:true,type:typeof value}}catch(e){secondEnd={ok:false,...error(e)}}}
    writer=null;if(mode!=='double-end')gc();await sleep(2)
    const after=await probes(s,true)
    rows.push({i,writerFD,listenerFD:s.fd,reusedDirectFD:writerFD!==null&&writerFD===s.fd,secondEnd,before,after,server:s.state(),fdCount:fds().length})
    if(failed(before)||failed(after))break
   }finally{await s.stop()}
  }
  results.push({candidate:'file-sink',host,kind,mode,rows})
 }
 console.log(JSON.stringify({type:'result',host,versions:{node:process.versions.node,bun:process.versions.bun??null},gcAvailable:typeof globalThis.gc==='function'||!!globalThis.Bun?.gc,deadlineReached:Date.now()>=deadline,results}))
}

if(arg('--worker'))await worker()
else{
 const reports=[]
 for(const[host,runtime,args]of[['bun',bun,['--no-env-file']],['node',node,['--expose-gc']]]){
  const child=spawn(runtime,[...args,script,'--worker',host],{cwd:dir,env,stdio:['ignore','pipe','pipe']});let stdout='',stderrBytes=0
  child.stdout.on('data',b=>stdout+=String(b));child.stderr.on('data',b=>stderrBytes+=b.length)
  const timer=setTimeout(()=>child.kill('SIGKILL'),100000),exit=await new Promise(r=>child.once('close',(code,signal)=>r({code,signal})));clearTimeout(timer)
  let report;try{report=stdout.trim().split('\n').map(s=>JSON.parse(s)).findLast(v=>v.type==='result')}catch{}
  const value=report?{...report,workerExit:exit,stderrBytes}:{host,workerExit:exit,stderrBytes,outputParsed:false}
  reports.push(value);writeFileSync(path.join(dir,`${host}-results.json`),JSON.stringify(value,null,2)+'\n')
  console.log(JSON.stringify({host,workerExit:exit,cases:report?.results.length??0,deadlineReached:report?.deadlineReached??null,stderrBytes}))
 }
 const summary={versions:{driverNode:process.versions.node,driverBun:process.versions.bun??null},reports:reports.map(r=>({host:r.host,cases:(r.results??[]).map(c=>({candidate:c.candidate,kind:c.kind,mode:c.mode??null,childRuntime:c.childRuntime??null,rounds:c.rows.length,fd3WriteErrors:c.rows.filter(x=>x.child?.childError).map(x=>x.child.childError),httpFailures:c.rows.filter(x=>failed(x.checks??x.after)||x.before&&failed(x.before)),reusedDirectFD:c.rows.filter(x=>x.reusedDirectFD).length})),workerExit:r.workerExit,deadlineReached:r.deadlineReached,stderrBytes:r.stderrBytes})),scriptSha256:createHash('sha256').update(readFileSync(script)).digest('hex'),scope:'builtins only, loopback only, no project/Codex/Provider'}
 writeFileSync(path.join(dir,'summary.json'),JSON.stringify(summary,null,2)+'\n')
}
