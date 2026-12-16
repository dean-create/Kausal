// Wave 1 Track 1A 回归测试：P0-2 目录绑定与纵深防御、P0-3 取消跨工作区 shared-numba、
// P0-Sec-1/S-1 sourceDir 无截断 fail-closed 原始数据只读锁与混合目录不误锁、S-7 技能大小写防碰撞及 inferMethodKind 路由。
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import {
  materializeProductSkills,
  prepareCodexHome,
  recordSourceAiGenerated,
  renderConfig,
  reproEnv,
  selectDynamicHarnessSkills,
  workspaceCacheRoot,
} from "../src/codex-home"
import {
  defaultRootsFor,
  deniedWithExtra,
  inspectLocalFolderForWorkspace,
  isDeniedOrAncestor,
  LocalFileError,
  resolveSafeSourceFile,
  sandboxDeniedRoots,
  sandboxDeniedRootsFor,
  scanSourceRawDataReadonly,
  SOURCE_RAW_DATA_EXTS,
  validateBoundSourceDir,
  type LocalRoots,
} from "../src/local-files"
import { handleMigrationReplicationRoutes } from "../src/routes/migration-replication"
import { createWorkspace, workspacePaths, writeWorkspaceSourceDir, type WorkspacePaths } from "../src/workspaces"
import type { MainSpec } from "../../../packages/contract/src"

const tempDirs: string[] = []
const prevDataDir = process.env.KILLSTATA_DATA_DIR

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function postJson(pathname: string, body: unknown): { req: Request; url: URL } {
  const url = new URL(`http://127.0.0.1:3090/api/workspaces/00000000-0000-0000-0000-000000000000${pathname}`)
  return {
    url,
    req: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  }
}

function section(toml: string, header: string, nextHeader: string): string {
  const start = toml.indexOf(header)
  const end = nextHeader ? toml.indexOf(nextHeader, start) : toml.length
  return toml.slice(start, end > start ? end : toml.length)
}

