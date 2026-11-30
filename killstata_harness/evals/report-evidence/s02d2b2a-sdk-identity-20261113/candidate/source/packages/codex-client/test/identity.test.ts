import { describe, expect, test } from "bun:test"
import path from "node:path"
import { codexLauncherPath, parseCodexServerVersion } from "../src/identity"
import { CodexRpc } from "../src/rpc"

const ua = (version = "0.166.0") => `killstata/${version} (Mac OS 26.6.2; arm64) terminal/1.0 (killstata; 0.0.0)`

describe("Codex launcher和有限服务端版本", () => {
  test("launcher路径完全沿用旧join，含搬移/空格/Unicode/相对路径", () => {
    for (const root of ["/release", "/moved install/中文", "relative/root", "", "/", ".", "/a/../b"])
      expect(codexLauncherPath(root)).toBe(path.join(root, ".cache/npm-codex/node_modules/.bin/codex"))
  })
  test("只取killstata服务端头版本，不借客户端尾部0.0.0", () => {
    expect(parseCodexServerVersion(ua())).toBe("0.166.0")
    expect(parseCodexServerVersion(ua().replace("killstata; 0.0.0", "killstata; 99.88.77"))).toBe("0.166.0")
    for (const version of ["0.0.0", "1.2.3", "1.2.3-alpha.1", "1.2.3+build.01", "1.2.3-rc.2+build.9"])
      expect(parseCodexServerVersion(ua(version))).toBe(version)
  })
  test("其它originator/嵌入式匹配/坏版本/缺边界确实返回null", () => {
    for (const value of ["codex_cli_rs/0.166.0 (OS) (killstata; 0.0.0)", "other/0.166.0 (OS) (killstata; 0.0.0)", "prefix " + ua(), " killstata/0.166.0 (OS)", "killstata; 0.0.0", "killstata/0.166.0", "killstata/0.166.0x (OS)", "killstata/0.166.0/(OS)", "killstata/0.166.0\t(OS)", "KillStata/0.166.0 (OS)"])
      expect(parseCodexServerVersion(value)).toBeNull()
    for (const version of ["0.166", "0.166.0.1", "01.2.3", "1.02.3", "1.2.03", "1.2.3-01", "1.2.3-alpha..1", "1.2.3+", "v1.2.3", "-1.2.3"])
      expect(parseCodexServerVersion(ua(version))).toBeNull()
  })
  test("有界真string，拒control/超长/对象转string，不抛出", () => {
    for (const value of [undefined, null, 1, true, [], {}, { toString() { throw Error("must not coerce") } }, ua() + "\n", ua() + "\x7f", ua() + "x".repeat(4096)])
      expect(parseCodexServerVersion(value)).toBeNull()
    expect(parseCodexServerVersion(ua() + "x".repeat(4096 - ua().length))).toBe("0.166.0")
  })
})

function rpcStub(response: unknown, reject = false) {
  const rpc = Object.create(CodexRpc.prototype) as CodexRpc, calls: { method: string; params: unknown }[] = [], writes: string[] = []
  rpc.call = async (method, params) => { calls.push({ method, params }); if (reject) throw response; return response }
  rpc.child = { stdin: { write: (text: string) => writes.push(text) } } as any
  return { rpc, calls, writes }
}
describe("RPC只读投影不改变原init协议", () => {
  test("仍发原initialize/initialized，返回undefined，仅保存解析后只读版本", async () => {
    const { rpc, calls, writes } = rpcStub({ result: { userAgent: ua(), codexHome: "/must-not-retain" } })
    expect(await rpc.init()).toBeUndefined()
    expect(calls).toEqual([{ method: "initialize", params: { clientInfo: { name: "killstata", title: "KillStata", version: "0.0.0" }, capabilities: { experimentalApi: true } } }])
    expect(writes).toEqual([JSON.stringify({ method: "initialized" }) + "\n"])
    expect(rpc.serverVersion).toBe("0.166.0")
    expect(Object.getOwnPropertyDescriptor(CodexRpc.prototype, "serverVersion")?.set).toBeUndefined()
    expect(() => { (rpc as any).serverVersion = "99.0.0" }).toThrow()
    expect(JSON.stringify(Object.values(rpc))).not.toContain(ua()); expect(JSON.stringify(Object.values(rpc))).not.toContain("/must-not-retain")
  })
  test("坏/缺UA和原error响应仍initialized，不把未知版本变成阻断", async () => {
    for (const response of [{ result: {} }, { result: { userAgent: "unknown" } }, { error: { code: -1, message: "original error path" } }, null]) {
      const { rpc, writes } = rpcStub(response)
      expect(await rpc.init()).toBeUndefined(); expect(rpc.serverVersion).toBeNull(); expect(writes).toHaveLength(1)
    }
  })
  test("call原始拒绝仍原样拒绝且不写initialized", async () => {
    const error = Error("synthetic original rejection"), { rpc, writes } = rpcStub(error, true)
    await expect(rpc.init()).rejects.toBe(error); expect(writes).toEqual([])
  })
})
