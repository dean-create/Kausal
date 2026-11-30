import { mkdirSync, readFileSync, readdirSync, lstatSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { build } from "../../apps/web/node_modules/vite/dist/node/index.js"
import react from "../../apps/web/node_modules/@vitejs/plugin-react/dist/index.mjs"
import tailwindcss from "../../apps/web/node_modules/@tailwindcss/vite/dist/index.mjs"
import { chromium } from "../../apps/web/node_modules/playwright-core/index.mjs"
import { loadDemo, validateDemoRecording } from "../../apps/web/src/demo-loader"
import { DEMO_ROOT } from "../../apps/web/src/demo-format"
const root = path.resolve(import.meta.dir, "../.."), dir = import.meta.dir, out = path.join(dir,"dist")
const sha=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex")
const data=path.join(dir,"data"); mkdirSync(data,{recursive:true})
process.env.KILLSTATA_DATA_DIR=data
process.env.DEEPSEEK_API_KEY="fake-independent-review-key"
let providers=0
const upstream=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){providers++;return new Response("offline",{status:503})}})
process.env.UPSTREAM_BASE_URL=`http://127.0.0.1:${upstream.port}/v1`
await build({root:path.join(root,"apps/web"),configFile:false,envDir:path.join(dir,"empty-env"),plugins:[react(),tailwindcss()],build:{outDir:out,emptyOutDir:false},logLevel:"error"})
const localFetch=(async (u:string|URL|Request)=>new Response(readFileSync(path.join(out,String(u))))) as typeof fetch
const loaded=await loadDemo(undefined,localFetch)
const {paths}=await import("../../apps/gateway/src/config"); paths.webDist=out
const {startGateway}=await import("../../apps/gateway/src/http")
const {chromePath}=await import("../../apps/gateway/src/env")
const g=startGateway({port:0})
function tree(d:string):string{const all:string[]=[];const walk=(p:string)=>{for(const n of readdirSync(p).sort()){const q=path.join(p,n),s=lstatSync(q);if(s.isDirectory())walk(q);else all.push(`${path.relative(d,q)}:${s.mode}:${sha(readFileSync(q))}`)}};walk(d);return all.join("\n")}
const before=tree(data), browser=await chromium.launch({executablePath:chromePath(),headless:true})
const checks:any[]=[];function check(name:string,ok:boolean,detail?:unknown){checks.push({name,ok,detail});console.log(JSON.stringify(checks.at(-1)))}
const context=await browser.newContext({viewport:{width:375,height:812}}),page=await context.newPage();const api:string[]=[],errors:string[]=[]
page.on("request",r=>{if(new URL(r.url()).pathname.startsWith("/api/"))api.push(new URL(r.url()).pathname)})
page.on("pageerror",e=>errors.push(String(e)))
await context.addInitScript(()=>{(window as any).__es=0;window.EventSource=new Proxy(window.EventSource,{construct(t,a){(window as any).__es++;return Reflect.construct(t,a)}})})
let badServer:any
try {
 await page.goto(g.launchUrl);await page.getByRole("button",{name:"查看录制演示",exact:true}).waitFor()
 check("welcome actual build no api/worker/provider/write",api.length===0&&g.workers.size===0&&providers===0&&tree(data)===before)
 await page.getByRole("button",{name:"查看录制演示",exact:true}).click();await page.getByRole("button",{name:"继续播放",exact:true}).waitFor()
 check("actual public corpus accepted",await page.getByText(loaded.recording.meta.title,{exact:true}).isVisible(),{files:loaded.manifest.files.length,events:loaded.recording.events.length})
 check("demo no api/EventSource/worker/provider/write",api.length===0&&(await page.evaluate(()=>(window as any).__es))===0&&g.workers.size===0&&providers===0&&tree(data)===before)
 check("readonly actions absent",await page.getByRole("button",{name:/^(发送|上传数据|停止|按此执行|修改方案|提交回答|允许一次|拒绝|重试|从这里换个设定重做)$/}).count()===0)
 check("actual final content and result",await page.getByRole("article").count()===1,{answer:await page.locator(".prose-ks").last().innerText(),articles:await page.getByRole("article").count()})
 await page.getByRole("button",{name:"在画布中查看与比较",exact:true}).click();await page.getByText("选择要比较的模型",{exact:true}).waitFor()
 check("actual result compare no api",api.length===0)
 await page.getByRole("button",{name:"退出演示",exact:true}).click();await page.getByRole("button",{name:"查看录制演示",exact:true}).waitFor();await page.waitForTimeout(3100)
 check("exit waits past full replay without effects",api.length===0&&providers===0&&tree(data)===before&&errors.length===0,errors)
 const rec=structuredClone(loaded.recording);rec.events=[{t:0,ev:{seq:1,type:"interaction.requested",interaction:{id:"bad-approval",kind:"permissions",threadId:rec.meta.thread,turnId:"bad-turn",reason:{broken:true}}}}] as any
 let accepted=true;try{validateDemoRecording(rec)}catch{accepted=false}
 check("malformed permissions.reason rejected before playback",!accepted)
 const bytes=Buffer.from(JSON.stringify(rec)),manifest={...loaded.manifest,recording:{path:"recording.json",bytes:bytes.length,sha256:sha(bytes)}}
 badServer=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req){const u=new URL(req.url);if(u.pathname===`${DEMO_ROOT}/manifest.json`)return Response.json(manifest);if(u.pathname===`${DEMO_ROOT}/recording.json`)return new Response(bytes,{headers:{"content-type":"application/json"}});const f=path.join(out,u.pathname==="/"?"index.html":u.pathname);return new Response(Bun.file(f))}})
 const bad=await context.newPage(),badErrors:string[]=[];bad.on("pageerror",e=>badErrors.push(String(e)));bad.on("console",m=>{if(m.type()==="error")badErrors.push(m.text())})
 await bad.goto(`http://127.0.0.1:${badServer.port}/?ks-demo=1`);await bad.waitForTimeout(2000)
 check("malformed permissions.reason shows alert without blank screen",badErrors.length===0&&(await bad.getByRole("alert").filter({hasText:"录制交互说明不合法"}).count())===1&&(await bad.locator("#root").innerText()).length>0,{errors:badErrors,alert:await bad.getByRole("alert").count(),root:await bad.locator("#root").innerText()})
 writeFileSync(path.join(dir,"evidence-fixed.json"),JSON.stringify(checks,null,2))
}finally{await browser.close();for(const w of g.workers.values())await w.stopAndWait();g.stop();upstream.stop(true);badServer?.stop(true)}
