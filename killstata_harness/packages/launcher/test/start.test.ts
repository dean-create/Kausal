import { afterAll, afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { pythonBin, runtimeDir } from "../../../apps/gateway/src/env"
import type { ReadyRelease } from "../src/runtime"

const root = path.resolve(import.meta.dir, "../../.."), cache = path.join(root, ".cache")
mkdirSync(cache, { recursive: true })
const base = mkdtempSync(path.join(cache, "start-api-")), cases: string[] = []
let original: { manifest: string; entry: Buffer; directory: string } | undefined
let nodeModule: string
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const running = (pid: number) => {
  const r = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" })
  return r.status === 0 && r.stdout.trim().length > 0 && !r.stdout.trim().startsWith("Z")
}

afterEach(() => {
    if (original) {
      writeFileSync(path.join(original.directory, "apps/gateway/src/main.js"), original.entry)
      writeFileSync(path.join(original.directory, "release-manifest.json"), original.manifest)
    }
    for (const dir of cases.splice(0)) rmSync(dir, { recursive: true, force: true })
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

async function fixture(entry?: string) {
  expect(existsSync(path.join(root, "packages/launcher/src/start.ts")), "prepared process launcher is missing").toBe(true)
  if (!original) {
    const { buildRelease } = await import("../../../scripts/release")
    const directory = path.join(base, "release")
    await buildRelease({ outDir: directory, bunNoticePath: path.join(root, "licenses", `Bun-v${Bun.version}-LICENSE.md`) })
    original = { directory, manifest: readFileSync(path.join(directory, "release-manifest.json"), "utf8"), entry: readFileSync(path.join(directory, "apps/gateway/src/main.js")) }
    const bundle = await Bun.build({ entrypoints: [path.join(root, "packages/launcher/src/start.ts")], target: "node", format: "esm", packages: "bundle" })
    expect(bundle.success).toBe(true)
    nodeModule = path.join(base, "start.mjs"); await Bun.write(nodeModule, bundle.outputs[0]!)
  }
  const manifest = JSON.parse(original.manifest)
  if (entry !== undefined) {
    const bytes = Buffer.from(entry); writeFileSync(path.join(original.directory, manifest.entrypoint), bytes)
    const asset = manifest.files.find((f: any) => f.path === manifest.entrypoint)
    asset.size = bytes.length; asset.sha256 = sha(bytes)
    writeFileSync(path.join(original.directory, "release-manifest.json"), JSON.stringify(manifest))
  }
  const caseRoot = mkdtempSync(path.join(base, "data 中文 space ")); cases.push(caseRoot)
  const dataRoot = path.join(caseRoot, "data"); mkdirSync(dataRoot)
  // 本切片只验证进程启动，显式复用开发Python；独立bootstrap由runtime测试与主集成验证。
  const ready: ReadyRelease = {
    status: "runtime_ready", environmentId: "d".repeat(64), environmentDir: path.dirname(path.dirname(pythonBin())), runtimeRoot: runtimeDir(), python: pythonBin(),
    release: { status: "assets_installed", id: sha(readFileSync(path.join(original.directory, "release-manifest.json"))), directory: original.directory, manifest },
  }
  return { ready, dataRoot, caseRoot }
}

// 启动器的运行宿主是Node；Bun 1.3.14连续额外stdio管道有独立EPIPE复现，不能代替消费端。
async function runNode(f: Awaited<ReturnType<typeof fixture>>, body: string) {
  const script = path.join(f.caseRoot, "node-case.mjs")
  writeFileSync(script, `import assert from 'node:assert/strict';import{spawnSync}from'node:child_process';import{existsSync,readFileSync,writeFileSync,rmSync}from'node:fs';const{startPreparedRelease}=await import(${JSON.stringify(pathToFileURL(nodeModule).href)});const ready=JSON.parse(process.argv[2]),dataRoot=process.argv[3],services=[];const running=pid=>{const r=spawnSync('/bin/ps',['-p',String(pid),'-o','stat='],{encoding:'utf8'});return r.status===0&&!!r.stdout.trim()&&!r.stdout.trim().startsWith('Z')};const groupRunning=pid=>spawnSync('/bin/ps',['-axo','pgid=,stat='],{encoding:'utf8'}).stdout.split('\\n').some(line=>{const[group,state]=line.trim().split(/\\s+/);return Number(group)===pid&&state&&!state.startsWith('Z')});const start=async(options={})=>{const service=await startPreparedRelease(ready,{dataRoot,port:0,...options});services.push(service);return service};try{${body}\nconsole.log(JSON.stringify({passed:true}))}finally{for(const service of services)await service.stop()}`)
  const child = Bun.spawn([Bun.which("node")!, script, JSON.stringify(f.ready), f.dataRoot], { env: { PATH: "/usr/bin:/bin", DEEPSEEK_API_KEY: "SYNTHETIC-START-ONLY" }, stdout: "pipe", stderr: "pipe" })
  try {
    const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code, error).toBe(0); expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ passed: true })
  } finally { child.kill("SIGTERM"); await child.exited }
}

