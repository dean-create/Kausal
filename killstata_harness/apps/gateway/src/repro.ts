// 复现：在干净目录、同一权限（输入只读、仅复现目录可写、无网络）下重跑入口脚本，比较声明产物的哈希。
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, symlinkSync } from "node:fs"
import path from "node:path"
import type { Reproduction } from "../../../packages/contract/src"
import { paths } from "./config"
import { reproEnv } from "./codex-home"
import { redact } from "./redact"
import { copyOutputSnapshot, resolveOutput } from "./delivery"
import { SAFE_READ_OPEN_FLAGS, safeRmSync } from "./lib/file-safety"
import { listSourceDirFiles, resolveSafeSourceFile } from "./local-files"
import { harnessVersion } from "./outcomes"
import { readWorkspacePydepsManifest } from "./research-packages"
import { readWorkspaceSourceDir, type WorkspacePaths } from "./workspaces"

export const NOTE = "仅说明入口脚本在干净目录重跑后得到了相同的文件，不说明研究结论成立。"
// 这些格式常内嵌时间戳或元数据，字节不同不等于结果不同；只在字节完全一致时记为一致，否则记为“未比较”。
const UNCHECKED_EXT = new Set([".png", ".jpg", ".jpeg", ".pdf", ".svg", ".docx", ".xlsx", ".pptx", ".zip", ".gif"])

export type ExecResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }
export type Exec = (command: string[], cwd: string, timeoutMs: number, env?: Record<string, string>) => Promise<ExecResult>

export async function sha256File(file: string) {
  const h = new Bun.CryptoHasher("sha256")
  for await (const chunk of Bun.file(file).stream()) h.update(chunk)
  return h.digest("hex")
}
/** 仅从入口/辅助脚本与 sample_flow 名称中提取实际引用的工作目录相对路径（不遍历读取无关文件）。 */
export function collectReferencedWorkdirFiles(w: WorkspacePaths, codePaths: string[], sampleFlowName?: string): string[] {
  const sourceDir = readWorkspaceSourceDir(w)
  if (!sourceDir) return []
  const candidates = listSourceDirFiles(sourceDir, { extraDenied: [paths.harnessRoot] })
  if (!candidates.length) return []
  let corpus = ""
  for (const full of codePaths) {
    try {
      if (existsSync(full) && statSync(full).size <= MAX_SCRIPT_CODE_BYTES) {
        corpus += "\n" + readFileSync(full, "utf8")
      }
    } catch {}
  }
  const normalizedFlow = typeof sampleFlowName === "string"
    ? sampleFlowName.trim().replaceAll("\\", "/").replace(/^(?:\.\.\/workdir\/|workdir\/)/, "")
    : ""
  const found = new Set<string>()
  for (const entry of candidates) {
    const rel = entry.path
    const base = path.posix.basename(rel)
    if (
      (normalizedFlow && (normalizedFlow === rel || normalizedFlow === base))
      || corpus.includes(`../workdir/${rel}`)
      || corpus.includes(`workdir/${rel}`)
      || (corpus.includes("workdir") && (corpus.includes(rel) || corpus.includes(base)))
    ) {
      found.add(rel)
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b))
}

