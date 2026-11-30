// 无项目依赖、无Provider：有限FD3/FileSink与HTTP生命周期对照。
import { spawn, spawnSync } from 'node:child_process'
import { createServer, get } from 'node:http'
import { closeSync, openSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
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
function lsofFd(options){try{const r=spawnSync('/usr/sbin/lsof',['-a','-p',String(process.pid),'-F','f',...options],{env,encoding:'utf8',timeout:1000});const matches=[...r.stdout.matchAll(/^f(\d+)/gm)].map(m=>Number(m[1]));return matches[0]??null}catch{return null}}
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


function reserveBelow(target){
 const held=[];if(target===null)return{held,reached:false}
 const file=path.join(dir,'filler.bin');writeFileSync(file,new Uint8Array(1))
 let reached=false
 for(let i=0;i<64;i++){const n=openSync(file,'r');if(n===target){closeSync(n);reached=true;break}if(n>target){closeSync(n);break}held.push(n)}
 return{held,reached}
}
const releaseHeld=held=>{for(const n of held){try{closeSync(n)}catch{}}}
async function poolChecks(s,independent=false){const v={fetch:await fetchProbe(s.port),freshHttp:await httpProbe(s.port)};if(independent)v.independentNode=await nodeProbe(s.port);return v}
const anchor={value:null}
async function bridgeChild() {
 let child=spawn(node,['--expose-gc',path.join(dir,'node-bridge.mjs')],{cwd:dir,env,stdio:['ignore','pipe','pipe']})
 let channel=child.stdout;const record={parentStdoutFD:fd(channel),bridge:null,stderrBytes:0,exitCode:null,signal:null,forced:false};let data=''
 channel.on('data',b=>{if(data.length<2000)data+=String(b)});child.stderr.on('data',b=>record.stderrBytes+=b.length)
 const timer=setTimeout(()=>{record.forced=true;child.kill('SIGKILL')},3000)
 await new Promise(r=>child.once('close',(code,signal)=>{record.exitCode=code;record.signal=signal;r()}));clearTimeout(timer)
 try{record.bridge=JSON.parse(data.trim())}catch{record.parseFailed=true}
 return{record,child,channel}
}
async function crossJobGC(){await sleep(0);const requested=gc();await sleep(12);return requested}
async function worker(){
 const i=Number(arg('--i')),row={candidate:'node-bridge',i,host:'bun',phase:'setup'};let retained=null,reserved=null,s=null
 const finalized={child:false,channel:false},registry=new FinalizationRegistry(k=>{finalized[k]=true})
 try{
  retained=await bridgeChild();row.child=retained.record;anchor.value=retained
  const wc=new WeakRef(retained.child),ws=new WeakRef(retained.channel);registry.register(retained.child,'child');registry.register(retained.channel,'channel')
  reserved=reserveBelow(row.child.parentStdoutFD);s=await listener('http');Object.assign(row,{heldFDs:reserved.held,reusePrepared:reserved.reached,listenerFD:s.fd,reusedDirectFD:s.fd===row.child.parentStdoutFD})
  row.before=await poolChecks(s);row.gcHeldRequested=await crossJobGC();row.held={childAlive:wc.deref()!==undefined,channelAlive:ws.deref()!==undefined,finalized:{...finalized},checks:await poolChecks(s),server:s.state()}
  retained=null;anchor.value=null;row.releasePasses=[]
  for(let pass=0;pass<3;pass++){const gcRequested=await crossJobGC();row.releasePasses.push({pass,gcRequested,childAlive:wc.deref()!==undefined,channelAlive:ws.deref()!==undefined,finalized:{...finalized}})}
  row.after={checks:await poolChecks(s,true),childAlive:wc.deref()!==undefined,channelAlive:ws.deref()!==undefined,finalized:{...finalized},server:s.state(),osListenerFD:lsofFd(['-iTCP:'+s.port,'-sTCP:LISTEN'])};row.phase='done'
 }catch(e){row.error=error(e)}finally{writeFileSync(path.join(dir,`bridge-canary-${i}.json`),JSON.stringify(row,null,2)+'\n');if(s)await s.stop();if(reserved)releaseHeld(reserved.held);retained=null;anchor.value=null}
 console.log(JSON.stringify({type:'result',row}));if(row.error)process.exitCode=1
}
if(arg('--worker'))await worker()
else{
 const rows=[]
 for(let i=0;i<3;i++){
  const child=spawn(bun,['--no-env-file',script,'--worker','bun','--i',String(i)],{cwd:dir,env,stdio:['ignore','pipe','pipe']});let stdout='',stderrBytes=0;child.stdout.on('data',b=>stdout+=String(b));child.stderr.on('data',b=>stderrBytes+=b.length)
  const timer=setTimeout(()=>child.kill('SIGKILL'),12000),workerExit=await new Promise(r=>child.once('close',(code,signal)=>r({code,signal})));clearTimeout(timer)
  let row=null;try{row=stdout.trim().split('\n').map(s=>JSON.parse(s)).findLast(x=>x.type==='result')?.row??null}catch{}
  rows.push({i,workerExit,stderrBytes,row});console.log(JSON.stringify({i,workerExit,stderrBytes,reused:row?.reusedDirectFD??null,heldChildAlive:row?.held?.childAlive??null,afterChildAlive:row?.after?.childAlive??null,afterChannelAlive:row?.after?.channelAlive??null,afterFresh:row?.after?.checks?.freshHttp?.ok??null,afterNode:row?.after?.checks?.independentNode?.ok??null}))
 }
 writeFileSync(path.join(dir,'bridge-canary-results.json'),JSON.stringify({scriptSha256:createHash('sha256').update(readFileSync(script)).digest('hex'),bridgeSha256:createHash('sha256').update(readFileSync(path.join(dir,'node-bridge.mjs'))).digest('hex'),scope:'Bun parent stdio012 only -> Node bridge owns extra3 -> fixed Bun child; builtins/loopback only; no project/Codex/Provider',rows},null,2)+'\n')
}
