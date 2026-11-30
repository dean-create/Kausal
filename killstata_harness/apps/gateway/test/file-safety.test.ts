import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  closeSync,
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  buildPythonSubprocessEnv,
  buildPythonSubprocessPath,
  finalizeFileMode,
  hasExpectedFileMode,
  isSecureDirStat,
  isSecureFileStat,
  makeWritableBeforeRemove,
  SAFE_READ_OPEN_FLAGS,
  SAFE_WRITE_EXCL_FLAGS,
  SAFE_WRITE_EXCL_NONBLOCK_FLAGS,
  safeFchmodSync,
  safeRmSync,
  safeUnlinkSync,
} from "../src/lib/file-safety"
import { conventionsFile, readConventionsStrict, saveConventions } from "../src/conventions"
import { profilePath, removeReadMeta, specPath } from "../src/inputs-read"
import type { WorkspacePaths } from "../src/workspaces"

const tempRoots: string[] = []

function makeTempDir(prefix = "ksh-file-safety-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function restoreWritable(target: string): void {
  let st
  try {
    st = lstatSync(target)
  } catch {
    return
  }
  if (st.isSymbolicLink()) return
  if (st.isDirectory()) {
    try {
      chmodSync(target, 0o755)
    } catch {}
    const { readdirSync } = require("node:fs") as typeof import("node:fs")
    for (const name of readdirSync(target)) restoreWritable(path.join(target, name))
  } else if (st.isFile()) {
    try {
      chmodSync(target, 0o644)
    } catch {}
  }
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    restoreWritable(dir)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

test("open flag constants include O_RDONLY / O_WRONLY|O_CREAT|O_EXCL and optional O_NOFOLLOW/O_NONBLOCK", () => {
  expect(SAFE_READ_OPEN_FLAGS & constants.O_RDONLY).toBe(constants.O_RDONLY)
  expect(SAFE_WRITE_EXCL_FLAGS & (constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL)).toBe(
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
  )
  expect(SAFE_WRITE_EXCL_NONBLOCK_FLAGS & SAFE_WRITE_EXCL_FLAGS).toBe(SAFE_WRITE_EXCL_FLAGS)
  if (constants.O_NOFOLLOW) {
    expect((SAFE_READ_OPEN_FLAGS & constants.O_NOFOLLOW) !== 0).toBe(true)
    expect((SAFE_WRITE_EXCL_FLAGS & constants.O_NOFOLLOW) !== 0).toBe(true)
  }
})

test("isSecureFileStat enforces exact mode and nlink on POSIX while tolerating ACL modes on win32", () => {
  const dir = makeTempDir()
  const file600 = path.join(dir, "secret.json")
  const file444 = path.join(dir, "frozen.json")
  const file644 = path.join(dir, "wide.json")
  const linkPath = path.join(dir, "sym.json")
  const hardlink = path.join(dir, "hard.json")

  writeFileSync(file600, "a", { mode: 0o600 })
  chmodSync(file600, 0o600)
  writeFileSync(file444, "b", { mode: 0o444 })
  chmodSync(file444, 0o444)
  writeFileSync(file644, "c", { mode: 0o644 })
  chmodSync(file644, 0o644)
  symlinkSync(file600, linkPath)
  linkSync(file600, hardlink)

  const st444 = lstatSync(file444)
  const st644 = lstatSync(file644)
  const stLink = lstatSync(linkPath)
  const stHard = lstatSync(hardlink)
  const stDir = lstatSync(dir)

  // POSIX strict checks
  expect(isSecureFileStat(st444, 0o444, { platform: "darwin" })).toBe(true)
  expect(isSecureFileStat(st444, 0o444, { platform: "linux" })).toBe(true)
  expect(isSecureFileStat(st644, 0o600, { platform: "darwin" })).toBe(false)
  expect(isSecureFileStat(st644, 0o600, { platform: "linux" })).toBe(false)
  expect(isSecureFileStat(stLink, 0o600, { platform: "darwin" })).toBe(false)
  expect(isSecureFileStat(stHard, 0o600, { platform: "darwin" })).toBe(false)
  expect(isSecureFileStat(stHard, 0o600, { singleLink: false, platform: "darwin" })).toBe(true)
  expect(isSecureFileStat(stDir, null, { platform: "darwin" })).toBe(false)

  // BigIntStats support
  const singleFile = path.join(dir, "single600.json")
  writeFileSync(singleFile, "d", { mode: 0o600 })
  chmodSync(singleFile, 0o600)
  const big600 = lstatSync(singleFile, { bigint: true })
  const big644 = lstatSync(file644, { bigint: true })
  expect(isSecureFileStat(big600, 0o600, { platform: "darwin" })).toBe(true)
  expect(isSecureFileStat(big644, 0o600, { platform: "darwin" })).toBe(false)
  expect(isSecureFileStat(big644, 0o600, { platform: "win32" })).toBe(true)

  // win32 tolerates ACL modes (0o644/0o666/0o777/0o444) but still rejects symlinks, hardlinks, dirs
  const fakeWin666 = Object.assign(Object.create(Object.getPrototypeOf(st644)), st644, { mode: constants.S_IFREG | 0o666, nlink: 1 })
  const fakeWin777 = Object.assign(Object.create(Object.getPrototypeOf(st644)), st644, { mode: constants.S_IFREG | 0o777, nlink: 1 })
  expect(isSecureFileStat(fakeWin666, 0o600, { platform: "win32" })).toBe(true)
  expect(isSecureFileStat(fakeWin777, 0o444, { platform: "win32" })).toBe(true)
  expect(isSecureFileStat(st444, 0o444, { platform: "win32" })).toBe(true)
  expect(isSecureFileStat(stLink, 0o600, { platform: "win32" })).toBe(false)
  expect(isSecureFileStat(stHard, 0o600, { platform: "win32" })).toBe(false)
  expect(isSecureFileStat(stHard, 0o600, { singleLink: false, platform: "win32" })).toBe(true)
  expect(isSecureFileStat(stDir, null, { platform: "win32" })).toBe(false)
})

test("isSecureDirStat and hasExpectedFileMode branch cleanly by platform", () => {
  const dir = makeTempDir()
  const sub700 = path.join(dir, "d700")
  const sub755 = path.join(dir, "d755")
  const linkDir = path.join(dir, "dlink")
  const file = path.join(dir, "f.txt")
  mkdirSync(sub700, { mode: 0o700 })
  chmodSync(sub700, 0o700)
  mkdirSync(sub755, { mode: 0o755 })
  chmodSync(sub755, 0o755)
  symlinkSync(sub700, linkDir)
  writeFileSync(file, "x")

  expect(isSecureDirStat(lstatSync(sub700), { exactMode: 0o700, platform: "darwin" })).toBe(true)
  expect(isSecureDirStat(lstatSync(sub755), { exactMode: 0o700, platform: "darwin" })).toBe(false)
  expect(isSecureDirStat(lstatSync(sub755), { maskMode: 0o077, platform: "darwin" })).toBe(false)
  expect(isSecureDirStat(lstatSync(sub755), { exactMode: 0o700, maskMode: 0o077, platform: "win32" })).toBe(true)
  expect(isSecureDirStat(lstatSync(linkDir), { platform: "win32" })).toBe(false)
  expect(isSecureDirStat(lstatSync(file), { platform: "win32" })).toBe(false)

  expect(hasExpectedFileMode(0o100444, 0o444, "darwin")).toBe(true)
  expect(hasExpectedFileMode(0o100644, 0o444, "darwin")).toBe(false)
  expect(hasExpectedFileMode(0o100666, 0o600, "win32")).toBe(true)
  expect(hasExpectedFileMode(0o100666, 0o444, "win32")).toBe(true)
  expect(hasExpectedFileMode(0o666, 0o600, "win32")).toBe(true)
  expect(hasExpectedFileMode(0o666, 0o600, "linux")).toBe(false)
})

test("managed-source uses SAFE_READ_OPEN_FLAGS and hasExpectedFileMode without raw constants.O_NOFOLLOW", () => {
  const source = readFileSync(path.resolve(import.meta.dir, "../src/managed-source.ts"), "utf8")
  expect(source).toContain("SAFE_READ_OPEN_FLAGS")
  expect(source).toContain("hasExpectedFileMode(value.mode, expected.mode)")
  expect(source).not.toContain("constants.O_NOFOLLOW")
  expect(source).not.toContain("value.mode === expected.mode")
})

test("safeFchmodSync skips fchmod on win32 and finalizeFileMode sets readonly after close on win32", () => {
  const dir = makeTempDir()
  const target = path.join(dir, "artifact.json")

  // Calling safeFchmodSync with -1 must NOT throw on win32 (skips fchmodSync which throws ENOSYS on Windows)
  expect(() => safeFchmodSync(-1, 0o444, "win32")).not.toThrow()
  // On POSIX, invalid fd triggers fchmodSync and throws
  if (process.platform !== "win32") {
    expect(() => safeFchmodSync(-1, 0o444, process.platform)).toThrow()
  }

  const fd = openSync(target, SAFE_WRITE_EXCL_FLAGS, 0o600)
  try {
    writeFileSync(fd, '{"ok":true}\n')
    safeFchmodSync(fd, 0o444, "win32")
  } finally {
    closeSync(fd)
  }
  // Before finalizeFileMode on win32, mode is still writable 0o600
  expect(lstatSync(target).mode & 0o222).not.toBe(0)
  finalizeFileMode(target, 0o444, "win32")
  expect(lstatSync(target).mode & 0o777).toBe(0o444)

  // Writable target mode (0o600) is not downgraded by finalizeFileMode
  const writable = path.join(dir, "state.json")
  writeFileSync(writable, "{}", { mode: 0o600 })
  chmodSync(writable, 0o600)
  finalizeFileMode(writable, 0o600, "win32")
  expect(lstatSync(writable).mode & 0o777).toBe(0o600)
})

test("makeWritableBeforeRemove and safeRmSync clear readonly on owned tree without touching symlinked inputs", () => {
  const dir = makeTempDir()
  const outsideInputs = path.join(dir, "outside-inputs")
  const outsideSentinel = path.join(outsideInputs, "data.csv")
  mkdirSync(outsideInputs, { mode: 0o755 })
  writeFileSync(outsideSentinel, "x,y\n1,2\n")
  chmodSync(outsideSentinel, 0o444)

  const tree = path.join(dir, "repro-run")
  const nestedDir = path.join(tree, "outputs", "sub")
  const nestedRoFile = path.join(nestedDir, "frozen.json")
  mkdirSync(nestedDir, { recursive: true, mode: 0o755 })
  writeFileSync(nestedRoFile, "{}")
  chmodSync(nestedRoFile, 0o444)
  chmodSync(nestedDir, 0o555)
  symlinkSync(outsideInputs, path.join(tree, "inputs"))

  // Verify POSIX no-op preserves readonly
  makeWritableBeforeRemove(tree, "darwin")
  expect(lstatSync(nestedRoFile).mode & 0o777).toBe(0o444)

  // Now run win32 cleanup
  safeRmSync(tree, { recursive: true, force: true }, "win32")
  expect(() => lstatSync(tree)).toThrow()
  // CRITICAL: symlinked outside sentinel MUST remain intact and 0o444!
  expect(lstatSync(outsideSentinel).mode & 0o777).toBe(0o444)

  // Test safeUnlinkSync on readonly file
  const roSingle = path.join(dir, "single-ro.txt")
  writeFileSync(roSingle, "ro")
  chmodSync(roSingle, 0o444)
  safeUnlinkSync(roSingle, "win32")
  expect(() => lstatSync(roSingle)).toThrow()
})

test("buildPythonSubprocessPath and buildPythonSubprocessEnv preserve exact POSIX contract and support win32", () => {
  const posixEnv = buildPythonSubprocessEnv(
    "/opt/venv/bin/python",
    {
      PYTHONPATH: "/app/src",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONHASHSEED: "0",
      MPLBACKEND: "Agg",
    },
    { SystemRoot: "C:\\Windows", TEMP: "C:\\Temp" },
    "darwin",
  )
  expect(Object.keys(posixEnv).sort()).toEqual([
    "MPLBACKEND",
    "PATH",
    "PYTHONDONTWRITEBYTECODE",
    "PYTHONHASHSEED",
    "PYTHONPATH",
  ])
  expect(posixEnv.PATH).toBe("/opt/venv/bin:/usr/bin:/bin")

  const winPath = buildPythonSubprocessPath(
    "C:\\Kausal\\venv\\Scripts\\python.exe",
    { SystemRoot: "D:\\Win" },
    "win32",
  )
  expect(winPath).toBe("C:\\Kausal\\venv\\Scripts;D:\\Win\\System32;D:\\Win")

  const winEnv = buildPythonSubprocessEnv(
    "C:\\Kausal\\venv\\Scripts\\python.exe",
    {
      PYTHONPATH: "C:\\Kausal\\engine\\src",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONHASHSEED: "0",
      MPLBACKEND: "Agg",
    },
    { WINDIR: "C:\\Windows", TEMP: "C:\\Users\\u\\AppData\\Local\\Temp", TMP: "C:\\Users\\u\\AppData\\Local\\Temp" },
    "win32",
  )
  expect(winEnv.PATH).toBe("C:\\Kausal\\venv\\Scripts;C:\\Windows\\System32;C:\\Windows")
  expect(winEnv.SystemRoot).toBe("C:\\Windows")
  expect(winEnv.TEMP).toBe("C:\\Users\\u\\AppData\\Local\\Temp")
  expect(winEnv.TMP).toBe("C:\\Users\\u\\AppData\\Local\\Temp")
})

test("portable-repro.ts README removes Windows non-support disclaimer and documents Windows --output", () => {
  const source = readFileSync(path.resolve(import.meta.dir, "../src/portable-repro.ts"), "utf8")
  expect(source).not.toContain("本片不宣称Windows适配")
  expect(source).toContain("支持 macOS、Linux 与 Windows")
  expect(source).toContain("C:\\\\path\\\\to\\\\new-directory")
})

test("inputs-read removeReadMeta deletes 0o444 .profile.json and .read.json under win32 without altering symlink targets", () => {
  const dir = makeTempDir()
  const w: WorkspacePaths = {
    root: dir,
    inputs: path.join(dir, "inputs"),
    outputs: path.join(dir, "outputs"),
    deliveries: path.join(dir, "deliveries"),
    repro: path.join(dir, "repro"),
    codexHome: path.join(dir, "codex-home"),
  }
  const metaDir = path.join(w.inputs, ".ks-meta")
  mkdirSync(metaDir, { recursive: true, mode: 0o755 })

  const prof = profilePath(w, "panel.xlsx")
  const spec = specPath(w, "panel.xlsx")
  writeFileSync(prof, '{"sheets":[]}\n')
  chmodSync(prof, 0o444)
  writeFileSync(spec, '{"sheet":"Sheet1"}\n')
  chmodSync(spec, 0o444)

  removeReadMeta(w, "panel.xlsx", "win32")
  expect(() => lstatSync(prof)).toThrow()
  expect(() => lstatSync(spec)).toThrow()

  // If .read.json is a symlink to an external 0o444 file, win32 safeUnlinkSync removes the link without stripping target mode
  const outside = path.join(dir, "outside.json")
  writeFileSync(outside, '{"keep":true}\n')
  chmodSync(outside, 0o444)
  symlinkSync(outside, spec)
  removeReadMeta(w, "panel.xlsx", "win32")
  expect(() => lstatSync(spec)).toThrow()
  expect(lstatSync(outside).mode & 0o777).toBe(0o444)
})

test("conventions saveConventions and readConventionsStrict use safe open flags and reject links", () => {
  const dir = makeTempDir()
  const w: WorkspacePaths = {
    root: dir,
    inputs: path.join(dir, "inputs"),
    outputs: path.join(dir, "outputs"),
    deliveries: path.join(dir, "deliveries"),
    repro: path.join(dir, "repro"),
    codexHome: path.join(dir, "codex-home"),
  }

  saveConventions(w, "cluster by firm")
  expect(readConventionsStrict(w)).toBe("cluster by firm")

  saveConventions(w, "   \n")
  expect(() => lstatSync(conventionsFile(w))).toThrow()
  expect(readConventionsStrict(w)).toBe("")

  const target = path.join(dir, "target.md")
  writeFileSync(target, "secret")
  symlinkSync(target, conventionsFile(w))
  expect(() => readConventionsStrict(w)).toThrow("研究约定无法读取")
})
