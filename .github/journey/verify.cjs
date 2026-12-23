const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process')
const {chromium}=require('playwright-core')
const dir=process.cwd(), data=path.join(dir,'study.xlsx')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
let stage='start',ctx, page, key, excel, service
function step(s){console.log('CHECK '+s);stage=s}
async function until(fn,ms=30000){const end=Date.now()+ms;while(Date.now()<end){const r=await fn();if(r)return r;await sleep(500)}throw Error('timeout')}
const btn=name=>page.getByRole('button',{name,exact:true}).first()
function diag(text){
 const pub=`-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAwicWoH5W53gZOy8d8mTK
iM0iCGEgYsaA5H/GeAA9Q5NNUxZ103vfT3N8IPDVsrZlIpqh7M4Y8+rWZO+c/MkY
kZTZK6DEZhwfwQQhV1Y9pfgUloR5OPAOtD0x1uLYq8L1B85fc7v+yRlqg8NGaIVn
6QWH9vcghcL4f3ztEGF8IljR2iYcggbVNTRaumeTxRsA5fjwyyiGenrpGKcua0a5
5YhcvjSWvmcvbIE5wnMYO60TijQeXIiqxkyCCiz4tU7vLonSvxjDvOo1+eEckMMu
noaxMJm8zY/dU9+QWYdDZ7K/n8F+j2p6+YCGrJ+7NU1ybywBPpzoa3zH4cS9766z
NKQT5/1+1Frl1pHoTr6KgSnZVVKoHRd4CTJPnfaGhYMeKU4hg3JXC8SEfW+CerE7
sKBM3jc+B42Rr3GpFJklu7GLeyZ7YtRzhYdZbmlbb0OcF4vPI1gTZCtxxxH612Ei
foIJkkyCaQxmcaOj5aR5o2EXCxJEOJrMECZDXpscdrZJAgMBAAE=
-----END PUBLIC KEY-----
`
 const k=crypto.randomBytes(32),iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',k,iv)
 const ct=Buffer.concat([c.update(text.slice(-2800).replaceAll(key||'__none__','[key]')),c.final()])
 console.log('PRIVATE '+Buffer.concat([crypto.publicEncrypt(pub,k),iv,c.getAuthTag(),ct]).toString('base64'))
}
async function run(){
 step('launch visible Edge')
 const edge=path.join(process.env['ProgramFiles(x86)'],'Microsoft/Edge/Application/msedge.exe')
 const profile=path.join(dir,'EdgeProfile')
 ctx=await chromium.launchPersistentContext(profile,{executablePath:edge,headless:false,acceptDownloads:true,locale:'zh-CN',viewport:{width:1440,height:900}})
 page=ctx.pages()[0]||await ctx.newPage()
 page.setDefaultTimeout(15000)
 step('open published release')
 await page.goto('https://github.com/dean-create/Kausal/releases/tag/v0.2.18',{waitUntil:'domcontentloaded'})
 const asset=page.locator('a[href$="/v0.2.18/Kausal-Setup-x64.exe"]').first()
 const exe=path.join(dir,'Kausal-Setup-x64.exe')
 step('download setup in Edge')
 const [download]=await Promise.all([page.waitForEvent('download',{timeout:60000}),asset.click()])
 await download.saveAs(exe)
 if(crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex')!=='8855114da94a8186139c7430c7aa6dccf7b4029ab20827eac29daf00ce519ebe')throw Error('digest')
 step('verified download; run per-user installer')
 const setup=cp.spawn(exe,['/CURRENTUSER','/SILENT','/NORESTART','/SUPPRESSMSGBOXES'],{stdio:'ignore'})
 if(await new Promise(r=>setup.on('exit',r))!==0)throw Error('install')
 const shortcut=path.join(process.env.USERPROFILE,'Desktop','Kausal.lnk')
 if(!fs.existsSync(shortcut))throw Error('shortcut')
 function launch(){cp.execFileSync('powershell.exe',['-NoProfile','-Command','Start-Process -FilePath ([IO.Path]::Combine($env:USERPROFILE,"Desktop","Kausal.lnk"))'],{stdio:'ignore'})}

 step('open desktop shortcut')
 launch()
 const lock=path.join(process.env.LOCALAPPDATA,'Kausal','.run.lock')
 const owner=()=>{try{return JSON.parse(fs.readFileSync(lock,'utf8'))}catch{return null}}
 await until(()=>owner()?.pid,45000)
 step('first startup and repeat click')
 const pid=owner().pid
 launch()
 await until(()=>owner()?.reopen,200000)
 if(pid!==owner().pid)throw Error('duplicate')
 step('default browser authenticated landing')
 await sleep(4000)
 const title=()=>cp.execFileSync('powershell.exe',['-NoProfile','-Command',"(Get-Process msedge -ErrorAction SilentlyContinue).MainWindowTitle"],{encoding:'utf8'}).includes('Kausal')
 console.log('DIAG Edge windows before reopen',title())
 launch();await sleep(4500)
 if(pid!==owner()?.pid)throw Error('duplicate')
 step('same launcher after repeated shortcut')
 const root=cp.execFileSync('powershell.exe',['-NoProfile','-Command',"(New-Object -ComObject WScript.Shell).CreateShortcut([IO.Path]::Combine($env:USERPROFILE,'Desktop','Kausal.lnk')).TargetPath"],{encoding:'utf8'}).trim()
 const app=path.dirname(root),runtime=path.join(process.env.LOCALAPPDATA,'Kausal','runtime')
 const envs=path.join(runtime,'environments')
 const py=path.join(envs,fs.readdirSync(envs).find(k=>fs.existsSync(path.join(envs,k,'ready.json'))),'venv','Scripts','python.exe')
 const ready=path.join(dir,'ready.json')
 const manifest=JSON.parse(fs.readFileSync(path.join(app,'release-manifest.json'),'utf8'))
 step('test candidate Gateway with installed runtime')
 const candidate=path.join(app,'apps/gateway/src/candidate.js')
 fs.copyFileSync(path.join(dir,'candidate.js'),candidate)
 const env={...process.env,KAUSAL_APP_ROOT:app,KAUSAL_RUNTIME_DIR:runtime,KAUSAL_PYTHON:py,KAUSAL_DATA_DIR:path.join(dir,'isolated-data'),KAUSAL_READY_FILE:ready,PORT:'3091'}
 step('open installed Gateway in controlled Edge')
 service=cp.spawn(path.join(app,manifest.bun.path),['--no-env-file',candidate],{cwd:app,env,stdio:'ignore'})
 await until(()=>fs.existsSync(ready),20000)
 const boot=JSON.parse(fs.readFileSync(ready,'utf8'))
 fs.unlinkSync(ready)
 if(boot.pid!==service.pid||boot.origin!=='http://127.0.0.1:3091'||new URL(boot.launchUrl).origin!==boot.origin)throw Error('origin')
 page=await ctx.newPage();page.setDefaultTimeout(14000)
 await page.goto(boot.launchUrl)
 await btn('使用自己的模型开始').waitFor()
 step('check browser session after closing tab')
 await page.close();page=await ctx.newPage();page.setDefaultTimeout(14000);await page.goto(boot.origin)
 await btn('使用自己的模型开始').click()
 step('new user settings')
 await page.locator('button[aria-label="模型设置"]').first().click()
 await page.locator('nav[aria-label="设置分类"]').getByText('模型',{exact:true}).click()
 if(!await btn('配置 Agnes AI').isVisible())await page.getByText('更多模型提供商',{exact:true}).first().click()
 await btn('配置 Agnes AI').click()
 step('read encrypted fixture')
 const secret=JSON.parse(fs.readFileSync('transport.json','utf8'))
 fs.unlinkSync('transport.json')
 const res=await fetch(secret.url,{signal:AbortSignal.timeout(30000)})
 if(!res.ok){console.log('STATUS transport',res.status);throw Error('transport')}
 const buf=Buffer.from(await res.text(),'base64')
 const decipher=crypto.createDecipheriv('aes-256-gcm',Buffer.from(secret.key,'hex'),buf.subarray(0,12))
 decipher.setAuthTag(buf.subarray(12,28))
 const payload=JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)),decipher.final()]))
 key=payload.key;excel=Buffer.from(payload.xlsx,'base64')
 if(crypto.createHash('sha256').update(excel).digest('hex')!==payload.sha)throw Error('input')
 fs.writeFileSync(data,excel)
 step('configure Agnes in model settings')
 if(new URL(page.url()).origin!=='http://127.0.0.1:3091')throw Error('origin')
 await page.getByPlaceholder('粘贴 API 密钥',{exact:true}).first().fill(key)
 await btn('测试连接').click()
 await page.getByText(/模型列表读取成功/).first().waitFor({timeout:30000})
 step('select Agnes model')
 await page.getByLabel('选择模型',{exact:true}).first().selectOption('agnes-3.0-flash')
 await btn('保存设置').click()
 await page.getByText(/已保存，下一次对话生效|当前使用/).first().waitFor()
 await btn('返回研究').click()
 step('upload Excel')
 await page.locator('input[type=file][accept*=".xlsx"]').first().setInputFiles(data)
 step('confirm Excel sheet')
 page.on('response',response=>{if(response.status()>=400&&response.url().startsWith('http://127.0.0.1:3091/api/'))console.log('STATUS app',response.status())})
 await until(async()=>{
   const err=page.getByText('无法读取',{exact:true}).first()
   if(await err.isVisible()){await err.click();await sleep(300);diag(await page.getByRole('dialog').last().innerText());throw Error('read')}
   return btn('确认读取方式').isVisible()
 },95000)
 const sheet=page.getByText(payload.sheet,{exact:true}).first()
 if(await sheet.isVisible())await sheet.click()
 await btn('确认读取方式').click()
 await btn('确认读取方式').waitFor({state:'hidden'})
 step('send empirical question')
 await page.getByLabel('研究问题',{exact:true}).first().fill(payload.prompt)
 await btn('发送').click()
 step('wait for specification')
 let failures=0;let lastStep=Date.now()
 let approved=false
 await until(async()=>{
   const choice=page.locator('label').filter({hasText:'确认，按此规格执行'}).first()
   if(await choice.isVisible()&&!approved){
     const txt=await page.locator('body').innerText()
     if(!payload.cols.every(c=>txt.includes(c)))throw Error('spec')
     await choice.click();await btn('提交回答').click();approved=true;step('specification confirmed')
   }
   const text=await page.locator('body').innerText()
   if(/重试|网络连接失败|余额不足|限流/.test(text)&&++failures>15)throw Error('turn')
   if(/前置安全钩子没有正常完成/.test(text)){diag(text);throw Error('hook')}
   if(Date.now()-lastStep>70000){diag(text);lastStep=Date.now()}
   return approved&&/查看结果|已复现|下载复现包/.test(text)
 },270000)
 step('inspect delivery')
 const view=btn('查看结果');if(await view.isVisible())await view.click()
 const tab=page.getByText('产物',{exact:true}).first()
 if(await tab.isVisible())await tab.click()
 const pack=page.getByText(/下载复现包|完整研究复现包/).first()
 await pack.waitFor({timeout:60000})
 const [result]=await Promise.all([page.waitForEvent('download',{timeout:60000}),pack.click()])
 await result.saveAs(path.join(dir,'result.zip'))
 step('check exported package')
 cp.execFileSync('python',['-c',payload.check.replace(' for t in obj.get',` c=obj.get("coefficients")
 if isinstance(c,dict) and "did" in c.get("names",[]):return int(obj.get("nobs",0))==4709 and abs(float(c["estimate"][c["names"].index("did")])+0.00569157559007557)<1e-7
 for t in obj.get`)],{stdio:'ignore'})
 step('PASS')
}
run().catch(async e=>{
 if(page&&!page.isClosed()&&stage!=='configure Agnes in model settings')diag(await page.locator('body').innerText({timeout:2000}).catch(()=>'')) 
 console.log('DIAG',String(e.stack).match(/verify.cjs:[0-9]+/)?.[0],['ENOENT','ETIMEDOUT','ECONNRESET','403','404','closed','Timeout','net::','executable','denied','Target page','interrupted','cancel'].filter(x=>e.message.includes(x)).join(','))
 console.log('FAILED '+stage+' '+(e.name==='TimeoutError'?'timeout':/^(timeout|install|digest|shortcut|duplicate|transport|input|spec)$/.test(e.message)?e.message:'operation'))
 if(page&&!page.isClosed()){
  const t=await page.locator('body').innerText({timeout:3000}).catch(()=>'')
  console.log('UI markers '+['使用自己的模型开始','设置','配置','测试连接','模型列表读取成功','已保存','当前使用','确认读取方式','无法','失败','错误','重试','拒绝','超时','额度','未授权','需要你确认','提交回答','确认主规格','主规格卡','已复现','产物','下载复现包','运行中','暂停','允许一次','本次允许','等待','401','403','429','502','503','sandbox','Windows','Python','Codex','未找到','请求失败','网络','已有','选择项目','提交','问题','欢迎'].filter(s=>t.includes(s)).join(','))
 }
 process.exitCode=1
}).finally(async()=>{service?.kill();await ctx?.close().catch(()=>{});process.exit(process.exitCode||0)})