function fakeEntry(body: string) {
  return `import { writeSync, closeSync } from 'node:fs';\nconst origin='http://127.0.0.1:12345';\nconst value={schema:'killstata_gateway_ready',version:1,pid:process.pid,origin,launchUrl:origin+'/?token=synthetic_ready_token'};\n${body}\nsetInterval(()=>{},1000);\n`
}

test("文件就绪的 Launcher 可为丢失会话的浏览器重新领取一次性链接", async () => {
  const f = await fixture()
  await runNode(f, `const service=await start({readyMode:'file'});
    const open = (url) => fetch(url,{redirect:'manual'});
    assert.equal((await open(service.launchUrl)).status,302);
    assert.equal((await open(service.launchUrl)).status,401);
    const fresh=await service.renewLaunchUrl();
    assert.notEqual(fresh,service.launchUrl);
    const response=await open(fresh); assert.equal(response.status,302);
    assert.match(response.headers.get('set-cookie'),/HttpOnly/);
    assert.equal((await open(fresh)).status,401);
    const fromExistingBrowser=await service.renewLaunchUrl();
    const cookie=response.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(fromExistingBrowser,{redirect:'manual',headers:{cookie}})).status,302);
    assert.equal((await open(fromExistingBrowser)).status,401);`)
}, 20000)

test("Node消费者通过真实Gateway的FD就绪，认证一次性链接并真正停止worker", async () => {
  const f = await fixture()
  const bundled = await Bun.build({ entrypoints: [path.join(root, "packages/launcher/src/start.ts")], target: "node", format: "esm", packages: "bundle" })
  expect(bundled.success).toBe(true)
  const moduleFile = path.join(f.caseRoot, "start.mjs"); await Bun.write(moduleFile, bundled.outputs[0]!)
  let modelCalls = 0
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { modelCalls++; return new Response("no model calls expected", { status: 503 }) } })
  const driver = `import { spawnSync } from 'node:child_process';\nconst { startPreparedRelease }=await import(${JSON.stringify(pathToFileURL(moduleFile).href)});\nconst messages=[]; const service=await startPreparedRelease(JSON.parse(process.argv[2]),{dataRoot:process.argv[3],port:0,onOutput:(text)=>messages.push(text)});\nlet workers=[];\ntry {\n const before=await fetch(service.origin+'/api/health'); if(before.status!==401)throw new Error('auth missing');\n const auth=await fetch(service.launchUrl,{redirect:'manual'}); if(auth.status!==302)throw new Error('launch auth failed');\n if((await fetch(service.launchUrl,{redirect:'manual'})).status!==401)throw new Error('launch token reusable');\n const headers={origin:service.origin,cookie:auth.headers.get('set-cookie').split(';')[0],'content-type':'application/json'};\n const ws=await (await fetch(service.origin+'/api/workspaces',{method:'POST',headers,body:JSON.stringify({name:'start test'})})).json();\n const thread=await fetch(service.origin+'/api/workspaces/'+ws.id+'/threads',{method:'POST',headers,body:'{}'}); if(thread.status!==201)throw new Error('worker not ready');\n const rows=spawnSync('/bin/ps',['-axo','pid=,ppid='],{encoding:'utf8'}).stdout.trim().split('\\n').map(line=>line.trim().split(/\\s+/).map(Number));\n const owned=new Set([service.pid]);for(let changed=true;changed;){changed=false;for(const [pid,ppid]of rows)if(owned.has(ppid)&&!owned.has(pid)){owned.add(pid);changed=true}}\n workers=[...owned].filter(pid=>pid!==service.pid);if(!workers.length)throw new Error('no real worker observed');\n} finally {await service.stop()}\nconst exited=await service.exited;\nconst stillRunning=(pid)=>{const r=spawnSync('/bin/ps',['-p',String(pid),'-o','stat='],{encoding:'utf8'});return r.status===0&&r.stdout.trim()&&!r.stdout.trim().startsWith('Z')};\nif([service.pid,...workers].some(stillRunning))throw new Error('owned process remains');\nif(messages.join('').includes('token=')||messages.join('').includes('已启动，请打开'))throw new Error('duplicate token output');\nconsole.log(JSON.stringify({origin:service.origin,pid:service.pid,workers:workers.length,exited,tokenFiltered:true}));\n`
  const script = path.join(f.caseRoot, "driver.mjs"); writeFileSync(script, driver)
  const node = Bun.which("node")!; expect(node).toBeTruthy()
  const child = Bun.spawn([node, script, JSON.stringify(f.ready), f.dataRoot], { env: { PATH: "/usr/bin:/bin", DEEPSEEK_API_KEY: "SYNTHETIC-START-ONLY", UPSTREAM_BASE_URL: `http://127.0.0.1:${upstream.port}/v1` }, stdout: "pipe", stderr: "pipe" })
  try {
    const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code, error).toBe(0)
    const result = JSON.parse(out.trim().split("\n").at(-1)!)
    expect(result.workers).toBeGreaterThan(0); expect(result.tokenFiltered).toBe(true)
    expect(modelCalls).toBe(0)
  } finally { child.kill("SIGTERM"); await child.exited; upstream.stop(true) }
}, 90000)

