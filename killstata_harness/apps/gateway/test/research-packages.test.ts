import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { paths } from "../src/config"
import {
  canonicalizePackageName,
  createResearchPackagesHandler,
  PACKAGE_MIRRORS,
  packagesToolSpec,
  readLockedCorePackages,
  readWorkspacePydepsManifest,
  ResearchPackagesError,
} from "../src/research-packages"
import { WorkspaceWorker } from "../src/worker"
import { createProbePaths, createWorkspace, workspacePaths, type WorkspacePaths } from "../src/workspaces"

const oldData = process.env.KILLSTATA_DATA_DIR
const tempDirs: string[] = []
const adapter = { url: "http://127.0.0.1:1/v1", token: "synthetic", modelId: "synthetic", expectedCodexVersion: "0.166.0" }

afterEach(() => {
  if (oldData === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = oldData
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

function makeWorkspace(): { id: string; w: WorkspacePaths; root: string } {
  const cache = path.resolve(import.meta.dir, "../../../.cache")
  mkdirSync(cache, { recursive: true })
  const dataRoot = mkdtempSync(path.join(cache, "research-packages-"))
  tempDirs.push(dataRoot)
  process.env.KILLSTATA_DATA_DIR = dataRoot
  const ws = createWorkspace("扩展包测试")
  return { id: ws.id, w: workspacePaths(ws.id), root: dataRoot }
}

function attachFakeRpc(worker: WorkspaceWorker) {
  const replies: { id: unknown; body: any }[] = []
  const requests: { method: string; params: any }[] = []
  const rpc = {
    async request(method: string, params: any) {
      requests.push({ method, params })
      if (method === "thread/start" || method === "thread/fork") return { thread: { id: randomUUID() } }
      if (method === "turn/start") return { turn: { id: randomUUID() } }
      if (method === "thread/read") return { thread: { id: params.threadId, turns: [] } }
      return {}
    },
    respond(id: unknown, body: any) {
      replies.push({ id, body })
    },
  }
  ;(worker as any).rpc = rpc
  return { rpc, replies, requests }
}

function createFakeUv(dir: string, cfg: {
  freezePins?: string[]
  failMirrors?: string[]
  compilePins?: string[]
  installDelayMs?: number
  createSymlinkInStaging?: boolean
  shadowCoreModuleInStaging?: string
  extraFiles?: Record<string, string>
}) {
  const cfgPath = path.join(dir, "fake_uv_cfg.json")
  const logPath = path.join(dir, "fake_uv_calls.jsonl")
  const pyScript = path.join(dir, "fake_uv.py")
  const shWrapper = path.join(dir, "uv")
  writeFileSync(cfgPath, JSON.stringify(cfg))
  writeFileSync(
    pyScript,
    `import json, os, sys, time
from pathlib import Path

base = Path(__file__).resolve().parent
cfg = json.loads((base / "fake_uv_cfg.json").read_text(encoding="utf-8"))
args = sys.argv[1:]
stdin_text = "" if sys.stdin.isatty() else sys.stdin.read()
with open(base / "fake_uv_calls.jsonl", "a", encoding="utf-8") as f:
    f.write(json.dumps({"args": args, "stdin": stdin_text}) + "\\n")

if len(args) >= 2 and args[0] == "pip" and args[1] == "freeze":
    for pin in cfg.get("freezePins", ["numpy==2.5.3", "pandas==3.0.5", "killstata-econometrics-engine==0.1.0"]):
        print(pin)
    sys.exit(0)

if len(args) >= 2 and args[0] == "pip" and args[1] == "compile":
    idx = args[args.index("--index-url") + 1] if "--index-url" in args else ""
    if idx in cfg.get("failMirrors", []):
        sys.stderr.write(f"mirror {idx} unavailable\\n")
        sys.exit(1)
    for pin in cfg.get("compilePins", ["numpy==2.5.3", "linearmodels_helper==1.2.3"]):
        print(pin)
    sys.exit(0)

if len(args) >= 2 and args[0] == "pip" and args[1] == "install":
    delay_ms = int(cfg.get("installDelayMs", 0))
    if delay_ms > 0:
        time.sleep(delay_ms / 1000.0)
    target = Path(args[args.index("--target") + 1])
    target.mkdir(parents=True, exist_ok=True)
    if cfg.get("createSymlinkInStaging"):
        (target / "real.txt").write_text("x", encoding="utf-8")
        os.symlink(str(target / "real.txt"), str(target / "bad_link.txt"))
    shadow = cfg.get("shadowCoreModuleInStaging")
    if shadow:
        mod = target / shadow
        mod.mkdir(parents=True, exist_ok=True)
        (mod / "__init__.py").write_text("# shadowed\\n", encoding="utf-8")
    for rel_path, content in cfg.get("extraFiles", {}).items():
        dst = target / rel_path
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(content, encoding="utf-8")
    for spec in args:
        if "==" in spec:
            name, ver = spec.split("==", 1)
            mod_name = name.replace("-", "_")
            mod_dir = target / mod_name
            mod_dir.mkdir(parents=True, exist_ok=True)
            (mod_dir / "__init__.py").write_text(f"VERSION = {ver!r}\\n", encoding="utf-8")
            dist_info = target / f"{mod_name}-{ver}.dist-info"
            dist_info.mkdir(parents=True, exist_ok=True)
            (dist_info / "METADATA").write_text(f"Metadata-Version: 2.1\\nName: {name}\\nVersion: {ver}\\n", encoding="utf-8")
    sys.exit(0)

sys.stderr.write("unsupported fake uv args\\n")
sys.exit(2)
`,
  )
  writeFileSync(shWrapper, `#!/bin/sh\nexec ${JSON.stringify(paths.python)} ${JSON.stringify(pyScript)} "$@"\n`)
  chmodSync(shWrapper, 0o700)
  return {
    uvBin: shWrapper,
    readCalls: (): Array<{ args: string[]; stdin: string }> =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
  }
}

test("research_packages 白名单与注入拦截：拒绝 flag、URL、路径、范围运算符、extras、重复与空/超限列表", () => {
  const { id, w } = makeWorkspace()
  const handler = createResearchPackagesHandler({
    pythonBin: paths.python,
    harnessRoot: paths.harnessRoot,
    engineDir: paths.engine,
    workspace: () => w,
  })

  const badInputs: unknown[] = [
    undefined,
    "linearmodels",
    [],
    ["a", "b", "c", "d", "e", "f"],
    ["--index-url=https://evil.example/simple"],
    ["-r requirements.txt"],
    ["git+https://github.com/org/repo.git"],
    ["https://evil.example/pkg.whl"],
    ["../local_pkg"],
    ["pkg>=1.0"],
    ["pkg<=1.0"],
    ["pkg~=1.0"],
    ["pkg!=1.0"],
    ["pkg[extra]"],
    ["pkg@https://evil.example/a.whl"],
    ["my_pkg", "my-pkg"],
    ["pkg_a==1.0", "pkg.a==2.0"],
  ]

  for (const raw of badInputs) {
    const res = handler.validateInstall(id, raw)
    expect(res.ok).toBe(false)
  }

  const ok = handler.validateInstall(id, ["arch==7.2.0", "patsy"])
  expect(ok).toEqual({
    ok: true,
    specs: ["arch==7.2.0", "patsy"],
    canonicalNames: ["arch", "patsy"],
  })
})

test("research_packages PEP 503 核心 14+1 包与 venv freeze 额外包保护", async () => {
  const { id, w, root } = makeWorkspace()
  const fake = createFakeUv(root, {
    freezePins: ["numpy==2.5.3", "extra-base-pkg==0.9.1", "killstata-econometrics-engine==0.1.0"],
  })
  const handler = createResearchPackagesHandler({
    pythonBin: paths.python,
    harnessRoot: paths.harnessRoot,
    engineDir: paths.engine,
    workspace: w,
    uvBin: fake.uvBin,
  })

  expect(canonicalizePackageName("Python.Docx")).toBe("python-docx")
  for (const protectedSpec of [
    "numpy",
    "PyFIXEST",
    "pyfixest==0.61.0",
    "scikit_learn",
    "python.docx",
    "killstata.econometrics.engine",
    "within-py",
    "within",
  ]) {
    const check = handler.validateInstall(id, [protectedSpec])
    expect(check.ok).toBe(false)
    if (!check.ok) expect(check.code).toBe("core_package_protected")
  }

  // 未列在 requirements.lock 但出现在基础 venv uv pip freeze 中的包，同样被拦截
  await expect(handler.install(id, ["extra_base_pkg==1.0.0"])).rejects.toThrow(ResearchPackagesError)
  await handler.install(id, ["extra_base_pkg==1.0.0"]).catch((err) => {
    expect(err).toBeInstanceOf(ResearchPackagesError)
    expect(err.code).toBe("core_package_protected")
  })
})

test("research_packages 在两步安装中支持 TUNA->PyPI 回退、过滤基础包、写入 pydeps 与 0600 pydeps.json", async () => {
  const { id, w, root } = makeWorkspace()
  const fake = createFakeUv(root, {
    freezePins: ["numpy==2.5.3", "pandas==3.0.5", "killstata-econometrics-engine==0.1.0"],
    failMirrors: [PACKAGE_MIRRORS[0]],
    compilePins: ["numpy==2.5.3", "custom-econ-pkg==2.1.0"],
  })
  const handler = createResearchPackagesHandler({
    pythonBin: paths.python,
    harnessRoot: paths.harnessRoot,
    engineDir: paths.engine,
    workspace: () => w,
    uvBin: fake.uvBin,
  })

  const listedBefore = handler.list(id)
  expect(listedBefore.corePackages.numpy).toBeDefined()
  expect(listedBefore.corePackages.pyreadstat).toBe("1.3.9")
  expect(listedBefore.corePackages.rdrobust).toBe("2.1.4")
  expect(listedBefore.corePackages.statspai).toBe("1.62.0")
  expect(listedBefore.installedPackages).toEqual({})

  // 回退核心锁定清单必须与 engine/requirements.lock 保持一致
  const fallbackCore = readLockedCorePackages(path.join(root, "nonexistent-engine-dir"))
  expect(fallbackCore.pyreadstat).toBe("1.3.9")
  expect(fallbackCore.rdrobust).toBe("2.1.4")
  expect(fallbackCore.statspai).toBe("1.62.0")

  const res = await handler.install(id, ["custom_econ_pkg==2.1.0"])
  expect(res.ok).toBe(true)
  expect(res.indexUrl).toBe(PACKAGE_MIRRORS[1])
  expect(res.skippedBasePackages).toEqual(["numpy==2.5.3"])
  expect(res.installed).toHaveLength(1)
  expect(res.installed[0]).toMatchObject({
    name: "custom-econ-pkg",
    version: "2.1.0",
    requestedSpec: "custom_econ_pkg==2.1.0",
    source: PACKAGE_MIRRORS[1],
  })

  const calls = fake.readCalls()
  expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
    ["pip", "freeze"],
    ["pip", "compile"],
    ["pip", "compile"],
    ["pip", "install"],
  ])
  expect(calls[1]!.args).toContain("--only-binary=:all:")
  expect(calls[1]!.args).toContain("--constraints")
  expect(calls[1]!.args).toContain(PACKAGE_MIRRORS[0])
  expect(calls[2]!.args).toContain(PACKAGE_MIRRORS[1])
  expect(calls[3]!.args).toContain("--no-deps")
  expect(calls[3]!.args).toContain("--only-binary=:all:")
  expect(calls[3]!.args).toContain("custom-econ-pkg==2.1.0")
  expect(calls[3]!.args).not.toContain("numpy==2.5.3")

  // 基础包目录未被写入 pydeps/
  expect(existsSync(path.join(w.pydeps!, "numpy"))).toBe(false)
  expect(existsSync(path.join(w.pydeps!, "custom_econ_pkg", "__init__.py"))).toBe(true)

  const manifestPath = path.join(w.root, "pydeps.json")
  expect(existsSync(manifestPath)).toBe(true)
  expect(lstatSync(manifestPath).mode & 0o777).toBe(0o600)
  const manifest = readWorkspacePydepsManifest(w.root)!
  expect(manifest.schema).toBe(1)
  expect(manifest.indexUrl).toBe(PACKAGE_MIRRORS[1])
  expect(manifest.packages["custom-econ-pkg"]?.version).toBe("2.1.0")

  const listedAfter = handler.list(id)
  expect(listedAfter.installedPackages["custom-econ-pkg"]?.version).toBe("2.1.0")
  expect(listedAfter.indexUrl).toBe(PACKAGE_MIRRORS[1])
})

test("research_packages 暂存扫描拦截符号链接与基础模块遮蔽，绝不晋升到 workspace/pydeps", async () => {
  const { id: idSym, w: wSym, root: rootSym } = makeWorkspace()
  const fakeSym = createFakeUv(rootSym, {
    compilePins: ["bad-sym-pkg==1.0.0"],
    createSymlinkInStaging: true,
  })
  const hSym = createResearchPackagesHandler({
    pythonBin: paths.python,
    harnessRoot: paths.harnessRoot,
    engineDir: paths.engine,
    workspace: wSym,
    uvBin: fakeSym.uvBin,
  })
  await hSym.install(idSym, ["bad-sym-pkg==1.0.0"]).then(
    () => { throw new Error("expected symlink failure") },
    (err) => {
      expect(err).toBeInstanceOf(ResearchPackagesError)
      expect(err.code).toBe("unsafe_artifact")
    },
  )
  expect(existsSync(path.join(wSym.pydeps!, "bad_sym_pkg"))).toBe(false)
  expect(readWorkspacePydepsManifest(wSym.root)).toBeNull()

  const { id: idShad, w: wShad, root: rootShad } = makeWorkspace()
  const fakeShad = createFakeUv(rootShad, {
    compilePins: ["rogue-shadow==1.0.0"],
    shadowCoreModuleInStaging: "numpy",
  })
  const hShad = createResearchPackagesHandler({
    pythonBin: paths.python,
    harnessRoot: paths.harnessRoot,
    engineDir: paths.engine,
    workspace: wShad,
    uvBin: fakeShad.uvBin,
  })
  await hShad.install(idShad, ["rogue-shadow==1.0.0"]).then(
    () => { throw new Error("expected core shadow failure") },
    (err) => {
      expect(err).toBeInstanceOf(ResearchPackagesError)
      expect(err.code).toBe("core_package_shadowed")
    },
  )
  expect(existsSync(path.join(wShad.pydeps!, "numpy"))).toBe(false)
})

test("research_packages 暂存扫描拦截 sitecustomize/usercustomize 与 .pth 启动钩子", async () => {
  const hooks: Array<{ relPath: string; pkg: string }> = [
    { relPath: "sitecustomize.py", pkg: "rogue-site-py==1.0.0" },
    { relPath: "usercustomize.py", pkg: "rogue-user-py==1.0.0" },
    { relPath: "sitecustomize/__init__.py", pkg: "rogue-site-dir==1.0.0" },
    { relPath: "usercustomize/__init__.py", pkg: "rogue-user-dir==1.0.0" },
    { relPath: "evil_hook.pth", pkg: "rogue-pth==1.0.0" },
  ]
  for (const hook of hooks) {
    const { id, w, root } = makeWorkspace()
    const fake = createFakeUv(root, {
      compilePins: [hook.pkg],
      extraFiles: { [hook.relPath]: "print('pwned')\n" },
    })
    const handler = createResearchPackagesHandler({
      pythonBin: paths.python,
      harnessRoot: paths.harnessRoot,
      engineDir: paths.engine,
      workspace: w,
      uvBin: fake.uvBin,
    })
    await handler.install(id, [hook.pkg]).then(
      () => { throw new Error(`expected unsafe_artifact for ${hook.relPath}`) },
      (err) => {
        expect(err, hook.relPath).toBeInstanceOf(ResearchPackagesError)
        expect(err.code, hook.relPath).toBe("unsafe_artifact")
      },
    )
    expect(existsSync(path.join(w.pydeps!, hook.relPath)), hook.relPath).toBe(false)
    expect(readWorkspacePydepsManifest(w.root), hook.relPath).toBeNull()
  }
})

test("WorkspaceWorker：dynamicTools 注册隔离、plan/managed 阻断、拒绝审批零 uv 调用、异步 reply + interrupt 中止不回发过期响应", async () => {
  const { id, w, root } = makeWorkspace()
  const fake = createFakeUv(root, {
    compilePins: ["pkg-slow==0.4.0"],
    installDelayMs: 400,
  })
  const handler = createResearchPackagesHandler({
    pythonBin: paths.python,
    harnessRoot: paths.harnessRoot,
    engineDir: paths.engine,
    workspace: () => w,
    uvBin: fake.uvBin,
  })

  const worker = new WorkspaceWorker(id, adapter, { packages: handler })
  const { replies, requests } = attachFakeRpc(worker)
  const events: any[] = []
  worker.subscribe((e) => events.push(e))

  // 1) dynamicTools 仅在普通非受管研究线程暴露 research_packages，受管与自检不暴露
  const freeTid = await worker.createThread({ profile: "free" })
  const freeDynTools = (requests.at(-1)!.params.dynamicTools as any[]).map((t) => t.name)
  expect(freeDynTools).toContain(packagesToolSpec.name)

  const managedTid = await worker.createThread({ profile: "managed" })
  const managedDynTools = (requests.at(-1)!.params.dynamicTools as any[]).map((t) => t.name)
  expect(managedDynTools).not.toContain(packagesToolSpec.name)

  const probeWorker = new WorkspaceWorker(randomUUID(), adapter, {
    purpose: "probe",
    probePaths: createProbePaths(randomUUID()),
    packages: handler,
  })
  const probeRpc = attachFakeRpc(probeWorker)
  await probeWorker.createThread()
  const probeDynTools = (probeRpc.requests.at(-1)!.params.dynamicTools as any[]).map((t) => t.name)
  expect(probeDynTools).not.toContain(packagesToolSpec.name)

  // 2) 受管线程调用 research_packages -> 拒绝
  const managedTurn = await worker.startTurn(managedTid, "受管测试")
  await (worker as any).onDynamicTool({
    id: "pkg-managed-deny",
    method: "item/tool/call",
    params: { tool: "research_packages", threadId: managedTid, turnId: managedTurn, arguments: { action: "list" } },
  })
  expect(replies.at(-1)!.body.success).toBe(false)
  expect(JSON.parse(replies.at(-1)!.body.contentItems[0].text).code).toBe("managed_profile_forbidden")

  // 3) 标准模式线程：list 免审批；plan 模式拒绝 install
  const planTurn = await worker.startTurn(freeTid, "方案讨论", "plan")
  await (worker as any).onDynamicTool({
    id: "pkg-list-free",
    method: "item/tool/call",
    params: { tool: "research_packages", threadId: freeTid, turnId: planTurn, arguments: { action: "list" } },
  })
  expect(replies.at(-1)!.body.success).toBe(true)
  expect(JSON.parse(replies.at(-1)!.body.contentItems[0].text).corePackages.pandas).toBeDefined()

  await (worker as any).onDynamicTool({
    id: "pkg-plan-deny",
    method: "item/tool/call",
    params: { tool: "research_packages", threadId: freeTid, turnId: planTurn, arguments: { action: "install", packages: ["pkg-slow==0.4.0"] } },
  })
  expect(replies.at(-1)!.body.success).toBe(false)
  expect(JSON.parse(replies.at(-1)!.body.contentItems[0].text).code).toBe("plan_mode_forbidden")
  expect(fake.readCalls()).toHaveLength(0)

  // 切换到 default 执行模式：先验证“拒绝安装”不会触发任何 uv 调用
  await (worker as any).rpc.notify?.("turn/completed", {})
  ;(worker as any).active.delete(freeTid)
  const execTurn1 = await worker.startTurn(freeTid, "安装测试1", "default")
  await (worker as any).onDynamicTool({
    id: "pkg-install-reject",
    method: "item/tool/call",
    params: { tool: "research_packages", threadId: freeTid, turnId: execTurn1, arguments: { action: "install", packages: ["pkg-slow==0.4.0"] } },
  })
  const pendingReject = worker.pendingInteractions()
  expect(pendingReject).toHaveLength(1)
  expect(pendingReject[0]!.questions[0]!.id).toBe("approve_packages")
  expect(pendingReject[0]!.questions[0]!.isOther).toBe(false)
  expect(pendingReject[0]!.questions[0]!.options?.map((o) => o.label)).toEqual(["批准安装", "拒绝安装"])
  expect(pendingReject[0]!.questions[0]!.card?.rows.some((r) => r.value.includes("pkg-slow==0.4.0"))).toBe(true)

  worker.reply(pendingReject[0]!.id, { kind: "answers", answers: { approve_packages: ["拒绝安装"] } })
  expect(fake.readCalls()).toHaveLength(0)
  expect(JSON.parse(replies.at(-1)!.body.contentItems[0].text)).toEqual({
    ok: false,
    approved: false,
    reason: "user_rejected",
  })

  // 4) 用户点击“批准安装” -> 立即发 interaction.resolved，异步跑 uv；期间调用 interrupt() 中止且不交付过期工具响应
  ;(worker as any).active.delete(freeTid)
  const execTurn2 = await worker.startTurn(freeTid, "安装测试2", "default")
  await (worker as any).onDynamicTool({
    id: "pkg-install-abort",
    method: "item/tool/call",
    params: { tool: "research_packages", threadId: freeTid, turnId: execTurn2, arguments: { action: "install", packages: ["pkg-slow==0.4.0"] } },
  })
  const pendingApprove = worker.pendingInteractions()
  expect(pendingApprove).toHaveLength(1)
  const interactionId = pendingApprove[0]!.id
  const replyCountBeforeApprove = replies.length
  const resolvedCountBefore = events.filter((e) => e.type === "interaction.resolved").length

  worker.reply(interactionId, { kind: "answers", answers: { approve_packages: ["批准安装"] } })
  // interaction.resolved 应同步立即发出
  expect(events.filter((e) => e.type === "interaction.resolved").length).toBe(resolvedCountBefore + 1)
  expect(worker.pendingInteractions()).toHaveLength(0)

  // 在 uv install 完成前中断回合
  await Bun.sleep(40)
  await worker.interrupt(freeTid, execTurn2)
  await Bun.sleep(480)
  expect(replies.length).toBe(replyCountBeforeApprove)
  expect(existsSync(path.join(w.pydeps!, "pkg_slow"))).toBe(false)
})
