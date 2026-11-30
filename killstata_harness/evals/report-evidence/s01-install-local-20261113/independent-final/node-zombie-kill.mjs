import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const base=path.dirname(fileURLToPath(import.meta.url)), bun=path.join(base,'source/runtime/bun')
const results=[]
for(let i=0;i<10;i++){
  const child=spawn(bun,['--no-env-file','-e','process.exit(23)'],{detached:true,stdio:['ignore','pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin'}})
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})))
  const atEnd=new Promise(resolve=>child.stdio[3].once('end',()=>{
    let signalError=null
    try{process.kill(-child.pid,'SIGTERM')}catch(error){signalError=error.code}
    const ps=spawnSync('/bin/ps',['-p',String(child.pid),'-o','stat='],{encoding:'utf8'}).stdout.trim()
    resolve({pid:child.pid,signalError,ps})
  }))
  child.stdout.resume();child.stderr.resume();child.stdio[3].resume()
  results.push({...await atEnd,exit:await closed})
}
const text=JSON.stringify({platform:process.platform,node:process.version,modelCalls:0,results},null,2)+'\n'
writeFileSync(path.join(base,'node-zombie-kill-result.json'),text);console.log(text)