test("端口被占用时先清理新进程再报错，不关闭原有服务", async () => {
  const f = await fixture(); const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return new Response("original") } })
  try {
    await runNode(f, `const groups=[];await assert.rejects(start({port:${occupied.port},onProcess:group=>groups.push(group)}),/ready|exited/i);assert.equal(groups[0],0);assert.equal(groups.at(-1),null);assert(!running(groups[1]));assert(!groupRunning(groups[1]));`)
    expect(await (await fetch(`http://127.0.0.1:${occupied.port}`)).text()).toBe("original")
  } finally { occupied.stop(true) }
})

test("schema/pid/外部地址/额外路径或参数的FD报文全部拒绝", async () => {
  for (const mutation of ["value.schema='wrong'", "value.pid++", "value.origin='http://localhost:12345'", "value.launchUrl=origin+'/extra?token=x'", "value.launchUrl+='&extra=1'"]) {
    const f = await fixture(fakeEntry(`${mutation};writeSync(3,JSON.stringify(value)+'\\n');closeSync(3);`))
    await runNode(f, "await assert.rejects(start(),{message:'Invalid Gateway ready protocol'});")
  }
}, 30_000)

test("FD报文超64KB或多于一行时拒绝", async () => {
  for (const body of ["writeSync(3,'x'.repeat(65537));", "writeSync(3,JSON.stringify(value)+'\\n'+JSON.stringify(value)+'\\n');closeSync(3);"]) {
    const f = await fixture(fakeEntry(body))
    await runNode(f, `await assert.rejects(start(),{message:${JSON.stringify(body.includes("65537") ? "Gateway ready message is too large" : "Invalid Gateway ready protocol")}});`)
  }
})

test("坏ready清理会升级终止信号并等待整个自有进程组退出", async () => {
  const originalPidFile = process.env.START_TEST_PID_FILE
  const file = path.join(base, "owned-pids.json"), descendantReady = file + ".ready"
  process.env.START_TEST_PID_FILE = file
  const grandchild = `import { writeFileSync } from 'node:fs';process.on('SIGTERM',()=>{});writeFileSync(${JSON.stringify(descendantReady)},String(process.pid));setInterval(()=>{},1000)`
  const entry = fakeEntry(`import { spawn } from 'node:child_process';import { existsSync,writeFileSync } from 'node:fs';process.on('SIGTERM',()=>{});const child=spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});writeFileSync(process.env.START_TEST_PID_FILE,JSON.stringify([process.pid,child.pid]));const interval=setInterval(()=>{if(existsSync(${JSON.stringify(descendantReady)})){clearInterval(interval);value.pid++;writeSync(3,JSON.stringify(value)+'\\n');closeSync(3)}},10);`)
  try {
    const f = await fixture(entry)
    await runNode(f, `process.env.START_TEST_PID_FILE=${JSON.stringify(file)};await assert.rejects(start(),{message:'Invalid Gateway ready protocol'});const pids=JSON.parse(readFileSync(${JSON.stringify(file)},'utf8'));assert.equal(pids.length,2);assert(pids.every(pid=>!running(pid)));assert(!groupRunning(pids[0]));`)
    const pids = JSON.parse(readFileSync(file, "utf8")) as number[]
    expect(pids).toHaveLength(2); expect(pids.every((pid) => !running(pid))).toBe(true)
  } finally {
    if (existsSync(file)) for (const pid of JSON.parse(readFileSync(file, "utf8")) as number[]) { try { process.kill(pid, "SIGKILL") } catch {} }
    if (originalPidFile === undefined) delete process.env.START_TEST_PID_FILE; else process.env.START_TEST_PID_FILE = originalPidFile
    rmSync(file, { force: true }); rmSync(descendantReady, { force: true })
  }
}, 15000)

