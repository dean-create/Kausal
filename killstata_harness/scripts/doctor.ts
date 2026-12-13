// 逐项检查运行环境并给出修复提示。退出码 0 = 全部通过。
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { configuredDataDir, dataDir, pythonBin, pythonReadRoots, runtimeDir } from "../apps/gateway/src/env"

const root = path.resolve(import.meta.dir, "..")
const isWin = process.platform === "win32"
type Check = { name: string; ok: boolean; detail: string; fix?: string }
const checks: Check[] = []
const add = (name: string, ok: boolean, detail: string, fix?: string) => checks.push({ name, ok, detail, fix })

function doctorEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  if (!isWin) return { PATH: "/usr/bin:/bin", ...extra }
  const sysRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows"
  const sysDrive = process.env.SYSTEMDRIVE ?? sysRoot.slice(0, 2)
  const sysPath = [
    path.win32.join(sysRoot, "System32"),
    sysRoot,
    path.win32.join(sysRoot, "System32", "Wbem"),
  ].join(";")
  return {
    SystemRoot: sysRoot,
    WINDIR: sysRoot,
    SYSTEMDRIVE: sysDrive,
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    PATH: sysPath,
    ...extra,
  }
}

const winTriple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"
const codex = isWin
  ? path.join(root, `.cache/npm-codex/node_modules/@openai/codex-win32-${process.arch}/vendor/${winTriple}/bin/codex.exe`)
  : path.join(root, ".cache/npm-codex/node_modules/.bin/codex")
const wanted = (await Bun.file(path.join(root, "codex.lock")).text()).match(/^runtime=npm:@openai\/codex@([\d.]+)/m)?.[1]
// Codex 启动时总会在 CODEX_HOME/tmp 下建辅助目录；不指定就会写进用户的 ~/.codex，所以必须给独立目录。
const doctorHome = path.join(runtimeDir(), "codex-home-doctor"); mkdirSync(doctorHome, { recursive: true })
const cv = existsSync(codex) ? spawnSync(codex, ["--version"], { encoding: "utf8", windowsHide: isWin, env: { ...process.env, CODEX_HOME: doctorHome } }).stdout.trim() : ""
add("Codex", cv.includes(wanted ?? "?"), cv || "未安装", "bun run setup codex")

const py = pythonBin()
const pyOk = existsSync(py)
add("Python 解释器", pyOk, pyOk ? py : `不存在：${py}`, "bun run setup python")
if (pyOk) {
  const r = spawnSync(py, ["-I", "-c", "import sys,pydantic,pandas,numpy,scipy,statsmodels,linearmodels,pyfixest,rdrobust,matplotlib,sklearn,pyarrow,openpyxl,xlrd,docx,duckdb,pyreadstat,pypdf,charset_normalizer,statspai,stata_code;print(sys.version.split()[0], pyfixest.__version__, statspai.__version__)"], { encoding: "utf8", windowsHide: isWin, env: doctorEnv() })
  add("科学计算库", r.status === 0, r.status === 0 ? r.stdout.trim() : (r.stderr.trim().split(/\r?\n/).at(-1) ?? "导入失败"), "bun run setup python")
  const e = spawnSync(py, ["-c", "import killstata_econometrics_engine as k;print(k.__name__)"], { encoding: "utf8", windowsHide: isWin, env: doctorEnv({ PYTHONPATH: path.join(root, "engine/src") }) })
  add("计量引擎", e.status === 0, e.status === 0 ? "可导入" : "无法导入", "检查 engine/src")
  const t = spawnSync(py, ["-I", "-c", "import pytest;print(pytest.__version__)"], { encoding: "utf8", windowsHide: isWin, env: doctorEnv() })
  add("pytest", t.status === 0, t.status === 0 ? t.stdout.trim() : "未安装", "bun run setup python")
  add("沙箱可读 Python 目录", pythonReadRoots(py).length > 0, pythonReadRoots(py).join(", ") || "无")
}
add("Web 构建", existsSync(path.join(root, "apps/web/dist/index.html")), "apps/web/dist", "bun run build:web")
let resolvedData: string | undefined
const dataOk = (() => {
  let probe: string | undefined, ok = false
  try {
    resolvedData = dataDir()
    mkdirSync(resolvedData, { recursive: true, mode: 0o700 })
    probe = mkdtempSync(path.join(resolvedData, ".doctor-"))
    const file = path.join(probe, "probe")
    writeFileSync(file, "1", { flag: "wx", mode: 0o600 })
    ok = readFileSync(file, "utf8") === "1"
  } catch { /* 路径无效或写入失败。 */ }
  finally { if (probe) { try { rmSync(probe, { recursive: true, force: true }) } catch { ok = false } } }
  return ok
})()
add("数据目录可写", dataOk, resolvedData ?? configuredDataDir(), "检查数据目录路径与读写权限")
const hasCredFile = !!resolvedData && existsSync(path.join(resolvedData, "credentials.json"))
add("模型密钥", !!process.env.DEEPSEEK_API_KEY || hasCredFile, process.env.DEEPSEEK_API_KEY ? "环境变量已设置" : hasCredFile ? "凭据文件已配置" : "未配置", "设置 DEEPSEEK_API_KEY，或在设置页填写")
const legacyRe = /(?:^|[\\/])\.killstata(?:[\\/]|$)/ // 旧项目运行目录
add("旧项目路径未被引用", !pyOk || !legacyRe.test(py), "Python 路径不在旧项目运行目录", "unset KAUSAL_PYTHON KILLSTATA_PYTHON")
add("运行目录", true, runtimeDir())

for (const c of checks) console.log(`${c.ok ? "✓" : "✗"} ${c.name}：${c.detail}${c.ok || !c.fix ? "" : `\n    修复：${c.fix}`}`)
const failed = checks.filter((c) => !c.ok && c.name !== "模型密钥")
console.log(failed.length ? `\n${failed.length} 项未通过` : "\n环境检查通过")
process.exit(failed.length ? 1 : 0)
