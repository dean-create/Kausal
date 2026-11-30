import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dir, '../..')
const base = import.meta.dir
const source = path.join(base, 'source'), install = path.join(base, 'install'), data = path.join(base, 'data')
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')
const target = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu'}`
const write = (file: string, body: string, mode = 0o644) => { const full = path.join(source, file); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, body); chmodSync(full, mode) }
const sourceHashes = Object.fromEntries(['cli','locks','start','process-group','runtime','activation'].map(n => [n, sha(readFileSync(path.join(root, `packages/launcher/src/${n}.ts`)))]))
if (existsSync(source)) throw new Error('Use a fresh probe directory')
mkdirSync(source); mkdirSync(data)
write('apps/gateway/src/main.js', `import { writeFileSync,writeSync,closeSync } from 'node:fs';
const s=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){return new Response('synthetic-no-model')}});
const origin='http://127.0.0.1:'+s.port;
writeFileSync(process.env.KILLSTATA_DATA_DIR+'/gateway-'+process.pid+'.json',JSON.stringify({pid:process.pid,origin}));
writeSync(3,JSON.stringify({schema:'killstata_gateway_ready',version:1,pid:process.pid,origin,launchUrl:origin+'/?token=synthetic_orphan_probe'})+'\\n');closeSync(3);
setInterval(()=>{},1000);
`)
write('runtime/uv', `#!/bin/sh
set -eu
if [ "$1" = "--version" ]; then echo 'uv 0.11.26 (fixture ${target})'; exit 0; fi
if [ "$1" = "venv" ]; then
for last do :; done
/bin/mkdir -p "$last/bin"
/bin/cat > "$last/bin/python" <<'PY'
#!/bin/sh
echo 'KILLSTATA_RUNTIME_HEALTH={"version":[3,12,13],"packages":{"synthetic":"1.0"}}'
PY
/bin/chmod 755 "$last/bin/python"
fi
`, 0o755)
write('licenses/uv-NOTICE.md', 'Synthetic probe fixture only\n')
write('.cache/npm-codex/node_modules/.bin/codex', '#!/bin/sh\nexit 77\n', 0o755)
write('codex.lock', 'runtime=npm:@openai/codex@0.166.0\n')
write('.cache/npm-codex/node_modules/@openai/codex/package.json', JSON.stringify({name:'@openai/codex',version:'0.166.0',optionalDependencies:{[`@openai/codex-${process.platform}-${process.arch}`]:`npm:@openai/codex@0.166.0-${process.platform}-${process.arch}`}}))
write(`.cache/npm-codex/node_modules/@openai/codex-${process.platform}-${process.arch}/package.json`,JSON.stringify({name:'@openai/codex',version:`0.166.0-${process.platform}-${process.arch}`,os:[process.platform],cpu:[process.arch]}))
for(const p of ['apps/gateway/hooks/delivery-gate.ts','apps/web/dist/index.html','engine/src/killstata_econometrics_engine/__init__.py']) write(p,'synthetic fixture\n')
write('start.sh','#!/bin/sh\nexit 77\n',0o755)
write('engine/requirements.lock','synthetic==1.0\n')
copyFileSync(process.execPath,path.join(source,'runtime/bun'));chmodSync(path.join(source,'runtime/bun'),0o755)
const walk=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)])
const files=walk(source).map(f=>{const b=readFileSync(f);return {path:path.relative(source,f).split(path.sep).join('/'),size:b.length,sha256:sha(b),mode:f.endsWith('/bun')||f.endsWith('/uv')||f.endsWith('/codex')||f.endsWith('/start.sh')?0o755:0o644}})
const manifest={schema:'killstata_release',version:1,platform:process.platform,arch:process.arch,entrypoint:'apps/gateway/src/main.js',bun:{path:'runtime/bun',version:Bun.version},codex:{path:'.cache/npm-codex/node_modules/.bin/codex',version:'0.166.0',platformPackage:`@openai/codex-${process.platform}-${process.arch}`},python:{status:'bootstrap_required',requestedVersion:'3.12',requirements:'engine/requirements.lock',requirementsSha256:sha(readFileSync(path.join(source,'engine/requirements.lock'))),provisioner:{kind:'uv',path:'runtime/uv',version:'0.11.26',target,notice:'licenses/uv-NOTICE.md'}},files}
const bytes=JSON.stringify(manifest);write('release-manifest.json',bytes)
const digest=sha(bytes), bundle=path.join(base,'launcher.mjs')
const built=await Bun.build({entrypoints:[path.join(root,'packages/launcher/src/cli.ts')],target:'node',format:'esm',packages:'bundle'})
if(!built.success)throw new Error(built.logs.join('\n'))
await Bun.write(bundle,built.outputs[0]!)
const node=Bun.which('node')!, common=['--install-dir',install,'--data-dir',data,'--no-open'], env={PATH:'/usr/bin:/bin'}
let first:any, second:any
const waitFor=async(test:()=>boolean,label:string)=>{const start=Date.now();while(!test()){if(Date.now()-start>20000)throw new Error('Timed out '+label);await Bun.sleep(20)}}
const running=(pid:number)=>{const r=spawnSync('/bin/ps',['-p',String(pid),'-o','stat='],{encoding:'utf8'});return r.status===0&&r.stdout.trim().length>0&&!r.stdout.trim().startsWith('Z')}
const children:any[]=[]
const launch=(args:string[])=>{let out='',err='';const c=spawn(node,[bundle,...args],{env,cwd:base,stdio:['ignore','pipe','pipe']});c.stdout.on('data',b=>out+=b);c.stderr.on('data',b=>err+=b);const closed=new Promise(resolve=>c.once('close',(code,signal)=>resolve({code,signal})));return {c,closed,output:()=>({out,err})}}
try {
  first=launch(['run','--from',source,'--manifest-sha',digest,...common]);children.push(first)
  await waitFor(()=>first.output().out.includes('KillStata 已启动'),'first ready')
  const runLock=JSON.parse(readFileSync(path.join(install,'.run.lock'),'utf8'))
  const firstService=JSON.parse(readFileSync(path.join(data,readdirSync(data).find(n=>n.startsWith('gateway-'))!),'utf8'))
  first.c.kill('SIGKILL');await first.closed
  await waitFor(()=>running(firstService.pid),'orphan present')
  const repair=spawnSync(node,[bundle,'repair','--install-dir',install,'--data-dir',data],{env,cwd:base,encoding:'utf8'})
  const lockAfterRepair=existsSync(path.join(install,'.run.lock'))
  second=launch(['run',...common]);children.push(second)
  await waitFor(()=>second.output().out.includes('KillStata 已启动')||second.output().err.includes('already'),'second result')
  const serviceFiles=readdirSync(data).filter(n=>n.startsWith('gateway-'))
  const servicePids=serviceFiles.map(n=>JSON.parse(readFileSync(path.join(data,n),'utf8')).pid)
  const result={sourceHashes,firstLauncherPid:first.c.pid,runLock,orphanAliveBeforeRepair:running(firstService.pid),repair:{status:repair.status,stdout:repair.stdout.trim(),stderr:repair.stderr.trim()},lockAfterRepair,secondStarted:second.output().out.includes('KillStata 已启动'),servicePids,serviceAlive:servicePids.map(running),modelCalls:0}
  writeFileSync(path.join(base,'orphan-run-result.json'),JSON.stringify(result,null,2)+'\n')
  console.log(JSON.stringify(result,null,2))
} finally {
  for(const child of children){if(child.c.exitCode===null&&child.c.signalCode===null)child.c.kill('SIGINT');await Promise.race([child.closed,Bun.sleep(7000)])}
  for(const name of readdirSync(data).filter(n=>n.startsWith('gateway-'))){const pid=JSON.parse(readFileSync(path.join(data,name),'utf8')).pid;try{process.kill(-pid,'SIGKILL')}catch{}}
  await Bun.sleep(200)
}
