import { spawn } from 'node:child_process'
const bun=process.argv[2], results=[]
for(let i=0;i<12;i++){
  const timeout=i===0
  const source=timeout?"setInterval(()=>{},1000)":"import{writeSync,closeSync}from'node:fs';writeSync(3,'ready\\n');closeSync(3);setInterval(()=>{},1000)"
  const child=spawn(bun,['--no-env-file','-e',source],{detached:true,stdio:['ignore','pipe','pipe','pipe']})
  const channel=child.stdio[3], result={i,pid:child.pid,data:'',stderr:'',fdEnd:false,fdClose:false}
  child.stdout.resume();child.stderr.on('data',b=>result.stderr+=String(b))
  channel.on('data',b=>{result.data+=String(b);process.kill(-child.pid,'SIGTERM')})
  channel.on('end',()=>result.fdEnd=true);channel.on('close',()=>result.fdClose=true)
  if(timeout)setTimeout(()=>process.kill(-child.pid,'SIGTERM'),200)
  await new Promise(resolve=>child.once('close',(code,signal)=>{Object.assign(result,{code,signal});resolve()}))
  if(process.argv.includes('--destroy')&&!result.fdClose)await new Promise(resolve=>{channel.once('close',resolve);channel.destroy()})
  results.push({...result,fdDestroyed:channel.destroyed})
}
console.log(JSON.stringify({parent:process.versions.bun?'bun':'node',results},null,2))
process.exit(0)
