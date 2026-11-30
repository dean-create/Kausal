// P1.1：在不含本机凭据/用户数据的导出里构建镜像，再验证真实 Linux 运行时。
import { expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { execFileSync, spawnSync } from "node:child_process"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
test("Linux image passes sandbox, engine and browser acceptance", async () => {
  expect(existsSync(path.join(root, "deploy/Dockerfile.alpha")), "P1.1 Dockerfile is missing").toBe(true)
  expect(existsSync(path.join(root, ".dockerignore")), "Build context protection is missing").toBe(true)
  mkdirSync(path.join(root, ".cache"), { recursive: true })
  const base = mkdtempSync(path.join(root, ".cache/p1-linux-"))
  const archive = execFileSync("git", ["archive", "HEAD", "killstata_harness"], { cwd: path.dirname(root), maxBuffer: 100 * 1024 * 1024 })
  const untar = spawnSync("tar", ["-x", "-C", base], { input: archive }); expect(untar.status).toBe(0)
  const context = path.join(base, "killstata_harness")
  cpSync(path.join(root, "deploy"), path.join(context, "deploy"), { recursive: true })
  cpSync(path.join(root, ".dockerignore"), path.join(context, ".dockerignore"))
  // 只放合成哨兵，验证 .dockerignore 真正把三类私有内容排除；不把本机 .env 交给 Docker。
  writeFileSync(path.join(context, ".env"), "KS_BUILD_SENTINEL=synthetic-only\n")
  mkdirSync(path.join(context, ".cache/phase1"), { recursive: true })
  writeFileSync(path.join(context, ".cache/phase1/context-probe"), "synthetic-only")
  mkdirSync(path.join(context, "engine/tests/data"), { recursive: true })
  writeFileSync(path.join(context, "engine/tests/data/context-probe"), "synthetic-only")
  const compose = ["docker", "compose", "-p", `killstata-p1-${process.pid}`, "-f", path.join(context, "deploy/docker-compose.alpha.yml")]
  const run = async (label: string, args: string[]) => {
    console.log(`\nP1.1 ${label}: ${args.join(" ")}`)
    const p = Bun.spawn(args, { cwd: context, stdout: "inherit", stderr: "inherit" })
    expect(await p.exited, label).toBe(0)
  }
  await run("build", [...compose, "build", "alpha"])
  const inContainer = [...compose, "run", "--rm", "--no-deps", "alpha"]
  await run("sandbox", [...inContainer, "bun", "test", "deploy/linux-sandbox.test.ts"])
  await run("TS", [...inContainer, "bun", "test", "packages", "apps/gateway"])
  // 原有引擎基线夹具只在验证时只读挂载，不进入镜像或评测集。
  const fixtures = `${path.join(root, "engine/tests/data")}:/app/engine/tests/data:ro`
  await run("Python", [...compose, "run", "--rm", "--no-deps", "--volume", fixtures, "alpha", "bun", "run", "test:py"])
  await run("flow", [...inContainer, "bun", "run", "test:e2e", "flow"])
  await run("delivery", [...inContainer, "bun", "run", "test:e2e", "delivery"])
}, 2_400_000)
