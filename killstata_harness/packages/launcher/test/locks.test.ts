import { afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../.."), dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
async function fixture() {
  expect(existsSync(path.join(root, "packages/launcher/src/locks.ts")), "launcher lock module is missing").toBe(true)
  const api = await import("../src/locks")
  const dir = mkdtempSync(path.join(root, ".cache/launcher-lock-")); dirs.push(dir)
  writeFileSync(path.join(dir, ".killstata-install.json"), '{"schema":"killstata_install_root","version":1}')
  return { ...api, dir }
}

test("重复启动不抢占，原启动者释放后可重新启动", async () => {
  const f = await fixture(), lock = f.acquireLauncherLock(f.dir)
  expect(() => f.acquireLauncherLock(f.dir)).toThrow(/running|启动|in progress/i)
  lock.release(); f.acquireLauncherLock(f.dir).release()
  expect(existsSync(path.join(f.dir, ".run.lock"))).toBe(false)
})

test("修复只移除确认已退出的自有锁，保留环境/当前版本及用户文件", async () => {
  const f = await fixture()
  const child = spawn(Bun.which("node")!, ["-e", ""], { stdio: "ignore" }); await new Promise((resolve) => child.once("close", resolve))
  const key = "a".repeat(64), env = path.join(f.dir, "runtime/environments", key); mkdirSync(env, { recursive: true })
  for (const [file, schema] of [[".run.lock", "killstata_launcher_lock"], [".activation.lock", "killstata_activation_lock"], [`runtime/environments/${key}/.prepare.lock`, "killstata_preparation_lock"]]) writeFileSync(path.join(f.dir, file!), JSON.stringify({ schema, version: 1, pid: child.pid, environmentId: key, state: "idle" }))
  writeFileSync(path.join(f.dir, "user.txt"), "keep-user"); writeFileSync(path.join(env, "ready.json"), "keep-ready"); writeFileSync(path.join(f.dir, "current.json"), "keep-current")
  const repaired = f.recoverInterruptedPreparation(f.dir)
  expect(repaired).toHaveLength(3)
  expect(readFileSync(path.join(f.dir, "user.txt"), "utf8")).toBe("keep-user")
  expect(readFileSync(path.join(env, "ready.json"), "utf8")).toBe("keep-ready")
  expect(readFileSync(path.join(f.dir, "current.json"), "utf8")).toBe("keep-current")
})

test("活进程或未知格式不修复，不盲杀进程", async () => {
  const f = await fixture(), file = path.join(f.dir, ".run.lock")
  writeFileSync(file, JSON.stringify({ schema: "killstata_launcher_lock", version: 1, pid: process.pid, state: "idle" }))
  const bytes = readFileSync(file)
  expect(() => f.recoverInterruptedPreparation(f.dir)).toThrow(/running|alive|运行/i)
  expect(readFileSync(file)).toEqual(bytes)
  writeFileSync(file, '{"schema":"foreign","pid":123}')
  expect(() => f.recoverInterruptedPreparation(f.dir)).toThrow(/unknown|invalid|未知/i)
  expect(existsSync(file)).toBe(true)
})

test("锁或环境路径符号链接不允许修复穿越", async () => {
  const f = await fixture(), target = path.join(f.dir, "user.txt"); writeFileSync(target, "keep")
  symlinkSync(target, path.join(f.dir, ".run.lock"))
  expect(() => f.recoverInterruptedPreparation(f.dir)).toThrow(/unsafe|symbolic/i)
  expect(readFileSync(target, "utf8")).toBe("keep")
})

test("父进程退出但准备子进程组仍活着时不移除锁", async () => {
  const f = await fixture()
  const parent = spawn(Bun.which("node")!, ["-e", ""], { stdio: "ignore" }); await new Promise((resolve) => parent.once("close", resolve))
  const child = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" })
  const closed = new Promise((resolve) => child.once("close", resolve))
  const key = "a".repeat(64), dir = path.join(f.dir, "runtime/environments", key); mkdirSync(dir, { recursive: true })
  try {
    for (const [file, schema] of [[path.join(dir, ".prepare.lock"), "killstata_preparation_lock"], [path.join(f.dir, ".run.lock"), "killstata_launcher_lock"]]) {
      writeFileSync(file!, JSON.stringify({ schema, version: 1, environmentId: key, pid: parent.pid, state: "running", processGroup: child.pid }))
      expect(() => f.recoverInterruptedPreparation(f.dir)).toThrow(/child|group|running|进程/i)
      expect(existsSync(file!)).toBe(true); rmSync(file!)
    }
  } finally { process.kill(-child.pid!, "SIGTERM"); await closed }
})

test("运行锁记录启动窗口与实际组身份，活组未退出不能release", async () => {
  const f = await fixture(), lock = f.acquireLauncherLock(f.dir), file = path.join(f.dir, ".run.lock")
  lock.setProcess(0)
  expect(JSON.parse(readFileSync(file, "utf8")).state).toBe("starting")
  expect(() => lock.release()).toThrow(/unknown|confirm|starting/i)
  const child = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" }), closed = new Promise((resolve) => child.once("close", resolve))
  try {
    lock.setProcess(child.pid!)
    const record = JSON.parse(readFileSync(file, "utf8")); expect(record.state).toBe("running"); expect(record.processGroup).toBe(child.pid)
    expect(() => lock.release()).toThrow(/group|running|alive/i)
  } finally { process.kill(-child.pid!, "SIGTERM"); await closed }
  lock.setProcess(null); lock.release()
  expect(existsSync(file)).toBe(false)
})

test("state=starting 锁在宽限期内或进程仍存活时拒绝恢复，进程已死且超时后允许安全恢复", async () => {
  const f = await fixture()
  expect(f.STARTING_LOCK_STALE_MS).toBe(30_000)

  const deadChild = spawn(Bun.which("node")!, ["-e", ""], { stdio: "ignore" })
  await new Promise((resolve) => deadChild.once("close", resolve))

  const runLock = path.join(f.dir, ".run.lock")
  const key = "b".repeat(64)
  const envDir = path.join(f.dir, "runtime/environments", key)
  mkdirSync(envDir, { recursive: true })
  const prepLock = path.join(envDir, ".prepare.lock")

  // 1. 死 PID + 宽限期内（刚写入）：必须拒绝恢复并保留锁文件
  writeFileSync(runLock, JSON.stringify({ schema: "killstata_launcher_lock", version: 1, pid: deadChild.pid, state: "starting" }))
  expect(() => f.recoverInterruptedPreparation(f.dir)).toThrow(/unknown|starting|inspect/i)
  expect(existsSync(runLock)).toBe(true)

  // 2. 活 PID + 超出 30s 宽限期：即使 mtime 已过期，PID 仍活着时必须拒绝恢复
  writeFileSync(runLock, JSON.stringify({ schema: "killstata_launcher_lock", version: 1, pid: process.pid, state: "starting" }))
  const past = new Date(Date.now() - f.STARTING_LOCK_STALE_MS - 5_000)
  utimesSync(runLock, past, past)
  expect(() => f.recoverInterruptedPreparation(f.dir)).toThrow(/running|alive/i)
  expect(existsSync(runLock)).toBe(true)

  // 3. 死 PID + 超出 30s 宽限期：.run.lock 与 .prepare.lock 均可安全恢复并移除
  writeFileSync(runLock, JSON.stringify({ schema: "killstata_launcher_lock", version: 1, pid: deadChild.pid, state: "starting" }))
  writeFileSync(prepLock, JSON.stringify({ schema: "killstata_preparation_lock", version: 1, pid: deadChild.pid, environmentId: key, state: "starting" }))
  utimesSync(runLock, past, past)
  utimesSync(prepLock, past, past)
  const repaired = f.recoverInterruptedPreparation(f.dir)
  expect(repaired.sort()).toEqual([".run.lock", `runtime/environments/${key}/.prepare.lock`])
  expect(existsSync(runLock)).toBe(false)
  expect(existsSync(prepLock)).toBe(false)

  // 4. 支持测试覆写 startingLockStaleMs（短宽限期）
  writeFileSync(runLock, JSON.stringify({ schema: "killstata_launcher_lock", version: 1, pid: deadChild.pid, state: "starting" }))
  const shortPast = new Date(Date.now() - 2_000)
  utimesSync(runLock, shortPast, shortPast)
  expect(() => f.recoverInterruptedPreparation(f.dir, { startingLockStaleMs: 5_000 })).toThrow(/unknown|starting|inspect/i)
  expect(f.recoverInterruptedPreparation(f.dir, { startingLockStaleMs: 1_000 })).toEqual([".run.lock"])
  expect(existsSync(runLock)).toBe(false)
})

test("recoverInterruptedPreparation 支持通过 extraRuntimeRoots 清理历史分体 runtime 中的死准备锁并忽略非自有目录", async () => {
  const f = await fixture()
  const dead = spawn(Bun.which("node")!, ["-e", ""], { stdio: "ignore" })
  await new Promise((resolve) => dead.once("close", resolve))

  const extraRt = mkdtempSync(path.join(root, ".cache/launcher-extra-rt-"))
  dirs.push(extraRt)
  const key = "c".repeat(64)
  const envDir = path.join(extraRt, "environments", key)
  mkdirSync(envDir, { recursive: true })
  const prepLock = path.join(envDir, ".prepare.lock")
  writeFileSync(prepLock, JSON.stringify({ schema: "killstata_preparation_lock", version: 1, pid: dead.pid, environmentId: key, state: "idle" }))

  // Missing runtime-root.json marker -> ignored safely
  expect(f.recoverInterruptedPreparation(f.dir, { extraRuntimeRoots: [extraRt] })).toEqual([])
  expect(existsSync(prepLock)).toBe(true)

  // Valid runtime-root.json marker -> dead .prepare.lock cleaned
  writeFileSync(path.join(extraRt, "runtime-root.json"), JSON.stringify({ schema: "killstata_runtime_root", version: 1 }))
  const repaired = f.recoverInterruptedPreparation(f.dir, { extraRuntimeRoots: [extraRt] })
  expect(repaired).toHaveLength(1)
  expect(existsSync(prepLock)).toBe(false)
})
