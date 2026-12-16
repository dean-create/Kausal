import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { browseLocal, copyIntoInputs, defaultRootsFor, inspectLocalFolderForWorkspace, isPathInside, LocalFileError, resolveRevealDirectory, validateBoundSourceDir, type LocalRoots } from "../src/local-files"

// 选本机目录里的数据文件导入工作区：只读、只能读数据文件、不能进密钥和我们自己的数据目录。
let home: string, outside: string, inputs: string, roots: LocalRoots
beforeEach(() => {
  // macOS 的临时目录是符号链接（/var → /private/var）：接口返回的是真实路径，测试也用真实路径
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-home-"))); outside = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-out-"))); inputs = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-inputs-")))
  for (const d of [".ssh", ".codex", ".killstata-harness", "data", "empty"]) mkdirSync(path.join(home, d))
  writeFileSync(path.join(home, ".ssh", "id_rsa.csv"), "secret")
  writeFileSync(path.join(home, ".codex", "auth.json"), "secret")
  writeFileSync(path.join(home, "data", "panel.csv"), "id,y\n1,2\n"); writeFileSync(path.join(home, "data", "notes.exe"), "x"); writeFileSync(path.join(home, "data", ".hidden.csv"), "x")
  writeFileSync(path.join(home, "data", "wide.xlsx"), "x")
  writeFileSync(path.join(home, "data", "survey.sav"), "x")
  writeFileSync(path.join(home, "data", "paper.pdf"), "x")
  writeFileSync(path.join(home, "data", "appendix.docx"), "x")
  roots = { home, denied: [path.join(home, ".ssh"), path.join(home, ".codex"), path.join(home, ".killstata-harness")] }
})
afterEach(() => { for (const d of [home, outside, inputs]) rmSync(d, { recursive: true, force: true }) })
const code = (fn: () => unknown) => { try { fn() } catch (e) { return e instanceof LocalFileError ? e.status : "other:" + (e as Error).message } return "no error" }
const codeAsync = async (fn: () => Promise<unknown>) => { try { await fn() } catch (e) { return e instanceof LocalFileError ? e.status : "other:" + (e as Error).message } return "no error" }

describe("browseLocal：只列目录和数据文件", () => {
  test("默认从用户主目录开始；目录在前，隐藏文件、非数据文件、符号链接都不列", () => {
    symlinkSync(path.join(home, "data"), path.join(home, "link-to-data"))
    const r = browseLocal(undefined, roots)
    expect(r.path).toBe(home)
    expect(r.entries.map((e) => e.name)).toEqual(["data", "empty"])
    const d = browseLocal(path.join(home, "data"), roots)
    expect(d.entries.map((e) => `${e.kind}:${e.name}`)).toEqual(["file:appendix.docx", "file:panel.csv", "file:paper.pdf", "file:survey.sav", "file:wide.xlsx"])
    expect(d.entries[1]!.size).toBe(9)
    expect(d.parent).toBe(home)
  })
  test("路径必须是绝对路径、不含空字节、存在、是目录", () => {
    expect(code(() => browseLocal("data", roots))).toBe(400)
    expect(code(() => browseLocal("/tmp/a\0b", roots))).toBe(400)
    expect(code(() => browseLocal(path.join(home, "nope"), roots))).toBe(404)
    expect(code(() => browseLocal(path.join(home, "data", "panel.csv"), roots))).toBe(400)
  })
  test("密钥目录、Codex 目录和我们自己的数据目录不能列，也不出现在上一级的列表里", () => {
    for (const d of [".ssh", ".codex", ".killstata-harness"]) expect(code(() => browseLocal(path.join(home, d), roots))).toBe(403)
    mkdirSync(path.join(home, "visible-data-dir")); const custom: LocalRoots = { home, denied: [...roots.denied, path.join(home, "visible-data-dir")] }
    expect(browseLocal(home, custom).entries.map((e) => e.name)).not.toContain("visible-data-dir")
    expect(code(() => browseLocal(path.join(home, "visible-data-dir"), custom))).toBe(403)
  })
  test("绕不过：符号链接指向禁区、用 .. 回退进禁区，都按真实路径判断", () => {
    symlinkSync(path.join(home, ".ssh"), path.join(outside, "sneaky"))
    expect(code(() => browseLocal(path.join(outside, "sneaky"), roots))).toBe(403)
    expect(code(() => browseLocal(path.join(home, "data", "..", ".codex"), roots))).toBe(403)
  })
  test("文件系统根目录没有上一级", () => {
    expect(browseLocal("/", { home, denied: [] }).parent).toBeNull()
  })
  test("条目太多时截断并标出", () => {
    const big = path.join(home, "big"); mkdirSync(big)
    for (let i = 0; i < 520; i++) writeFileSync(path.join(big, `f${String(i).padStart(4, "0")}.csv`), "x")
    const r = browseLocal(big, roots)
    expect(r.entries.length).toBe(500); expect(r.truncated).toBe(true)
  })
})

