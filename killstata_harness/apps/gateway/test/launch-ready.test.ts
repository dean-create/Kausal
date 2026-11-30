import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import path from "node:path"
import { pythonBin, runtimeDir } from "../src/env"

const root = path.resolve(import.meta.dir, "../../..")
async function nodeCase(selected: string) {
  const child = spawn("node", [path.join(import.meta.dir, "fixtures/launch-ready-node.mjs"), selected, root, process.execPath, runtimeDir(), pythonBin()], { cwd: root, env: { PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = "", stderr = ""
  child.stdout!.on("data", (b) => stdout += b.toString()); child.stderr!.on("data", (b) => stderr += b.toString())
  const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve) })
  expect(code, stderr).toBe(0)
  expect(JSON.parse(stdout.trim())).toEqual({ case: selected, passed: true, host: "node" })
}

test("Gateway在专用FD发送一次就绪信息，回环认证仍有效", () => nodeCase("ready"), 10000)
test("非法ready FD在启动服务前明确拒绝", () => nodeCase("invalid"), 10000)
test("端口被占用不给就绪回执，也不影响原监听者", () => nodeCase("occupied"), 10000)