test("启动期间取消会先终止进程；取消前提与坏端口不启动服务", async () => {
  const f = await fixture(fakeEntry(""))
  await runNode(f, "const ctrl=new AbortController(),groups=[];const pending=start({signal:ctrl.signal,onProcess:group=>groups.push(group)});setTimeout(()=>ctrl.abort(),100);await assert.rejects(pending,{message:'Gateway startup cancelled'});assert.equal(groups.at(-1),null);assert(!running(groups[1]));assert(!groupRunning(groups[1]));await assert.rejects(start({port:-1}),/port/i);await assert.rejects(start({signal:ctrl.signal}),{message:'Gateway startup cancelled'});")
})

test("FD一直未结束会真实超时，保留普通输出并滤去含token的URL", async () => {
  const f = await fixture(fakeEntry("console.log('normal diagnostic');console.log(value.launchUrl);"))
  await runNode(f, "const output=[],groups=[];await assert.rejects(start({onOutput:line=>output.push(line),onProcess:group=>groups.push(group)}),{message:'Gateway ready timed out'});assert(output.join('').includes('normal diagnostic'));assert(!output.join('').includes('token='));assert.equal(groups.at(-1),null);assert(!running(groups[1]));assert(!groupRunning(groups[1]));")
}, 25000)

test("共享进程组helper拒绝0和无效PID，不能向调用者进程组发信号", async () => {
  expect(existsSync(path.join(root, "packages/launcher/src/process-group.ts")), "shared process group helper is missing").toBe(true)
  const { processGroupRunning, stopProcessGroup } = await import("../src/process-group")
  for (const pid of [0, -1, 1, NaN, 1.5]) {
    expect(() => processGroupRunning(pid)).toThrow(/pid|process group/i)
    await expect(stopProcessGroup(pid, Promise.resolve())).rejects.toThrow(/pid|process group/i)
  }
})

test("输出观察者抛错会先清理进程再返回原始错误", async () => {
  const f = await fixture(fakeEntry("console.log('synthetic diagnostic');value.pid++;writeSync(3,JSON.stringify(value)+'\\n');closeSync(3);"))
  await runNode(f, "const groups=[];await assert.rejects(start({onProcess:group=>groups.push(group),onOutput:()=>{throw new Error('observer failed')}}),{message:'observer failed'});assert.equal(groups.length,3);assert.equal(groups[0],0);assert.equal(groups[2],null);assert(!running(groups[1]));assert(!groupRunning(groups[1]));")
})

test("进程通知依次标记启动/进程组/真实退出，重复stop不重复通知", async () => {
  const f = await fixture()
  await runNode(f, "const groups=[],output=[];const service=await start({onOutput:text=>output.push(text),onProcess:group=>{if(group===null)assert(!groupRunning(groups[1]));groups.push(group)}}).catch(error=>{throw new Error(error.message+': '+output.join(''),{cause:error})});assert.deepEqual(groups,[0,service.pid]);await service.stop();await service.exited;await service.stop();assert.deepEqual(groups,[0,service.pid,null]);assert(!running(service.pid));")
})

test("启动前或进程组通知抛错会停止启动并确认无自有活进程", async () => {
  for (const phase of ["starting", "running"] as const) {
    const f = await fixture(fakeEntry("value.pid++;writeSync(3,JSON.stringify(value)+'\\n');closeSync(3);"))
    await runNode(f, `const phase=${JSON.stringify(phase)},groups=[];await assert.rejects(start({onProcess:group=>{groups.push(group);if((phase==='starting'&&group===0)||(phase==='running'&&group!==null&&group>1))throw new Error(phase+' observer failed')}}),{message:phase+' observer failed'});assert.equal(groups[0],0);assert.equal(groups.at(-1),null);if(phase==='starting')assert.deepEqual(groups,[0,null]);else{assert.equal(groups.length,3);assert(!running(groups[1]));assert(!groupRunning(groups[1]))}`)
  }
})

