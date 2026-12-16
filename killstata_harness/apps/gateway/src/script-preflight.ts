// 标准模式脚本预检：校验 scriptPath 位于 outputs/ 内且为安全 .py 文件，
// 将待检脚本暂存到 w.repro 隔离作业目录后严格通过 Codex repro 沙箱执行（绝不回退宿主无沙箱执行）。
import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs"
import path from "node:path"
import type { ScriptPreflightResult } from "../../../packages/contract/src"
import { reproEnv } from "./codex-home"
import { paths } from "./config"
import { resolveOutput } from "./delivery"
import { safeRmSync } from "./lib/file-safety"
import { redact } from "./redact"
import type { ExecResult } from "./repro"
import { readWorkspaceSourceDir, type WorkspacePaths } from "./workspaces"

const MAX_STAGED_PY_FILES = 200
const MAX_STAGED_PY_BYTES = 1024 * 1024

export type PreflightExecInRepro = (
  command: string[],
  cwd: string,
  timeoutMs: number,
  env?: Record<string, string>,
) => Promise<ExecResult>

function stageWorkspacePythonFiles(outputsDir: string, stagedWorkdir: string): void {
  if (!existsSync(outputsDir)) return
  let count = 0
  const walk = (srcDir: string, relDir: string) => {
    if (count >= MAX_STAGED_PY_FILES) return
    let entries
    try {
      entries = readdirSync(srcDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (count >= MAX_STAGED_PY_FILES) break
      if (entry.name.startsWith(".") || entry.name === "__pycache__" || entry.isSymbolicLink()) continue
      const srcFull = path.join(srcDir, entry.name)
      const rel = relDir ? path.join(relDir, entry.name) : entry.name
      let st
      try {
        st = lstatSync(srcFull)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(srcFull, rel)
      } else if (st.isFile() && /\.py$/i.test(entry.name) && st.size <= MAX_STAGED_PY_BYTES) {
        const dstFull = path.join(stagedWorkdir, rel)
        mkdirSync(path.dirname(dstFull), { recursive: true })
        copyFileSync(srcFull, dstFull)
        count++
      }
    }
  }
  walk(outputsDir, "")
}

export async function runScriptPreflight(
  w: WorkspacePaths,
  rawArgs: unknown,
  options?: {
    runner?: (args: { scriptPath: string; resolvedPath: string; sampleRows: number }) => Promise<ScriptPreflightResult>
    execInRepro?: PreflightExecInRepro
  },
): Promise<ScriptPreflightResult> {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new Error("research_preflight 参数必须为 JSON 对象。")
  }
  const obj = rawArgs as Record<string, unknown>
  const rawScript = obj.scriptPath
  if (typeof rawScript !== "string" || !rawScript.trim() || rawScript.includes("\0")) {
    throw new Error("scriptPath 必须为 outputs/ 内的非空相对 .py 路径。")
  }
  const scriptPath = rawScript.trim().replaceAll("\\", "/")
  if (path.isAbsolute(scriptPath) || scriptPath.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`scriptPath 不允许绝对路径或路径穿越：${scriptPath}`)
  }
  if (!/\.py$/i.test(scriptPath)) {
    throw new Error(`scriptPath 必须为 .py 脚本：${scriptPath}`)
  }
  let sampleRows = 200
  if (obj.sampleRows !== undefined) {
    if (typeof obj.sampleRows !== "number" || !Number.isSafeInteger(obj.sampleRows) || obj.sampleRows < 10 || obj.sampleRows > 2000) {
      throw new Error("sampleRows 必须为 10–2000 的整数。")
    }
    sampleRows = obj.sampleRows
  }
  const resolvedPath = resolveOutput(w, scriptPath)
  if (!/\.py$/i.test(resolvedPath)) {
    throw new Error(`scriptPath 必须指向 .py 文件：${scriptPath}`)
  }
  if (options?.runner) {
    return await options.runner({ scriptPath, resolvedPath, sampleRows })
  }
  if (!options?.execInRepro) {
    throw new Error("research_preflight 必须在 Codex repro 沙箱中执行。")
  }

  mkdirSync(w.repro, { recursive: true })
  const jobDir = path.join(w.repro, `preflight-${randomUUID()}`)
  const stagedWorkdir = path.join(jobDir, "workdir")
  mkdirSync(stagedWorkdir, { recursive: true })
  try {
    stageWorkspacePythonFiles(w.outputs, stagedWorkdir)
    const stagedScript = path.join(stagedWorkdir, scriptPath)
    if (!existsSync(stagedScript)) {
      mkdirSync(path.dirname(stagedScript), { recursive: true })
      copyFileSync(resolvedPath, stagedScript)
    }

    const pydepsDir = w.pydeps ?? (w.root ? path.join(w.root, "pydeps") : undefined)
    const activePydeps = pydepsDir && existsSync(pydepsDir) ? pydepsDir : undefined
    const sourceDir = readWorkspaceSourceDir(w)
    const activeSourceDir = sourceDir && existsSync(sourceDir) ? sourceDir : undefined
    const cmd = [
      paths.python,
      "-P",
      "-m",
      "killstata_econometrics_engine.script_preflight",
      "--script",
      stagedScript,
      "--workdir",
      stagedWorkdir,
      "--inputs-dir",
      w.inputs,
      "--sample-rows",
      String(sampleRows),
      ...(activeSourceDir ? ["--source-dir", activeSourceDir] : []),
      ...(activePydeps ? ["--pydeps-dir", activePydeps] : []),
    ]
    const extraEnv: Record<string, string> = activePydeps
      ? { PYTHONPATH: reproEnv(process.platform, process.env, { pydepsDir: activePydeps }).PYTHONPATH! }
      : {}
    const r = await options.execInRepro(cmd, jobDir, 20_000, extraEnv)
    if (r.timedOut) {
      throw new Error("脚本预检执行超时。")
    }
    if (r.exitCode !== 0) {
      throw new Error(redact(r.stderr.slice(-400) || `脚本预检失败（退出码 ${r.exitCode}）`))
    }
    const parsed = JSON.parse(r.stdout.trim()) as ScriptPreflightResult
    if (!parsed || parsed.schema !== "killstata_script_preflight") {
      throw new Error("script_preflight 返回格式无效。")
    }
    return { ...parsed, scriptPath }
  } finally {
    safeRmSync(jobDir, { recursive: true, force: true })
  }
}
