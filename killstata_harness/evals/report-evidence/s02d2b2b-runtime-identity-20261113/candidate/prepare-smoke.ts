import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync, openSync, closeSync, readSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
const root=process.cwd(), base=path.join(root,'.cache/s02d2b2b-runtime-identity-20261113'), target=path.join(base,'source')
const signature=(f:string)=>{const s=lstatSync(f,{bigint:true});return[s.dev,s.ino,s.size,s.mode,s.mtimeNs,s.ctimeNs].map(String).join(':')}
const hash=(f:string)=>{const h=createHash('sha256'),fd=openSync(f,'r'),b=Buffer.alloc(1024*1024);try{for(;;){const n=readSync(fd,b);if(!n)break;h.update(b.subarray(0,n))}return h.digest('hex')}finally{closeSync(fd)}}
const name=`@openai/codex-${process.platform}-${process.arch}`,triple=`${process.arch==='arm64'?'aarch64':'x86_64'}-${process.platform==='darwin'?'apple-darwin':'unknown-linux-musl'}`
const files=['.cache/npm-codex/node_modules/@openai/codex/package.json','.cache/npm-codex/node_modules/@openai/codex/bin/codex.js',`.cache/npm-codex/node_modules/${name}/package.json`,`.cache/npm-codex/node_modules/${name}/vendor/${triple}/bin/codex`]
const records=[]
for(const rel of files){const f=path.join(root,rel),before=signature(f),sha256=hash(f),dest=path.join(target,rel);mkdirSync(path.dirname(dest),{recursive:true});copyFileSync(f,dest,constants.COPYFILE_FICLONE);if(signature(f)!==before||hash(f)!==sha256||hash(dest)!==sha256)throw Error('public asset changed during copy');records.push({rel,sha256,sourceStat:before,copyBytes:statSync(dest).size})}
const rel='.cache/npm-codex/node_modules/.bin/codex', f=path.join(root,rel), before=signature(f), link=readlinkSync(f);mkdirSync(path.dirname(path.join(target,rel)),{recursive:true});symlinkSync(link,path.join(target,rel));if(signature(f)!==before||readlinkSync(f)!==link)throw Error('launcher changed during copy')
const baseline=JSON.parse(readFileSync(path.join(base,'baseline.json'),'utf8')).files
for(const[name,sha256]of Object.entries(baseline))if(hash(path.join(root,name))!==sha256)throw Error('real source baseline changed')
writeFileSync(path.join(base,'smoke-public-copy.json'),JSON.stringify({records,launcher:{rel,sourceStat:before,link},method:'COPYFILE_FICLONE hint; no install or source mutation'},null,2)+'\n')
console.log(JSON.stringify({publicAssetsCopied:records.length,launcherCopied:true,sourceStable:true}))