export async function hashInputs(w: WorkspacePaths, opts?: { workdirFiles?: string[] }) {
  const out: { path: string; size: number; sha256: string }[] = []
  const walk = async (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue
      const f = path.join(dir, e.name)
      if (e.isDirectory()) await walk(f); else if (e.isFile()) out.push({ path: path.relative(w.inputs, f), size: statSync(f).size, sha256: await sha256File(f) })
    }
  }
  if (existsSync(w.inputs)) await walk(w.inputs)
  // 用户确认的 Excel 读取方式决定了数据怎么被解释，计入输入清单（读取说明只是派生信息，不计入）。
  const meta = path.join(w.inputs, ".ks-meta")
  if (existsSync(meta)) for (const e of readdirSync(meta, { withFileTypes: true })) {
    if (!e.isFile() || e.isSymbolicLink() || !e.name.endsWith(".read.json")) continue
    const f = path.join(meta, e.name); out.push({ path: path.relative(w.inputs, f), size: statSync(f).size, sha256: await sha256File(f) })
  }
  const sourceDir = opts?.workdirFiles?.length ? readWorkspaceSourceDir(w) : undefined
  if (sourceDir && opts?.workdirFiles?.length) {
    for (const rel of [...new Set(opts.workdirFiles)].sort((a, b) => a.localeCompare(b))) {
      try {
        const safe = resolveSafeSourceFile(sourceDir, rel, { extraDenied: [paths.harnessRoot] })
        out.push({ path: `workdir/${safe.rel}`, size: safe.size, sha256: await sha256File(safe.full) })
      } catch { /* 跳过不可用或越界的引用 */ }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

let envCache: { python: string; info: Record<string, string> } | undefined
export function environmentInfo(w?: WorkspacePaths): Record<string, string> {
  // 库版本随解释器路径在进程内不变，按 python 路径缓存，避免测试切换临时解释器后污染全局缓存。
  const currentPython = paths.python
  if (envCache?.python !== currentPython) {
    const info: Record<string, string> = { model: "", platform: `${process.platform}-${process.arch}` }
    try {
      const code = "import sys,importlib.metadata as m\nprint('python',sys.version.split()[0])\nfor n in ['pydantic','pandas','numpy','scipy','statsmodels','linearmodels','pyfixest','rdrobust','statspai','stata-code','matplotlib','scikit-learn','pyarrow','openpyxl','xlrd','python-docx','duckdb','pyreadstat','pypdf','charset-normalizer']:\n    try: print(n,m.version(n))\n    except Exception: pass"
      for (const line of execFileSync(currentPython, ["-I", "-c", code], { encoding: "utf8", timeout: 20000, windowsHide: process.platform === "win32" }).trim().split(/\r?\n/)) { const [k, v] = line.trim().split(" "); if (k && v) info[k.trim()] = v.trim() }
    } catch { info.python = "unknown" }
    envCache = { python: currentPython, info }
  }
  const out: Record<string, string> = { ...envCache.info, harnessVersion: harnessVersion().version }
  if (w?.root) {
    const pydeps = readWorkspacePydepsManifest(w.root)
    if (pydeps) {
      for (const [canon, entry] of Object.entries(pydeps.packages)) {
        if (entry && typeof entry.version === "string" && entry.version) {
          out[`ext:${canon}`] = entry.version
        }
      }
    }
  }
  return out
}

const MAX_SCRIPT_CODE_BYTES = 1024 * 1024

function sha256RegularNoFollow(root: string, rel: string): { status: "ok"; sha256: string } | { status: "missing" } | { status: "unsafe" } {
  const realRoot = realpathSync(root)
  const full = path.resolve(realRoot, rel)
  if (!full.startsWith(realRoot + path.sep)) return { status: "unsafe" }
  let cursor = realRoot
  for (const part of path.relative(realRoot, full).split(path.sep)) {
    cursor = path.join(cursor, part)
    let st
    try { st = lstatSync(cursor) } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" }; return { status: "unsafe" } }
    if (st.isSymbolicLink()) return { status: "unsafe" }
    if (cursor !== full && !st.isDirectory()) return { status: "unsafe" }
    if (cursor === full && !st.isFile()) return { status: "unsafe" }
  }
  let fd: number | undefined
  try {
    fd = openSync(full, SAFE_READ_OPEN_FLAGS)
    const st = fstatSync(fd)
    if (!st.isFile()) return { status: "unsafe" }
    const hash = createHash("sha256"), buf = Buffer.alloc(64 * 1024)
    let n: number
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n))
    return { status: "ok", sha256: hash.digest("hex") }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" }
    return { status: "unsafe" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function planReproduction(w: WorkspacePaths, args: any, files: string[]) {
  const entry = args?.entrypoint
  if (entry === undefined || entry === null || entry === "") return undefined
  if (typeof entry !== "string" || !entry.endsWith(".py")) throw new Error("entrypoint 必须是输出目录内的 .py 脚本")
  if (statSync(resolveOutput(w, entry)).size > MAX_SCRIPT_CODE_BYTES) throw new Error("entrypoint 脚本超过 1 MiB 大小限制")
  const support: string[] = Array.isArray(args?.support) ? args.support.map(String) : []
  for (const s of support) {
    if (!s.endsWith(".py")) throw new Error(`support 只能包含输出目录内的 .py 脚本：${s}`)
    if (statSync(resolveOutput(w, s)).size > MAX_SCRIPT_CODE_BYTES) throw new Error(`support 脚本超过 1 MiB 大小限制：${s}`)
  }
  const code = new Set([entry, ...support])
  return { entry, support, code, compare: files.filter((f) => !code.has(f)) }
}

export async function reproduce(w: WorkspacePaths, deliveryId: string, plan: NonNullable<ReturnType<typeof planReproduction>>, delivered: Map<string, string>, exec: Exec): Promise<Reproduction> {
  const root = path.join(w.repro, deliveryId); const out = path.join(root, "outputs")
  safeRmSync(root, { recursive: true, force: true }); mkdirSync(out, { recursive: true })
  // 与研究时的布局一致：outputs 的同级有 inputs（指向只读的原始输入），若绑定了本地工作目录也同级只读挂载 workdir。
  symlinkSync(w.inputs, path.join(root, "inputs"), process.platform === "win32" ? "junction" : "dir")
  const sourceDir = readWorkspaceSourceDir(w)
  if (sourceDir) symlinkSync(sourceDir, path.join(root, "workdir"), process.platform === "win32" ? "junction" : "dir")
  const base = { entrypoint: plan.entry, note: NOTE }
  try {
    for (const rel of plan.code) {
      const copied = copyOutputSnapshot(w, rel, path.join(out, rel))
      if (copied.sha256 !== delivered.get(rel)) throw new Error(`交付程序快照已变化：${rel}`)
    }
    const timeout = Number(process.env.KILLSTATA_REPRO_TIMEOUT_MS ?? 600_000)
    const started = Date.now()
    const pydepsDir = w.pydeps ?? (w.root ? path.join(w.root, "pydeps") : undefined)
    const reproExtraEnv = pydepsDir && existsSync(pydepsDir) ? { PYTHONPATH: reproEnv(process.platform, process.env, { pydepsDir }).PYTHONPATH! } : undefined
    const r = await exec([paths.python, plan.entry], out, timeout, reproExtraEnv)
    const durationMs = Date.now() - started
    const tail = redact(r.stderr.slice(-1500))
    if (r.timedOut) return { ...base, status: "failed", reason: `入口脚本超过 ${Math.round(timeout / 1000)} 秒仍未结束`, exitCode: r.exitCode, durationMs, stderrTail: tail, files: [] }
    if (r.exitCode !== 0) return { ...base, status: "failed", reason: `入口脚本在干净目录中运行失败（退出码 ${r.exitCode}）。常见原因：依赖了输出目录里已有的文件、使用了绝对路径写入或需要联网。`, exitCode: r.exitCode, durationMs, stderrTail: tail, files: [] }
    const files: Reproduction["files"] = []
    for (const rel of plan.compare) {
      const checked = sha256RegularNoFollow(out, rel)
      if (checked.status === "missing") { files.push({ path: rel, result: "missing", note: "重跑没有生成这个文件" }); continue }
      if (checked.status === "unsafe") { files.push({ path: rel, result: "mismatch", note: "重跑生成了符号链接或非普通文件，拒绝接受" }); continue }
      if (checked.sha256 === delivered.get(rel)) files.push({ path: rel, result: "match" })
      else if (UNCHECKED_EXT.has(path.extname(rel).toLowerCase())) files.push({ path: rel, result: "unchecked", note: "该格式可能内嵌时间戳或元数据，字节不同不等于结果不同，未比较" })
      else files.push({ path: rel, result: "mismatch", note: "重跑得到的内容与交付的不同（可能含随机数、时间戳或依赖未保存的状态）" })
    }
    const bad = files.filter((f) => f.result === "mismatch" || f.result === "missing"); const ok = files.filter((f) => f.result === "match")
    if (bad.length) return { ...base, status: "mismatch", reason: `${bad.length} 个文件与交付的不一致：${bad.map((b) => b.path).join("、")}`, exitCode: 0, durationMs, files }
    if (ok.length) return { ...base, status: "reproduced", reason: `${ok.length} 个文件的内容与交付的逐字节一致`, exitCode: 0, durationMs, files }
    return { ...base, status: "not_comparable", reason: files.length ? "声明的产物都是无法逐字节比较的格式（如图片），未能确认复现" : "没有可比较的产物：交付的文件都是入口脚本本身", exitCode: 0, durationMs, files }
  } finally { safeRmSync(root, { recursive: true, force: true }) }
}