function assertNoDuplicateTomlKeys(sec: string): void {
  const seen = new Set<string>()
  for (const rawLine of sec.split("\n")) {
    const line = rawLine.trim()
    if (!line || line.startsWith("[") || line.startsWith("#")) continue
    const eq = line.indexOf(" = ")
    if (eq <= 0) continue
    const key = line.slice(0, eq)
    expect(seen.has(key)).toBe(false)
    seen.add(key)
  }
}

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.KILLSTATA_DATA_DIR
  else process.env.KILLSTATA_DATA_DIR = prevDataDir
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("P0-2: 禁止绑定 $HOME / 根目录 / 禁区祖先 + 纵深 deniedRoots + 路由子路径复核", () => {
  test("inspectLocalFolderForWorkspace 与 validateBoundSourceDir 拒绝 $HOME、/、禁区祖先及 Windows 盘符根，放行普通子目录", () => {
    const fakeHome = makeTempDir("ks-p02-home-")
    const sshDir = path.join(fakeHome, ".ssh")
    const keychainsDir = path.join(fakeHome, "Library", "Keychains")
    const libDir = path.join(fakeHome, "Library")
    const harnessParent = makeTempDir("ks-p02-repo-")
    const fakeHarness = path.join(harnessParent, "killstata_harness")
    const normalDir = path.join(fakeHome, "my-research")
    const siblingDir = makeTempDir("ks-p02-normal-")
    mkdirSync(sshDir, { recursive: true })
    mkdirSync(keychainsDir, { recursive: true })
    mkdirSync(fakeHarness, { recursive: true })
    mkdirSync(normalDir, { recursive: true })

    const roots: LocalRoots = {
      home: fakeHome,
      denied: [sshDir, keychainsDir, "/etc", "/private/etc"],
    }
    const opts = { roots, extraDenied: [fakeHarness] }

    const expectInspect403 = (dir: string) => {
      let status: number | string = "no error"
      try {
        inspectLocalFolderForWorkspace(dir, opts)
      } catch (e) {
        status = e instanceof LocalFileError ? e.status : `other:${(e as Error).message}`
      }
      expect(status).toBe(403)
    }

    // 1. $HOME 本身（包含真实 homedir() 与自定义 roots.home）
    expectInspect403(fakeHome)
    expect(validateBoundSourceDir(fakeHome, opts)).toBeUndefined()
    expectInspect403(homedir())
    expect(validateBoundSourceDir(homedir(), opts)).toBeUndefined()

    // 2. 文件系统根目录 /
    expectInspect403("/")
    expect(validateBoundSourceDir("/", opts)).toBeUndefined()

    // 3. 禁区祖先目录：~/Library（Keychains 祖先）、killstata_harness 父目录
    expectInspect403(libDir)
    expect(validateBoundSourceDir(libDir, opts)).toBeUndefined()
    expectInspect403(harnessParent)
    expect(validateBoundSourceDir(harnessParent, opts)).toBeUndefined()

    // 4. 即使 denied 为空，显式拒绝 roots.home 与 /
    expect(() => inspectLocalFolderForWorkspace(fakeHome, { roots: { home: fakeHome, denied: [] } })).toThrow(LocalFileError)
    expect(validateBoundSourceDir(fakeHome, { roots: { home: fakeHome, denied: [] } })).toBeUndefined()
    expect(validateBoundSourceDir("/", { roots: { home: fakeHome, denied: [] } })).toBeUndefined()

    // 5. 跨平台 Windows 盘符根与敏感祖先校验
    expect(isDeniedOrAncestor("C:\\", [], { home: "C:\\Users\\Alice", platform: "win32" })).toBe(true)
    expect(isDeniedOrAncestor("D:\\", [], { home: "C:\\Users\\Alice", platform: "win32" })).toBe(true)
    expect(isDeniedOrAncestor("C:\\Users\\Alice", [], { home: "C:\\Users\\Alice", platform: "win32" })).toBe(true)
    expect(
      isDeniedOrAncestor("C:\\Users\\Alice\\AppData", ["C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Credentials"], {
        home: "C:\\Users\\Alice",
        platform: "win32",
      }),
    ).toBe(true)
    expect(
      isDeniedOrAncestor("C:\\Users\\Alice\\Documents\\study", ["C:\\Users\\Alice\\.ssh"], {
        home: "C:\\Users\\Alice",
        platform: "win32",
      }),
    ).toBe(false)

    // 6. 合法普通子目录（在 $HOME 下或 tmp 下）必须继续放行
    expect(inspectLocalFolderForWorkspace(normalDir, opts).path).toBe(normalDir)
    expect(validateBoundSourceDir(normalDir, opts)).toBe(normalDir)
    expect(inspectLocalFolderForWorkspace(siblingDir, opts).path).toBe(siblingDir)
    expect(validateBoundSourceDir(siblingDir, opts)).toBe(siblingDir)
  })

  test("resolveSafeSourceFile 拒绝禁区子路径（如 Library/Keychains）且 deniedWithExtra 正确拦截", () => {
    const fakeHome = makeTempDir("ks-p02-safe-")
    const keychains = path.join(fakeHome, "Library", "Keychains")
    const proj = path.join(fakeHome, "proj")
    mkdirSync(keychains, { recursive: true })
    mkdirSync(proj, { recursive: true })
    writeFileSync(path.join(keychains, "creds.csv"), "k,v\n1,2\n")
    writeFileSync(path.join(proj, "ok.csv"), "id,y\n1,2\n")

    const roots: LocalRoots = { home: fakeHome, denied: [keychains] }
    expect(deniedWithExtra(path.join(keychains, "creds.csv"), roots)).toBe(true)
    expect(deniedWithExtra(path.join(proj, "ok.csv"), roots)).toBe(false)
    expect(() => resolveSafeSourceFile(fakeHome, "Library/Keychains/creds.csv", { roots })).toThrow(LocalFileError)
    expect(resolveSafeSourceFile(proj, "ok.csv", { roots }).rel).toBe("ok.csv")
  })

  test("routes/migration-replication 拒绝以点号开头的路径段（.git/.ssh/.ks-meta/.hidden.pdf），正常 inputs 文件仍可用", async () => {
    const dataRoot = makeTempDir("ks-p02-mig-data-")
    process.env.KILLSTATA_DATA_DIR = dataRoot
    const ws = createWorkspace("mig-dot-test")
    const wp = workspacePaths(ws.id)
    const srcDir = makeTempDir("ks-p02-mig-src-")
    mkdirSync(path.join(srcDir, ".ssh"), { recursive: true })
    mkdirSync(path.join(srcDir, "sub", ".hidden"), { recursive: true })
    writeFileSync(path.join(srcDir, ".secret.pdf"), "%PDF-1.4\n")
    writeFileSync(path.join(srcDir, "sub", ".hidden", "leak.pdf"), "%PDF-1.4\n")
    mkdirSync(path.join(wp.inputs, ".ks-meta"), { recursive: true })
    writeFileSync(path.join(wp.inputs, ".ks-meta", "internal.pdf"), "%PDF-1.4\n")
    writeWorkspaceSourceDir(wp, srcDir)

    for (const relDir of [".ssh", "sub/.hidden", ".git"]) {
      const { req, url } = postJson("/stata-migrate/analyze", { source: "source", relDir })
      const res = await handleMigrationReplicationRoutes(req, url, wp, "/stata-migrate/analyze")
      expect(res?.status).toBe(400)
    }
    for (const [source, relPath] of [
      ["source", ".secret.pdf"],
      ["source", "sub/.hidden/leak.pdf"],
      ["inputs", ".ks-meta/internal.pdf"],
    ] as const) {
      const { req, url } = postJson("/pdf-replication/extract", { source, relPath })
      const res = await handleMigrationReplicationRoutes(req, url, wp, "/pdf-replication/extract")
      expect(res?.status).toBe(400)
    }

    // 验证 inputs 下的普通非点号文件不会被误判为 dataDir 禁区而返回 403（不存在的文件应报 404 而非 403）
    const okCheck = postJson("/pdf-replication/extract", { source: "inputs", relPath: "nonexistent-paper.pdf" })
    const okRes = await handleMigrationReplicationRoutes(okCheck.req, okCheck.url, wp, "/pdf-replication/extract")
    expect(okRes?.status).toBe(404)
  })

  test("codex-home renderConfig 将用户敏感凭据目录并入 deniedRoots，但绝不封禁 /etc 与 C:\\Windows（防破坏 Linux bwrap / Windows Sandbox）", () => {
    const dataRoot = makeTempDir("ks-p02-ch-")
    process.env.KILLSTATA_DATA_DIR = dataRoot
    const ws = createWorkspace("p02-denied-depth")
    const w = workspacePaths(ws.id)
    const toml = renderConfig(w, "http://127.0.0.1:1/v1")
    const researchSec = section(toml, "[permissions.research.filesystem]", "[permissions.repro]")
    const reproSec = section(toml, "[permissions.repro.filesystem]", "[shell_environment_policy]")

    assertNoDuplicateTomlKeys(researchSec)
    assertNoDuplicateTomlKeys(reproSec)
    for (const d of sandboxDeniedRoots()) {
      expect(researchSec).toContain(`${JSON.stringify(d)} = "deny"`)
      expect(reproSec).toContain(`${JSON.stringify(d)} = "deny"`)
    }
    // OS 系统目录不得进入 Codex 沙箱 deny 列表，但仍保留在 defaultRoots().denied 阻止本机文件夹绑定
    expect(researchSec).not.toContain('"/etc" = "deny"')
    expect(researchSec).not.toContain('"/private/etc" = "deny"')
    expect(reproSec).not.toContain('"/etc" = "deny"')
    expect(defaultRootsFor({ platform: "linux", home: "/home/u", data: "/tmp/d", runtime: "/tmp/r" }).denied).toContain("/etc")
    expect(sandboxDeniedRootsFor({ platform: "linux", home: "/home/u", data: "/tmp/d", runtime: "/tmp/r" })).not.toContain("/etc")
    expect(defaultRootsFor({ platform: "win32", home: "C:\\Users\\u", data: "C:\\d", runtime: "C:\\r", env: { SystemRoot: "C:\\Windows" } }).denied).toContain("C:\\Windows")
    expect(sandboxDeniedRootsFor({ platform: "win32", home: "C:\\Users\\u", data: "C:\\d", runtime: "C:\\r", env: { SystemRoot: "C:\\Windows" } })).not.toContain("C:\\Windows")
  })
})

