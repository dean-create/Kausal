// 一键准备运行环境：Codex、独立 Python（uv 管理的 3.12）、引擎依赖、Web 依赖与构建。可重复运行。
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import { browsersDir, pythonBin, runtimeDir, uvPythonDir } from "../apps/gateway/src/env"

const root = path.resolve(import.meta.dir, "..")
const only = process.argv.slice(2)
const want = (s: string) => only.length === 0 || only.includes(s)
const run = (cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
  console.log(`$ ${cmd} ${args.join(" ")}`)
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? root, stdio: "inherit", env: { ...process.env, ...opts.env } })
  if (r.status !== 0) { console.error(`步骤失败：${cmd} ${args.join(" ")}`); process.exit(r.status ?? 1) }
}
const which = (c: string) => spawnSync("which", [c], { encoding: "utf8" }).stdout.trim()

if (want("codex")) {
  console.log("\n== Codex ==")
  const dir = path.join(root, ".cache/npm-codex"); mkdirSync(dir, { recursive: true })
  const lock = (await Bun.file(path.join(root, "codex.lock")).text()).match(/^runtime=npm:(@openai\/codex@[\d.]+)/m)?.[1]
  if (!lock) { console.error("codex.lock 缺少 runtime=npm:@openai/codex@版本"); process.exit(1) }
  if (!existsSync(path.join(dir, "package.json"))) run("npm", ["init", "-y"], { cwd: dir })
  run("npm", ["install", lock], { cwd: dir })
}
if (want("python")) {
  console.log("\n== Python ==")
  if (!which("uv")) { console.error("需要 uv（https://docs.astral.sh/uv/）。安装后重试。"); process.exit(1) }
  mkdirSync(runtimeDir(), { recursive: true })
  const env = { UV_PYTHON_INSTALL_DIR: uvPythonDir() }
  if (!existsSync(pythonBin())) run("uv", ["venv", "--python", "3.12", path.dirname(path.dirname(pythonBin()))], { env })
  run("uv", ["pip", "install", "--python", pythonBin(), "-r", "engine/requirements.lock", "pytest", "ruff"], { env })
}
if (want("web")) {
  console.log("\n== Web ==")
  run("bun", ["install"]); run("bun", ["run", "build:web"])
}
if (only.includes("browser")) {
  console.log("\n== 浏览器测试用 Chromium（仅开发，需显式 bun run setup browser）==")
  run(path.join(root, "apps/web/node_modules/.bin/playwright-core"), ["install", "chromium"], { env: { PLAYWRIGHT_BROWSERS_PATH: browsersDir() } })
}
console.log("\n完成。运行 bun run doctor 检查。")