describe("copyIntoInputs：复制进工作区输入目录，原文件不动", () => {
  const src = () => path.join(home, "data", "panel.csv")
  test("字节一致、只读（0444）、返回文件名；原文件内容和修改时间不变", async () => {
    const before = statSync(src()).mtimeMs
    const name = await copyIntoInputs(inputs, src(), { limit: 1e6 })
    expect(name).toBe("panel.csv")
    expect(readFileSync(path.join(inputs, name), "utf8")).toBe("id,y\n1,2\n")
    expect(statSync(path.join(inputs, name)).mode & 0o777).toBe(0o444)
    expect(statSync(src()).mtimeMs).toBe(before); expect(readFileSync(src(), "utf8")).toBe("id,y\n1,2\n")
    expect(readdirSync(inputs)).toEqual(["panel.csv"])
  })
  test("同名文件已存在：拒绝，不覆盖（原始数据不可覆盖）", async () => {
    await copyIntoInputs(inputs, src(), { limit: 1e6 })
    expect(await codeAsync(() => copyIntoInputs(inputs, src(), { limit: 1e6 }))).toBe(409)
    expect(readFileSync(path.join(inputs, "panel.csv"), "utf8")).toBe("id,y\n1,2\n")
  })
  test("只导入数据文件：其他扩展名、隐藏文件被拒", async () => {
    expect(await codeAsync(() => copyIntoInputs(inputs, path.join(home, "data", "notes.exe"), { limit: 1e6 }))).toBe(400)
    expect(await codeAsync(() => copyIntoInputs(inputs, path.join(home, "data", ".hidden.csv"), { limit: 1e6 }))).toBe(400)
    expect(await copyIntoInputs(inputs, path.join(home, "data", "survey.sav"), { limit: 1e6 })).toBe("survey.sav")
    expect(await copyIntoInputs(inputs, path.join(home, "data", "paper.pdf"), { limit: 1e6 })).toBe("paper.pdf")
    expect(await copyIntoInputs(inputs, path.join(home, "data", "appendix.docx"), { limit: 1e6 })).toBe("appendix.docx")
  })
  test("禁区里的文件、符号链接、目录、不存在、相对路径：都拒绝", async () => {
    expect(await codeAsync(() => copyIntoInputs(inputs, path.join(home, ".ssh", "id_rsa.csv"), { limit: 1e6, roots }))).toBe(403)
    symlinkSync(path.join(home, ".ssh", "id_rsa.csv"), path.join(outside, "link.csv"))
    expect(await codeAsync(() => copyIntoInputs(inputs, path.join(outside, "link.csv"), { limit: 1e6, roots }))).toBe(400)
    expect(await codeAsync(() => copyIntoInputs(inputs, path.join(home, "data"), { limit: 1e6 }))).toBe(400)
    expect(await codeAsync(() => copyIntoInputs(inputs, path.join(home, "data", "gone.csv"), { limit: 1e6 }))).toBe(404)
    expect(await codeAsync(() => copyIntoInputs(inputs, "data/panel.csv", { limit: 1e6 }))).toBe(400)
    expect(readdirSync(inputs)).toEqual([])
  })
  test("超过大小上限：拒绝，不留下半个文件或临时文件", async () => {
    expect(await codeAsync(() => copyIntoInputs(inputs, src(), { limit: 3 }))).toBe(413)
    expect(readdirSync(inputs)).toEqual([])
  })
  test("读不了的源文件：报错且不留临时文件", async () => {
    const f = path.join(home, "data", "locked.csv"); writeFileSync(f, "x"); chmodSync(f, 0)
    const r = await codeAsync(() => copyIntoInputs(inputs, f, { limit: 1e6 }))
    chmodSync(f, 0o600)
    if (process.getuid?.() !== 0) expect(r).not.toBe("no error")
    expect(readdirSync(inputs).filter((n) => n !== "locked.csv")).toEqual([])
    expect(existsSync(path.join(inputs, ".import-tmp"))).toBe(false)
  })
})

describe("resolveRevealDirectory：安全定位工作区目录", () => {
  test("允许工作区内真实 inputs/outputs/deliveries 及合法 deliveryId；拒绝越权参数与符号链接", () => {
    const wsRoot = realpathSync(mkdtempSync(path.join(home, "ws-")))
    const deliveryId = "11111111-1111-4111-8111-111111111111"
    const w = {
      root: wsRoot,
      inputs: path.join(wsRoot, "inputs"),
      outputs: path.join(wsRoot, "outputs"),
      deliveries: path.join(wsRoot, "deliveries"),
      repro: path.join(wsRoot, "repro"),
      codexHome: path.join(wsRoot, "codex-home"),
    }
    mkdirSync(w.inputs); mkdirSync(w.outputs); mkdirSync(path.join(w.deliveries, deliveryId), { recursive: true })
    expect(resolveRevealDirectory(w, { target: "inputs" })).toBe(w.inputs)
    expect(resolveRevealDirectory(w, { target: "outputs" })).toBe(w.outputs)
    expect(resolveRevealDirectory(w, { target: "deliveries" })).toBe(w.deliveries)
    expect(resolveRevealDirectory(w, { target: "deliveries", deliveryId })).toBe(path.join(w.deliveries, deliveryId))

    for (const bad of [
      null,
      [],
      {},
      { target: "codexHome" },
      { target: "inputs", extra: 1 },
      { target: "inputs", deliveryId },
      { target: "deliveries", deliveryId: "../inputs" },
      { target: "deliveries", deliveryId: "not-a-uuid" },
    ]) {
      expect(code(() => resolveRevealDirectory(w, bad))).toBe(400)
    }

    expect(code(() => resolveRevealDirectory(w, { target: "deliveries", deliveryId: "22222222-2222-4222-8222-222222222222" }))).toBe(404)
    const linkId = "33333333-3333-4333-8333-333333333333"
    symlinkSync(outside, path.join(w.deliveries, linkId))
    expect(code(() => resolveRevealDirectory(w, { target: "deliveries", deliveryId: linkId }))).toBe(403)
  })
})