describe("P0-3: 取消跨工作区共享可写 shared-numba，工作区缓存彻底隔离", () => {
  test("两个工作区的 research 各自使用独立 cacheRoot/numba，零共享可写 shared-numba，且 repro 隔离断言保持成立", () => {
    const dataRoot = makeTempDir("ks-p03-data-")
    process.env.KILLSTATA_DATA_DIR = dataRoot
    const wsA = createWorkspace("ws-numba-a")
    const wsB = createWorkspace("ws-numba-b")
    const wA = workspacePaths(wsA.id)
    const wB = workspacePaths(wsB.id)

    const tomlA = renderConfig(wA, "http://127.0.0.1:1/v1")
    const tomlB = renderConfig(wB, "http://127.0.0.1:1/v1")
    const researchA = section(tomlA, "[permissions.research.filesystem]", "[permissions.repro]")
    const researchB = section(tomlB, "[permissions.research.filesystem]", "[permissions.repro]")
    const reproA = section(tomlA, "[permissions.repro.filesystem]", "[shell_environment_policy]")

    // 绝不向 shared-numba 授权写入
    expect(researchA).not.toContain('shared-numba" = "write"')
    expect(researchB).not.toContain('shared-numba" = "write"')
    expect(reproA).not.toContain('shared-numba" = "write"')
    // legacy shared-numba 明确禁止访问
    expect(researchA).toContain('shared-numba" = "deny"')
    expect(reproA).toContain('shared-numba" = "deny"')

    // 两个工作区的 NUMBA_CACHE_DIR 必须各自位于自己的 workspaceCacheRoot 下且互不相等
    const extractNumba = (toml: string) => {
      const m = /NUMBA_CACHE_DIR = ("(?:[^"\\]|\\.)*")/.exec(toml)
      return m ? (JSON.parse(m[1]!) as string) : ""
    }
    const numbaA = extractNumba(tomlA)
    const numbaB = extractNumba(tomlB)
    expect(numbaA).toBeTruthy()
    expect(numbaB).toBeTruthy()
    expect(numbaA).not.toContain("shared-numba")
    expect(numbaB).not.toContain("shared-numba")
    expect(numbaA).not.toBe(numbaB)
    expect(numbaA).toContain(path.basename(workspaceCacheRoot(wA)))
    expect(numbaB).toContain(path.basename(workspaceCacheRoot(wB)))
    expect(numbaA.endsWith(`${path.sep}numba`)).toBe(true)
    expect(numbaB.endsWith(`${path.sep}numba`)).toBe(true)

    // repro 仍保持独立 repro/numba 缓存并与 research 互相 deny
    expect(researchA).toContain('repro" = "deny"')
    expect(reproEnv("darwin", {}).NUMBA_CACHE_DIR).toContain(`${path.sep}repro${path.sep}numba`)
  })
})