test("退出通知失败会明确保留错误，不能把未写入锁的idle当成功", async () => {
  const f = await fixture(fakeEntry("value.pid++;writeSync(3,JSON.stringify(value)+'\\n');closeSync(3);"))
  await runNode(f, "const groups=[];await assert.rejects(start({onProcess:group=>{groups.push(group);if(group===null)throw new Error('idle lock write failed')}}),{message:'idle lock write failed'});assert.equal(groups.length,3);assert(!running(groups[1]));assert(!groupRunning(groups[1]));")
})

test("ready后输出观察者抛错会自动清理并经exited拒绝返回", async () => {
  const marker = path.join(base, "late-output-enabled")
  const f = await fixture(fakeEntry(`import {existsSync} from 'node:fs';writeSync(3,JSON.stringify(value)+'\\n');closeSync(3);const timer=setInterval(()=>{if(existsSync(${JSON.stringify(marker)})){clearInterval(timer);console.log('late diagnostic')}},10);`))
  try { await runNode(f, `const groups=[];const service=await start({onProcess:group=>groups.push(group),onOutput:()=>{throw new Error('late observer failed')}});writeFileSync(${JSON.stringify(marker)},'enable');await assert.rejects(service.exited,{message:'late observer failed'});await service.stop();assert.deepEqual(groups,[0,service.pid,null]);assert(!running(service.pid));assert(!groupRunning(service.pid));`) }
  finally { rmSync(marker, { force: true }) }
})

test("FD地址必须是原样根路径，不能靠URL规范化掩盖额外路径", async () => {
  const f = await fixture(fakeEntry("value.launchUrl=origin+'/extra/../?token=x';writeSync(3,JSON.stringify(value)+'\\n');closeSync(3);"))
  await runNode(f, "await assert.rejects(start(),{message:'Invalid Gateway ready protocol'});")
})

test("双前缀屏蔽 Kausal / KillStata 启动横幅并向子进程同时传入 KAUSAL_* 与 KILLSTATA_*", async () => {
  const f = await fixture(
    fakeEntry(
      "console.log('Kausal 已启动，请打开：\\n' + value.launchUrl);console.log('KillStata 已启动，请打开：\\n' + value.launchUrl);console.log('ENV_CHECK=' + JSON.stringify({ kData: process.env.KAUSAL_DATA_DIR, xData: process.env.KILLSTATA_DATA_DIR, kRt: process.env.KAUSAL_RUNTIME_DIR, xRt: process.env.KILLSTATA_RUNTIME_DIR, kPy: process.env.KAUSAL_PYTHON, xPy: process.env.KILLSTATA_PYTHON, kFd: process.env.KAUSAL_READY_FD, xFd: process.env.KILLSTATA_READY_FD }));console.log('visible line');writeSync(3,JSON.stringify(value)+'\\n');closeSync(3);",
    ),
  )
  await runNode(
    f,
    `const output=[];const service=await start({onOutput:line=>output.push(line)});const joined=output.join('');assert(!joined.includes('Kausal 已启动，请打开：'));assert(!joined.includes('KillStata 已启动，请打开：'));assert(!joined.includes('token='));assert(joined.includes('visible line'));const envLine=output.find(l=>l.startsWith('ENV_CHECK='));assert(envLine);const parsed=JSON.parse(envLine.slice('ENV_CHECK='.length));assert.equal(parsed.kData,dataRoot);assert.equal(parsed.xData,dataRoot);assert.equal(parsed.kRt,ready.runtimeRoot);assert.equal(parsed.xRt,ready.runtimeRoot);assert.equal(parsed.kPy,ready.python);assert.equal(parsed.xPy,ready.python);assert.equal(parsed.kFd,'3');assert.equal(parsed.xFd,'3');await service.stop();`,
  )
})

test("真实Node等待自然退出的子进程close，僵尸进程组不误报停止权限失败", async () => {
  const f = await fixture(fakeEntry("process.exit(23);"))
  await runNode(f, "const groups=[];await assert.rejects(start({onProcess:group=>groups.push(group)}),/ready|protocol|exited/i);assert.equal(groups.length,3);assert.equal(groups[0],0);assert(groups[1]>1);assert.equal(groups[2],null);assert(!running(groups[1]));assert(!groupRunning(groups[1]));")
})