describe("Windows 敏感路径屏蔽与大小写不敏感校验", () => {
  test("defaultRootsFor 在 win32 包含 Credentials/Protect/Vault/SystemCertificates/SystemRoot/.azure", () => {
    const roots = defaultRootsFor({
      platform: "win32",
      home: "C:\\Users\\Alice",
      env: {
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
        SystemRoot: "C:\\Windows",
      },
      data: "C:\\Users\\Alice\\.kausal",
      runtime: "C:\\Users\\Alice\\.kausal\\runtime",
    })
    expect(roots.denied).toContain("C:\\Users\\Alice\\.ssh")
    expect(roots.denied).toContain("C:\\Users\\Alice\\.aws")
    expect(roots.denied).toContain("C:\\Users\\Alice\\.azure")
    expect(roots.denied).toContain("C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Credentials")
    expect(roots.denied).toContain("C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Vault")
    expect(roots.denied).toContain("C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Credentials")
    expect(roots.denied).toContain("C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Protect")
    expect(roots.denied).toContain("C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\SystemCertificates")
    expect(roots.denied).toContain("C:\\Windows")
    expect(roots.denied).toContain("C:\\Users\\Alice\\.kausal")
    expect(roots.denied).toContain("C:\\Users\\Alice\\Library\\Keychains")
    expect(roots.denied).not.toContain("C:\\Users\\Alice\\Library/Keychains")
  })

  test("isPathInside 在 win32 忽略大小写与正反斜杠/末尾斜杠差异，在 POSIX 保持大小写敏感", () => {
    expect(isPathInside("c:\\users\\alice\\.ssh\\id_rsa", "C:\\Users\\Alice\\.ssh", "win32")).toBe(true)
    expect(isPathInside("C:/Users/alice/.ssh/id_rsa", "C:\\Users\\alice\\.ssh", "win32")).toBe(true)
    expect(isPathInside("C:\\Users\\alice\\.ssh", "C:\\Users\\alice\\.ssh\\", "win32")).toBe(true)
    expect(isPathInside("C:\\Users\\alice\\.ssh2", "C:\\Users\\alice\\.ssh", "win32")).toBe(false)
    expect(isPathInside("C:\\Users\\Alice\\.ssh2\\id_rsa", "C:\\Users\\Alice\\.ssh", "win32")).toBe(false)
    expect(isPathInside("C:\\Users\\alice\\data", "C:\\", "win32")).toBe(true)
    expect(isPathInside("D:\\Users\\alice\\data", "C:\\", "win32")).toBe(false)
    expect(isPathInside("\\\\Server\\Share\\sub\\a.csv", "\\\\server\\share", "win32")).toBe(true)
    expect(isPathInside("\\\\Server\\Share2\\sub", "\\\\server\\share", "win32")).toBe(false)
    expect(isPathInside("/Users/Alice/.ssh/id_rsa", "/users/alice/.ssh", "darwin")).toBe(false)
    expect(isPathInside("/Users/alice/.ssh", "/Users/alice/.ssh/", "darwin")).toBe(true)
  })
})

describe("inspectLocalFolderForWorkspace / validateBoundSourceDir：拒绝 $HOME、/ 与禁区祖先", () => {
  test("拒绝绑定 $HOME、文件系统根目录及禁区祖先目录，保留普通子目录可用", () => {
    const libDir = path.join(home, "Library")
    const keychains = path.join(libDir, "Keychains")
    mkdirSync(keychains, { recursive: true })
    const customRoots: LocalRoots = { home, denied: [...roots.denied, keychains] }

    expect(code(() => inspectLocalFolderForWorkspace(home, customRoots))).toBe(403)
    expect(validateBoundSourceDir(home, { roots: customRoots })).toBeUndefined()
    expect(code(() => inspectLocalFolderForWorkspace("/", customRoots))).toBe(403)
    expect(validateBoundSourceDir("/", { roots: customRoots })).toBeUndefined()
    expect(code(() => inspectLocalFolderForWorkspace(libDir, customRoots))).toBe(403)
    expect(validateBoundSourceDir(libDir, { roots: customRoots })).toBeUndefined()

    const safeSub = path.join(home, "data")
    expect(inspectLocalFolderForWorkspace(safeSub, customRoots).path).toBe(safeSub)
    expect(validateBoundSourceDir(safeSub, { roots: customRoots })).toBe(safeSub)
  })
})
