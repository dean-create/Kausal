// 工作区 fs.watch 实时监听管理器与 POST /api/workspaces/from-local-file 单测 + HTTP/SSE 集成测试。
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, type FSWatcher } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { captureEnvSnapshot, restoreEnvSnapshot } from "../../../scripts/test-env-isolation"
import { isIgnoredWatchFilename, WorkspaceFileWatcherManager, type WatchFactory } from "../src/workspace-watcher"
import { writeWorkspaceSourceDir, type WorkspacePaths } from "../src/workspaces"

const envSnapshot = captureEnvSnapshot()
const tempDirs: string[] = []
const makeTempDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

const dataParent = makeTempDir("ks-watch-parent-")
const dataRoot = path.join(dataParent, "data")
mkdirSync(dataRoot, { recursive: true })
const srcRoot = makeTempDir("ks-watch-src-")
process.env.KILLSTATA_DATA_DIR = dataRoot
process.env.DEEPSEEK_API_KEY = "fake-key"

const { startGateway } = await import("../src/http")
const { paths } = await import("../src/config")

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(pred: () => boolean, timeoutMs = 2000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await sleep(stepMs)
  }
  return pred()
}

type FakeWatcher = FSWatcher & {
  closed: boolean
  emitChange: (filename: string | Buffer | null) => void
  emitError: (err: Error) => void
}