test("inside 支持 win32 大小写折叠与驱动器根路径", async () => {
  const { inside } = await import("../src/start")
  expect(inside("C:\\Users\\Alice\\Data", "c:\\users\\alice", "win32")).toBe(true)
  expect(inside("C:\\Data", "C:\\", "win32")).toBe(true)
  expect(inside("C:\\Data2", "C:\\Data", "win32")).toBe(false)
  expect(inside("/Users/Alice/Data", "/Users/alice", "linux")).toBe(false)
})

test("readyMode='file' 通过 KAUSAL_READY_FILE 原子文件与 KAUSAL_APP_ROOT 完成就绪握手并清理临时目录", async () => {
  const f = await fixture(
    `import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const readyFile = process.env.KAUSAL_READY_FILE;
if (!readyFile || process.env.KILLSTATA_READY_FILE !== readyFile) throw new Error('missing readyFile env');
if (process.env.KAUSAL_READY_FD || process.env.KILLSTATA_READY_FD) throw new Error('unexpected readyFd env');
console.log('APP_ROOT=' + JSON.stringify({ kRoot: process.env.KAUSAL_APP_ROOT, xRoot: process.env.KILLSTATA_APP_ROOT, readyFile }));
const origin = 'http://127.0.0.1:23456';
const payload = JSON.stringify({ schema: 'killstata_gateway_ready', version: 1, pid: process.pid, origin, launchUrl: origin + '/?token=win_file_token_1' }) + '\\n';
const tmp = readyFile + '.' + process.pid + '.tmp';
mkdirSync(path.dirname(readyFile), { recursive: true });
writeFileSync(tmp, payload);
renameSync(tmp, readyFile);
setInterval(() => {}, 1000);
`,
  )
  await runNode(
    f,
    `const output=[];const service=await start({readyMode:'file',onOutput:line=>output.push(line)});const line=output.find(l=>l.startsWith('APP_ROOT='));assert(line);const info=JSON.parse(line.slice('APP_ROOT='.length));assert.equal(info.kRoot,ready.release.directory);assert.equal(info.xRoot,ready.release.directory);assert(!existsSync(info.readyFile));assert.equal(service.origin,'http://127.0.0.1:23456');await service.stop();`,
  )

  const badFileFixture = await fixture(
    `import { writeFileSync } from 'node:fs';
const readyFile = process.env.KAUSAL_READY_FILE;
writeFileSync(readyFile, JSON.stringify({ schema: 'wrong', version: 1, pid: process.pid, origin: 'http://127.0.0.1:1', launchUrl: 'http://127.0.0.1:1/?token=x' }) + '\\n');
setInterval(() => {}, 1000);
`,
  )
  await runNode(badFileFixture, `await assert.rejects(start({readyMode:'file'}),{message:'Invalid Gateway ready protocol'});`)
}, 30_000)

test("readyMode='file' 遇到瞬态文件锁错误（EBUSY/EACCES/EPERM/ENOENT）时重试直至就绪", async () => {
  const { isTransientReadyFileError } = await import("../src/start")
  for (const code of ["EBUSY", "EACCES", "EPERM", "ENOENT"]) {
    expect(isTransientReadyFileError(Object.assign(new Error(code), { code }))).toBe(true)
  }
  expect(isTransientReadyFileError(new Error("Invalid Gateway ready protocol"))).toBe(false)
  expect(isTransientReadyFileError(Object.assign(new Error("EINVAL"), { code: "EINVAL" }))).toBe(false)

  // End-to-end transient EACCES retry: create readyFile unreadable (0o000), unlock after 100ms
  const transientFixture = await fixture(
    `import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const readyFile = process.env.KAUSAL_READY_FILE;
const origin = 'http://127.0.0.1:23457';
const payload = JSON.stringify({ schema: 'killstata_gateway_ready', version: 1, pid: process.pid, origin, launchUrl: origin + '/?token=win_retry_tok_1' }) + '\\n';
mkdirSync(path.dirname(readyFile), { recursive: true });
writeFileSync(readyFile, payload, { mode: 0o000 });
chmodSync(readyFile, 0o000);
setTimeout(() => { try { chmodSync(readyFile, 0o600); } catch {} }, 100);
setInterval(() => {}, 1000);
`,
  )
  await runNode(
    transientFixture,
    `const service=await start({readyMode:'file'});assert.equal(service.origin,'http://127.0.0.1:23457');await service.stop();`,
  )
}, 30_000)