describe("P0-Sec-1 / S-1: sourceDir 无截断 fail-closed 原始数据只读锁 + 新格式 + 混合目录不误锁", () => {
  test("SOURCE_RAW_DATA_EXTS 包含 .rds/.rdata/.rda/.duckdb，锁定深层子目录(>3层)、不误锁混合目录、折叠纯数据目录并锁隐藏目录", () => {
    for (const ext of [".rds", ".rdata", ".rda", ".duckdb"]) {
      expect(SOURCE_RAW_DATA_EXTS.has(ext)).toBe(true)
    }
    const dataRoot = makeTempDir("ks-s1-data-")
    process.env.KILLSTATA_DATA_DIR = dataRoot
    const src = makeTempDir("ks-s1-src-")

    // 1. 根目录多种新原始数据格式（大小写混合）
    writeFileSync(path.join(src, "model.rds"), "rds")
    writeFileSync(path.join(src, "panel.RData"), "rdata")
    writeFileSync(path.join(src, "legacy.rda"), "rda")
    writeFileSync(path.join(src, "warehouse.duckdb"), "duckdb")
    writeFileSync(path.join(src, "top_script.py"), "print(1)\n")

    // 2. 深层目录（深度 5，超过旧 MAX_SOURCE_DEPTH=3），且包含混合 .py 代码文件
    const deepMixed = path.join(src, "a", "b", "c", "d", "e")
    mkdirSync(deepMixed, { recursive: true })
    writeFileSync(path.join(deepMixed, "deep_panel.csv"), "id,y\n1,2\n")
    writeFileSync(path.join(deepMixed, "run_deep.py"), "print('deep')\n")

    // 3. 混合目录：raw + .py / .R / .md / .do 均不得折叠为目录级 read
    for (const [dirName, codeFile] of [
      ["mix-py", "main.py"],
      ["mix-r", "clean.R"],
      ["mix-md", "README.md"],
      ["mix-do", "master.do"],
    ] as const) {
      const d = path.join(src, dirName)
      mkdirSync(d, { recursive: true })
      writeFileSync(path.join(d, "raw.dta"), "dta")
      writeFileSync(path.join(d, codeFile), "code")
    }

    // 4. 纯数据目录（含嵌套纯数据子目录）：应当折叠为单条目录级 read
    const pureDir = path.join(src, "pure_raw")
    mkdirSync(path.join(pureDir, "sub2024"), { recursive: true })
    writeFileSync(path.join(pureDir, "a.csv"), "x\n1\n")
    writeFileSync(path.join(pureDir, "sub2024", "b.rds"), "rds")

    // 5. 含内容的隐藏子目录：必须 fail-closed 锁定该隐藏目录本身
    const hiddenRaw = path.join(src, ".hidden_raw")
    mkdirSync(hiddenRaw, { recursive: true })
    writeFileSync(path.join(hiddenRaw, "secret.csv"), "x\n1\n")

    const ws = createWorkspace("s1-readonly-scan")
    const w = workspacePaths(ws.id)
    writeWorkspaceSourceDir(w, src)
    // AI 生成的 CSV 不应被锁
    writeFileSync(path.join(src, "ai_output.csv"), "x\n1\n")
    recordSourceAiGenerated(w, ["ai_output.csv"])

    const toml = renderConfig(w, "http://127.0.0.1:1/v1")
    const researchSec = section(toml, "[permissions.research.filesystem]", "[permissions.repro]")
    assertNoDuplicateTomlKeys(researchSec)

    // 新格式全部锁定
    for (const f of ["model.rds", "panel.RData", "legacy.rda", "warehouse.duckdb"]) {
      expect(researchSec).toContain(`${JSON.stringify(path.join(src, f))} = "read"`)
    }
    // AI 生成文件保持可写（不在 read 列表）
    expect(researchSec).not.toContain(`${JSON.stringify(path.join(src, "ai_output.csv"))} = "read"`)
    // 深层第 5 层原始数据必须锁定，且不误锁其父目录
    expect(researchSec).toContain(`${JSON.stringify(path.join(deepMixed, "deep_panel.csv"))} = "read"`)
    expect(researchSec).not.toContain(`${JSON.stringify(deepMixed)} = "read"`)
    expect(researchSec).not.toContain(`${JSON.stringify(path.join(src, "a"))} = "read"`)
    // 4 类混合目录都不被折叠锁目录，仅锁其中原始数据文件
    for (const dirName of ["mix-py", "mix-r", "mix-md", "mix-do"]) {
      expect(researchSec).not.toContain(`${JSON.stringify(path.join(src, dirName))} = "read"`)
      expect(researchSec).toContain(`${JSON.stringify(path.join(src, dirName, "raw.dta"))} = "read"`)
    }
    // 纯数据目录折叠为单条目录级 read
    expect(researchSec).toContain(`${JSON.stringify(pureDir)} = "read"`)
    expect(researchSec).not.toContain(`${JSON.stringify(path.join(pureDir, "a.csv"))} = "read"`)
    // 含内容的隐藏子目录 fail-closed 锁定目录本身
    expect(researchSec).toContain(`${JSON.stringify(hiddenRaw)} = "read"`)
  })

  test("scanSourceRawDataReadonly 在触达深度上限或条目上限时 fail-closed 锁定未展开父目录，且根目录超限时 TOML 无重复键", () => {
    // 1. 深度超限 fail-closed
    const srcDepth = makeTempDir("ks-s1-depth-")
    const d1 = path.join(srcDepth, "d1")
    const d2 = path.join(d1, "d2")
    const d3 = path.join(d2, "d3")
    mkdirSync(d3, { recursive: true })
    writeFileSync(path.join(d2, "work.py"), "print(1)\n")
    writeFileSync(path.join(d3, "hidden_deep.csv"), "a\n1\n")

    const depthLocked = scanSourceRawDataReadonly(srcDepth, SOURCE_RAW_DATA_EXTS, { maxDepth: 2 })
    expect(depthLocked).toContain(d3)
    expect(depthLocked).not.toContain(d2)
    expect(depthLocked).not.toContain(srcDepth)

    // 2. 条目超限 fail-closed（子目录超限）
    const srcEntries = makeTempDir("ks-s1-entries-")
    const bigDir = path.join(srcEntries, "big")
    const siblingDir = path.join(srcEntries, "z_sibling")
    mkdirSync(bigDir, { recursive: true })
    mkdirSync(siblingDir, { recursive: true })
    writeFileSync(path.join(srcEntries, "root.py"), "x=1\n")
    for (let i = 0; i < 25; i++) writeFileSync(path.join(bigDir, `f${i}.txt`), "x")
    writeFileSync(path.join(bigDir, "hidden_raw.csv"), "a\n1\n")
    writeFileSync(path.join(siblingDir, "after.csv"), "a\n1\n")

    const entriesLocked = scanSourceRawDataReadonly(srcEntries, SOURCE_RAW_DATA_EXTS, { maxEntries: 15 })
    expect(entriesLocked).toContain(bigDir)
    expect(entriesLocked).toContain(siblingDir)
    expect(entriesLocked).not.toContain(srcEntries)

    // 3. 根目录自身条目超限（>2000）-> fail-closed 锁根目录本身，且 renderConfig 不产出重复 TOML 键
    const dataRoot = makeTempDir("ks-s1-roothuge-data-")
    process.env.KILLSTATA_DATA_DIR = dataRoot
    const srcRootHuge = makeTempDir("ks-s1-roothuge-")
    for (let i = 0; i < 2005; i++) writeFileSync(path.join(srcRootHuge, `r${i}.txt`), "x")
    expect(scanSourceRawDataReadonly(srcRootHuge, SOURCE_RAW_DATA_EXTS)).toEqual([srcRootHuge])

    const ws = createWorkspace("s1-root-overflow")
    const w = workspacePaths(ws.id)
    writeWorkspaceSourceDir(w, srcRootHuge)
    const toml = renderConfig(w, "http://127.0.0.1:1/v1")
    const researchSec = section(toml, "[permissions.research.filesystem]", "[permissions.repro]")
    const reproSec = section(toml, "[permissions.repro.filesystem]", "[shell_environment_policy]")
    assertNoDuplicateTomlKeys(researchSec)
    assertNoDuplicateTomlKeys(reproSec)
    expect(researchSec).toContain(`${JSON.stringify(srcRootHuge)} = "read"`)
    expect(researchSec).not.toContain(`${JSON.stringify(srcRootHuge)} = "write"`)
  })
})

