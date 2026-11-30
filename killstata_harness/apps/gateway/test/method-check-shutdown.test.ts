import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import vm from "node:vm"

function main() {
  const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/^import .* from .*$/gm, "")
  const actions: string[] = [], handlers = new Map<string, () => void>()
  let resolve!: () => void, reject!: (error: Error) => void
  const pending = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  const gateway = { launchUrl: "http://127.0.0.1:1/", closeMethodChecks() { actions.push("close"); return pending }, stop() { actions.push("stop") } }
  vm.runInNewContext(new Bun.Transpiler({ loader: "ts" }).transformSync(source), {
    startGateway: () => gateway, console: { log() {}, error() {} },
    process: { env: {}, on(s: string, fn: () => void) { handlers.set(s, fn) }, once(s: string, fn: () => void) { handlers.set(s, fn) }, exit(code: number) { actions.push("exit:" + code) } },
  })
  return { actions, handlers, resolve, reject }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0))
test("Gateway信号先等待本地方法检查清理，重入不重复关停", async () => {
  const f = main(); f.handlers.get("SIGTERM")!(); f.handlers.get("SIGINT")!()
  expect(f.actions).toEqual(["close"])
  f.resolve(); await settle(); expect(f.actions).toEqual(["close", "stop", "exit:0"])
})
test("本地检查清理未确认时Gateway不提前成功退出", async () => {
  const f = main(); f.handlers.get("SIGTERM")!()
  expect(f.actions).toEqual(["close"])
  f.reject(new Error("synthetic cleanup failure")); await settle(); expect(f.actions).toEqual(["close", "stop", "exit:1"])
})
