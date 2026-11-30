import { spawn } from 'node:child_process'
const bun='/Users/cw/.bun/bin/bun',env={PATH:'/Users/cw/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin',HOME:process.env.HOME,NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost'}
let child=spawn(bun,['--no-env-file','--eval',`import{writeSync,closeSync}from'node:fs';writeSync(3,'ready\\n');closeSync(3);setInterval(()=>{},1000)`],{env,detached:true,stdio:['ignore','pipe','pipe','pipe']})
let channel=child.stdio[3];const record={runtime:'node-bridge-to-bun',ready:false,fd3:channel._handle?.fd??null,fdClosed:false,childExited:false,forced:false}
const kill=()=>{try{process.kill(-child.pid,'SIGTERM')}catch{}}
child.stdout.resume();child.stderr.resume();channel.on('data',()=>{record.ready=true;kill()});channel.on('close',()=>record.fdClosed=true)
const timer=setTimeout(kill,900),force=setTimeout(()=>{record.forced=true;try{process.kill(-child.pid,'SIGKILL')}catch{};channel.destroy()},1400)
await new Promise(resolve=>child.once('close',()=>{record.childExited=true;resolve()}));clearTimeout(timer);clearTimeout(force)
channel.destroy();channel=null;child=null;await new Promise(r=>setTimeout(r,0));globalThis.gc?.();await new Promise(r=>setTimeout(r,12));process.stdout.write(JSON.stringify(record)+'\n')