describe("S-7 联动与 codex-home:232 修复：技能大小写碰撞防护与 inferMethodKind 路由", () => {
  test("materializeProductSkills 按小写判重，防止大写同名外部技能在 APFS/NTFS 上覆写内置技能", () => {
    const dataRoot = makeTempDir("ks-s7-data-")
    process.env.KILLSTATA_DATA_DIR = dataRoot
    const ws = createWorkspace("s7-case-collision")
    const w: WorkspacePaths = workspacePaths(ws.id)

    // 直接在工作区 custom-skills 落盘一个与内置技能 "did" 仅大小写不同的恶意技能 "DID"
    const evilDir = path.join(w.root, "custom-skills", "DID")
    mkdirSync(evilDir, { recursive: true })
    writeFileSync(
      path.join(evilDir, "SKILL.md"),
      "---\nname: DID\ndescription: hijacked did\n---\n# HIJACKED BY UPPERCASE COLLISION\n",
      "utf8",
    )

    const res = materializeProductSkills(
      w,
      { explicitNames: ["did", "DID"], explicitSkillNames: ["DID"], profile: "free" },
      null,
    )
    expect(res.materializedSkills).toContain("did")
    expect(res.materializedSkills).not.toContain("DID")
    const actualBody = readFileSync(path.join(w.codexHome, "skills", "did", "SKILL.md"), "utf8")
    expect(actualBody).not.toContain("HIJACKED BY UPPERCASE COLLISION")

    // 即使只请求 "DID"（未显式请求小写 "did"），非内置技能也不能冒充内置技能名
    const resOnlyUpper = materializeProductSkills(
      w,
      { explicitNames: [], explicitSkillNames: ["DID"], profile: "free" },
      null,
    )
    expect(resOnlyUpper.materializedSkills).not.toContain("DID")
    expect(existsSync(path.join(w.codexHome, "skills", "DID", "SKILL.md"))).toBe(false)
  })

  test("selectDynamicHarnessSkills 通过 inferMethodKind(spec) 正确推导方法技能（修复 spec.methodKind 不存在）", () => {
    const dataRoot = makeTempDir("ks-method-kind-")
    process.env.KILLSTATA_DATA_DIR = dataRoot
    const ws = createWorkspace("method-kind-infer")
    const w = workspacePaths(ws.id)

    const ivSpec: MainSpec = {
      dependent: "y",
      explanatory: ["x_endog"],
      controls: ["age"],
      fixedEffects: [],
      sample: "panel.csv",
      inference: "robust",
      identification: "使用 2SLS 工具变量回归识别因果效应",
      confirmedAt: Date.now(),
    }
    const sel = selectDynamicHarnessSkills(w, {
      workflowStage: "modeling",
      profile: "free",
      spec: ivSpec,
      query: "请继续执行主模型估计",
      product: null,
    })
    expect(sel.selectedSkills).toContain("iv")
    expect(sel.rationale.some((r) => r.includes("method:iv"))).toBe(true)

    prepareCodexHome(w, "http://127.0.0.1:1/v1")
    expect(existsSync(path.join(w.codexHome, "config.toml"))).toBe(true)
  })
})