function createFakeWatchFactory(opts: { failRecursiveOnce?: boolean; throwAll?: boolean } = {}) {
  const calls: Array<{ target: string; options: { persistent: boolean; recursive: boolean } }> = []
  const watchers: FakeWatcher[] = []
  const watchImpl: WatchFactory = (target, options, listener) => {
    calls.push({ target, options })
    if (opts.throwAll) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    if (opts.failRecursiveOnce && options.recursive) {
      throw Object.assign(new Error("recursive not supported"), { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" })
    }
    const ee = new EventEmitter()
    const fake = Object.assign(ee, {
      closed: false,
      close() {
        fake.closed = true
      },
      ref() {
        return fake
      },
      unref() {
        return fake
      },
      emitChange(filename: string | Buffer | null) {
        if (!fake.closed) listener("change", filename)
      },
      emitError(err: Error) {
        ee.emit("error", err)
      },
    }) as unknown as FakeWatcher
    watchers.push(fake)
    return fake
  }
  return { watchImpl, calls, watchers }
}

function makeFakeWorkspacePaths(base: string): WorkspacePaths {
  const root = path.join(base, "ws")
  const wp: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    deliveries: path.join(root, "deliveries"),
    repro: path.join(root, "repro"),
    codexHome: path.join(root, "codex-home"),
  }
  mkdirSync(wp.inputs, { recursive: true })
  mkdirSync(wp.outputs, { recursive: true })
  return wp
}

afterAll(() => {
  restoreEnvSnapshot(envSnapshot)
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("isIgnoredWatchFilename：噪音路径段过滤", () => {
  test("拦截 .git / node_modules / __pycache__ / .DS_Store / .ks-meta / Thumbs.db / .tmp / ~前缀 / .swp / .swx", () => {
    const ignored = [
      ".git",
      ".git/index",
      "sub/.git/objects/ab/12",
      "node_modules/pkg/index.js",
      "__pycache__/mod.cpython-312.pyc",
      ".DS_Store",
      "nested/.DS_Store",
      ".ks-meta",
      ".ks-meta/panel.xlsx.profile.json",
      "Thumbs.db",
      "nested\\thumbs.db",
      "panel.csv.tmp",
      ".import-a1b2c3.tmp",
      "~lock.csv",
      "~$panel.xlsx",
      "nested/~temp.txt",
      ".analysis.py.swp",
      "analysis.py.swx",
      Buffer.from("sub/.DS_Store"),
    ]
    for (const item of ignored) {
      expect(isIgnoredWatchFilename(item)).toBe(true)
    }
  })

  test("放行正常数据/脚本文件与空文件名", () => {
    const allowed = [
      "panel.csv",
      "sub/results.json",
      "中文数据.xlsx",
      "template.csv",
      "my~file.csv",
      "analysis.py",
      null,
      undefined,
      "",
    ]
    for (const item of allowed) {
      expect(isIgnoredWatchFilename(item)).toBe(false)
    }
  })
})

describe("WorkspaceFileWatcherManager：引用计数、防抖、跨平台降级与安全边界", () => {
  test("引用计数、幂等释放、250ms 防抖合并、噪音过滤与 error 安全关闭", async () => {
    const base = makeTempDir("ks-watch-unit-")
    const wp = makeFakeWorkspacePaths(base)
    const boundDir = makeTempDir("ks-watch-bound-")
    writeWorkspaceSourceDir(wp, boundDir)

    const { watchImpl, calls, watchers } = createFakeWatchFactory()
    const mgr = new WorkspaceFileWatcherManager({ debounceMs: 40, platform: "darwin", watchImpl })

    let notifications = 0
    const target = { filesChanged: () => { notifications += 1 } }

    expect(mgr.watchedWorkspaceCount()).toBe(0)
    expect(mgr.refCount("ws-1")).toBe(0)

    const rel1 = mgr.acquire("ws-1", wp, target)
    expect(mgr.refCount("ws-1")).toBe(1)
    expect(mgr.watchedWorkspaceCount()).toBe(1)
    expect(calls.length).toBe(3)
    expect(calls.every((c) => c.options.persistent === false && c.options.recursive === true)).toBe(true)

    // 第二条连接复用已有 watcher，不重复打开 FD
    const rel2 = mgr.acquire("ws-1", wp, target)
    expect(mgr.refCount("ws-1")).toBe(2)
    expect(mgr.watchedWorkspaceCount()).toBe(1)
    expect(calls.length).toBe(3)

    // 噪音事件不触发通知
    watchers[0]!.emitChange(".DS_Store")
    watchers[0]!.emitChange("draft.tmp")
    watchers[0]!.emitChange("~$panel.xlsx")
    watchers[0]!.emitChange(".ks-meta/a.profile.json")
    await sleep(90)
    expect(notifications).toBe(0)

    // 短时间连续写入合并为单次通知
    watchers[0]!.emitChange("a.csv")
    watchers[1]!.emitChange("b.csv")
    watchers[2]!.emitChange("c.csv")
    await sleep(90)
    expect(notifications).toBe(1)

    // 受损 watcher 发出 error 事件时安全关闭并移除，不抛未捕获异常
    watchers[2]!.emitError(new Error("EPERM: watched directory removed"))
    expect(watchers[2]!.closed).toBe(true)
    expect(mgr.watchedWorkspaceCount()).toBe(1)

    // 幂等释放第一条连接，保持 watcher 存活
    rel1()
    rel1()
    expect(mgr.refCount("ws-1")).toBe(1)
    expect(watchers[0]!.closed).toBe(false)

    // 触发一次未到期防抖后立刻释放最后一条连接：防抖 timer 必须被取消且全部 watcher 关闭
    watchers[0]!.emitChange("after-release.csv")
    rel2()
    expect(mgr.refCount("ws-1")).toBe(0)
    expect(mgr.watchedWorkspaceCount()).toBe(0)
    expect(watchers.every((w) => w.closed)).toBe(true)
    await sleep(90)
    expect(notifications).toBe(1)
  })

  test("跨平台策略：Linux 直接非递归，macOS/Windows 遇 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM 优雅降级", () => {
    const base = makeTempDir("ks-watch-plat-")
    const wp = makeFakeWorkspacePaths(base)

    const linuxFake = createFakeWatchFactory()
    const linuxMgr = new WorkspaceFileWatcherManager({ platform: "linux", watchImpl: linuxFake.watchImpl })
    const relLinux = linuxMgr.acquire("ws-linux", wp, { filesChanged() {} })
    expect(linuxFake.calls.length).toBe(2)
    expect(linuxFake.calls.every((c) => c.options.persistent === false && c.options.recursive === false)).toBe(true)
    relLinux()

    const fallbackFake = createFakeWatchFactory({ failRecursiveOnce: true })
    const fallbackMgr = new WorkspaceFileWatcherManager({ platform: "win32", watchImpl: fallbackFake.watchImpl })
    const relWin = fallbackMgr.acquire("ws-win", wp, { filesChanged() {} })
    expect(fallbackFake.calls.map((c) => c.options.recursive)).toEqual([true, false, true, false])
    expect(fallbackFake.watchers.length).toBe(2)
    expect(fallbackMgr.watchedWorkspaceCount()).toBe(1)
    relWin()
    expect(fallbackFake.watchers.every((w) => w.closed)).toBe(true)
  })

  test("符号链接目录、被删目录与 extraDenied 禁区均静默跳过不崩溃", () => {
    const base = makeTempDir("ks-watch-safe-")
    const realTarget = makeTempDir("ks-watch-symtarget-")
    const deniedDir = makeTempDir("ks-watch-denied-")
    const root = path.join(base, "ws")
    mkdirSync(root, { recursive: true })
    const symInputs = path.join(root, "inputs")
    symlinkSync(realTarget, symInputs)
    const missingOutputs = path.join(root, "outputs-deleted")
    const wp: WorkspacePaths = {
      root,
      inputs: symInputs,
      outputs: missingOutputs,
      deliveries: path.join(root, "deliveries"),
      repro: path.join(root, "repro"),
      codexHome: path.join(root, "codex-home"),
    }
    writeWorkspaceSourceDir(wp, deniedDir)

    const { watchImpl, calls } = createFakeWatchFactory()
    const mgr = new WorkspaceFileWatcherManager({ watchImpl })
    const rel = mgr.acquire("ws-safe", wp, { filesChanged() {} }, { extraDenied: [deniedDir] })
    // inputs 是符号链接、outputs 不存在、sourceDir 在 extraDenied 内 -> 全部跳过，0 watcher 且不崩溃
    expect(calls.length).toBe(0)
    expect(mgr.refCount("ws-safe")).toBe(1)
    expect(mgr.watchedWorkspaceCount()).toBe(0)
    rel()
    expect(mgr.refCount("ws-safe")).toBe(0)
  })
})

describe("HTTP / SSE 集成：实时监听、防抖、生命周期与 POST /api/workspaces/from-local-file", () => {
  const g = startGateway({ port: 0 })
  const base = `http://127.0.0.1:${g.server.port}`
  const authHeaders = { origin: base, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
  const sseHeaders = { origin: base, cookie: `ks_session=${g.session}` }

  const call = async (method: string, p: string, body?: unknown, auth = true) => {
    const r = await fetch(base + p, {
      method,
      headers: auth ? authHeaders : { origin: base, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await r.text()
    return { status: r.status, text, json: () => JSON.parse(text) }
  }

  const activeAborts: AbortController[] = []
  afterEach(() => {
    for (const ac of activeAborts.splice(0)) ac.abort()
  })
  afterAll(async () => {
    await g.stopAndWait()
    expect(g.workspaceWatcher.watchedWorkspaceCount()).toBe(0)
  })

  async function openSseCollector(wsId: string) {
    const ac = new AbortController()
    activeAborts.push(ac)
    const res = await fetch(`${base}/api/workspaces/${wsId}/events`, { headers: sseHeaders, signal: ac.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    const events: Array<{ type: string; seq?: number }> = []
    let buffer = ""
    let readyResolve!: () => void
    const ready = new Promise<void>((r) => { readyResolve = r })
    let resolved = false
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += dec.decode(value, { stream: true })
          const parts = buffer.split("\n\n")
          buffer = parts.pop() ?? ""
          for (const frame of parts) {
            const dataLine = frame.split("\n").find((l) => l.startsWith("data: "))
            if (!dataLine) continue
            try {
              const ev = JSON.parse(dataLine.slice(6)) as { type: string; seq?: number }
              events.push(ev)
              if (!resolved) { resolved = true; readyResolve() }
            } catch {}
          }
        }
      } catch { /* abort 正常结束 */ }
    })()
    await Promise.race([ready, sleep(1000)])
    return {
      events,
      countFilesChanged: () => events.filter((e) => e.type === "files.changed").length,
      async close() {
        ac.abort()
        try { await reader.cancel() } catch {}
        await pump
      },
    }
  }

  test("①②③ 绑定 sourceDir 与 outputs/ 写入触发防抖 files.changed SSE，噪音文件不触发，断开后 refCount 归零", async () => {
    const folder = path.join(srcRoot, "watch-live-project")
    mkdirSync(folder, { recursive: true })
    const initialCsv = path.join(folder, "panel.csv")
    writeFileSync(initialCsv, "id,y\n1,2\n")

    const created = await call("POST", "/api/workspaces/from-local-file", { path: initialCsv })
    expect(created.status).toBe(201)
    const wsId = created.json().workspace.id as string
    const outputsDir = path.join(dataRoot, "workspaces", wsId, "outputs")

    expect(g.workspaceWatcher.refCount(wsId)).toBe(0)

    const stream1 = await openSseCollector(wsId)
    expect(await waitFor(() => g.workspaceWatcher.refCount(wsId) === 1)).toBe(true)
    expect(g.workspaceWatcher.watchedWorkspaceCount()).toBeGreaterThanOrEqual(1)

    // macOS FSEvents 预热短等待，确保监听已就绪
    await sleep(120)
    const baseline = stream1.countFilesChanged()

    // ② 写入噪音文件 .DS_Store 与 .tmp 不应触发 files.changed
    writeFileSync(path.join(folder, ".DS_Store"), "noise")
    writeFileSync(path.join(outputsDir, "scratch.tmp"), "noise")
    writeFileSync(path.join(outputsDir, "~lock.csv"), "noise")
    await sleep(450)
    expect(stream1.countFilesChanged()).toBe(baseline)

    // ① 在绑定 sourceDir 连续新建与修改文件，经 250ms 防抖合并推送 files.changed
    const addedSource = path.join(folder, "extra.csv")
    writeFileSync(addedSource, "id,x\n1,10\n")
    writeFileSync(addedSource, "id,x\n1,10\n2,20\n")
    expect(await waitFor(() => stream1.countFilesChanged() > baseline, 2500)).toBe(true)
    await sleep(400)
    const afterSource = stream1.countFilesChanged()
    expect(afterSource - baseline).toBeLessThanOrEqual(2)

    // ① 在 outputs/ 写入真实结果文件，触发 files.changed
    writeFileSync(path.join(outputsDir, "table1.csv"), "var,coef\nx,1.23\n")
    expect(await waitFor(() => stream1.countFilesChanged() > afterSource, 2500)).toBe(true)

    // ③ 两条并发连接共享监听；断开第一条后 refCount=1，断开第二条后 refCount=0 且关闭 watcher
    const stream2 = await openSseCollector(wsId)
    expect(await waitFor(() => g.workspaceWatcher.refCount(wsId) === 2)).toBe(true)
    await stream1.close()
    expect(await waitFor(() => g.workspaceWatcher.refCount(wsId) === 1)).toBe(true)
    await stream2.close()
    expect(await waitFor(() => g.workspaceWatcher.refCount(wsId) === 0)).toBe(true)
  })

  test("④ 绑定目录被删或工作区 DELETE 时安全释放 watcher 不崩溃", async () => {
    const ephemeral = path.join(srcRoot, "ephemeral-folder")
    mkdirSync(ephemeral, { recursive: true })
    const file = path.join(ephemeral, "data.csv")
    writeFileSync(file, "a,b\n1,2\n")

    const res = await call("POST", "/api/workspaces/from-local-file", { path: file })
    expect(res.status).toBe(201)
    const wsId = res.json().workspace.id as string

    const stream = await openSseCollector(wsId)
    expect(await waitFor(() => g.workspaceWatcher.refCount(wsId) === 1)).toBe(true)

    // 删除外部绑定目录不应导致 Gateway 崩溃
    rmSync(ephemeral, { recursive: true, force: true })
    await sleep(150)

    // DELETE 工作区应立即关闭 watcher（防 Windows 删除目录 EBUSY）
    const delRes = await call("DELETE", `/api/workspaces/${wsId}`)
    expect(delRes.status).toBe(200)
    expect(g.workspaceWatcher.refCount(wsId)).toBe(0)
    await stream.close()
  })

  test("⑤ POST /api/workspaces/from-local-file：零拷贝创建、自定义名、同目录复用与跨 from-local-dir 复用", async () => {
    const projectDir = path.join(srcRoot, "零拷贝单文件项目")
    mkdirSync(projectDir, { recursive: true })
    const fileA = path.join(projectDir, "main.csv")
    const fileB = path.join(projectDir, "panel_2025.xlsx")
    writeFileSync(fileA, "id,y\n1,100\n")
    writeFileSync(fileB, "xlsx-stub")
    const beforeMtime = statSync(fileA).mtimeMs

    // 首次绑定：201，reused=false，零拷贝
    const first = await call("POST", "/api/workspaces/from-local-file", { path: fileA, name: "我的实证项目" })
    expect(first.status).toBe(201)
    const firstBody = first.json()
    expect(firstBody.reused).toBe(false)
    expect(firstBody.initialFile).toBe("main.csv")
    expect(firstBody.workspace.name).toBe("我的实证项目")
    expect(firstBody.workspace.sourceDir).toBe(projectDir)

    // 确认零拷贝：inputs/ 空、无 .ks-meta、原文件 mtime 未变
    const inputsDir = path.join(dataRoot, "workspaces", firstBody.workspace.id, "inputs")
    expect(existsSync(path.join(inputsDir, "main.csv"))).toBe(false)
    expect(existsSync(path.join(inputsDir, ".ks-meta"))).toBe(false)
    expect(statSync(fileA).mtimeMs).toBe(beforeMtime)

    // 再次打开同目录下另一个文件：200，reused=true，复用同一工作区
    const second = await call("POST", "/api/workspaces/from-local-file", { path: fileB })
    expect(second.status).toBe(200)
    const secondBody = second.json()
    expect(secondBody.reused).toBe(true)
    expect(secondBody.initialFile).toBe("panel_2025.xlsx")
    expect(secondBody.workspace.id).toBe(firstBody.workspace.id)

    // 先由 from-local-dir 创建的工作区也能被 from-local-file 复用
    const dir2 = path.join(srcRoot, "先开目录再开文件")
    mkdirSync(dir2, { recursive: true })
    const dtaFile = path.join(dir2, "firm.dta")
    writeFileSync(dtaFile, "dta-stub")
    const fromDir = await call("POST", "/api/workspaces/from-local-dir", { path: dir2 })
    expect(fromDir.status).toBe(201)
    const reusedFromDir = await call("POST", "/api/workspaces/from-local-file", { path: dtaFile })
    expect(reusedFromDir.status).toBe(200)
    expect(reusedFromDir.json().reused).toBe(true)
    expect(reusedFromDir.json().initialFile).toBe("firm.dta")
    expect(reusedFromDir.json().workspace.id).toBe(fromDir.json().workspace.id)
  })

  test("⑤ POST /api/workspaces/from-local-file 负向校验：非法参数/相对路径/不存在/符号链接/非数据扩展名/禁区/$HOME 父目录受限", async () => {
    const dir = path.join(srcRoot, "neg-checks")
    mkdirSync(dir, { recursive: true })
    const validCsv = path.join(dir, "ok.csv")
    const exeFile = path.join(dir, "bad.exe")
    const hiddenFile = path.join(dir, ".hidden.csv")
    const symlinkFile = path.join(dir, "link.csv")
    writeFileSync(validCsv, "a\n1\n")
    writeFileSync(exeFile, "bin")
    writeFileSync(hiddenFile, "a\n1\n")
    symlinkSync(validCsv, symlinkFile)

    // 未认证
    expect((await call("POST", "/api/workspaces/from-local-file", { path: validCsv }, false)).status).toBe(401)

    // 相对路径、空路径、含 NUL、非字符串、非对象、非法 name
    for (const badBody of [
      {},
      { path: "" },
      { path: "   " },
      { path: "relative/ok.csv" },
      { path: `${validCsv}\0.csv` },
      { path: 123 },
      { path: validCsv, name: 42 },
      [],
    ]) {
      expect((await call("POST", "/api/workspaces/from-local-file", badBody)).status).toBe(400)
    }

    // 不存在 -> 404
    expect((await call("POST", "/api/workspaces/from-local-file", { path: path.join(dir, "missing.csv") })).status).toBe(404)

    // 目录、符号链接、隐藏文件、不支持扩展名 -> 400
    expect((await call("POST", "/api/workspaces/from-local-file", { path: dir })).status).toBe(400)
    expect((await call("POST", "/api/workspaces/from-local-file", { path: symlinkFile })).status).toBe(400)
    expect((await call("POST", "/api/workspaces/from-local-file", { path: hiddenFile })).status).toBe(400)
    expect((await call("POST", "/api/workspaces/from-local-file", { path: exeFile })).status).toBe(400)

    // 禁区内文件（dataRoot / harnessRoot / 经软链目录指向 dataRoot）-> 403
    const inData = path.join(dataRoot, "secret.csv")
    writeFileSync(inData, "k\n1\n")
    expect((await call("POST", "/api/workspaces/from-local-file", { path: inData })).status).toBe(403)
    const linkDirToData = path.join(dir, "sneaky-dir")
    symlinkSync(dataRoot, linkDirToData)
    expect((await call("POST", "/api/workspaces/from-local-file", { path: path.join(linkDirToData, "secret.csv") })).status).toBe(403)
    const inHarness = path.join(paths.harnessRoot, "package.json")
    expect((await call("POST", "/api/workspaces/from-local-file", { path: inHarness })).status).toBe(403)

    // 父目录为禁区祖先（dataRoot 的父目录）-> 返回 HTTP 400 + code: "parent_dir_restricted"
    const ancestorFile = path.join(dataParent, "direct-ancestor.csv")
    writeFileSync(ancestorFile, "id,y\n1,2\n")
    const restrictedAncestor = await call("POST", "/api/workspaces/from-local-file", { path: ancestorFile })
    expect(restrictedAncestor.status).toBe(400)
    expect(restrictedAncestor.json().code).toBe("parent_dir_restricted")

    // 父目录为 $HOME -> 在独立子进程以临时 HOME/USERPROFILE 实测（不触碰真实主目录），返回 HTTP 400 + code: "parent_dir_restricted"
    const fakeHome = makeTempDir("ks-fake-home-")
    const fakeData = makeTempDir("ks-fake-home-data-")
    const homeFile = path.join(fakeHome, "direct.csv")
    writeFileSync(homeFile, "id,y\n1,2\n")
    const probeScript = [
      `import { startGateway } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/http.ts"))};`,
      `const g = startGateway({ port: 0 });`,
      `try {`,
      `  const base = "http://127.0.0.1:" + g.server.port;`,
      `  const r = await fetch(base + "/api/workspaces/from-local-file", {`,
      `    method: "POST",`,
      `    headers: { origin: base, cookie: "ks_session=" + g.session, "content-type": "application/json" },`,
      `    body: JSON.stringify({ path: ${JSON.stringify(homeFile)} }),`,
      `  });`,
      `  console.log(JSON.stringify({ status: r.status, body: await r.json() }));`,
      `} finally { await g.stopAndWait(); }`,
    ].join("\n")
    const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", probeScript], {
      cwd: paths.harnessRoot,
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        KILLSTATA_DATA_DIR: fakeData,
        KAUSAL_DATA_DIR: fakeData,
        DEEPSEEK_API_KEY: "fake-key",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [outText, errText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode, errText).toBe(0)
    const parsed = JSON.parse(outText.trim().split("\n").at(-1) ?? "{}") as { status: number; body: { code?: string; error?: string } }
    expect(parsed.status).toBe(400)
    expect(parsed.body.code).toBe("parent_dir_restricted")
    expect(typeof parsed.body.error).toBe("string")
    expect((parsed.body.error ?? "").length).toBeGreaterThan(0)
  })
})
