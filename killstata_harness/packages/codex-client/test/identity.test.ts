import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { codexLauncherPath, parseCodexServerVersion, resolveHarnessRoot } from "../src/identity"
import { CodexRpc } from "../src/rpc"

const ua = (version = "0.166.0") => `killstata/${version} (Mac OS 26.6.2; arm64) terminal/1.0 (killstata; 0.0.0)`

describe("Codex launcher和有限服务端版本", () => {
  test("launcher路径完全沿用旧join，含搬移/空格/Unicode/相对路径", () => {
    for (const root of ["/release", "/moved install/中文", "relative/root", "", "/", ".", "/a/../b"])
      expect(codexLauncherPath(root)).toBe(path.join(root, ".cache/npm-codex/node_modules/.bin/codex"))
  })
  test("win32 下 codexLauncherPath 解析为原生 codex.exe（支持 x64 与 arm64）", () => {
    expect(codexLauncherPath("C:\\Program Files\\Kausal", "win32", "x64")).toBe(
      "C:\\Program Files\\Kausal\\.cache\\npm-codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe",
    )
    expect(codexLauncherPath("D:\\Kausal", "win32", "arm64")).toBe(
      "D:\\Kausal\\.cache\\npm-codex\\node_modules\\@openai\\codex-win32-arm64\\vendor\\aarch64-pc-windows-msvc\\bin\\codex.exe",
    )
  })
  test("resolveHarnessRoot 支持 KAUSAL_APP_ROOT 优先、KILLSTATA_APP_ROOT 回退与 Bun --compile 虚拟目录回溯", () => {
    expect(resolveHarnessRoot("/a/b/c/packages/codex-client/src", {})).toBe("/a/b/c")
    expect(resolveHarnessRoot("/$bunfs/root", { KAUSAL_APP_ROOT: "/opt/kausal", KILLSTATA_APP_ROOT: "/opt/old" })).toBe(
      path.resolve("/opt/kausal"),
    )
    expect(resolveHarnessRoot("/$bunfs/root", { KILLSTATA_APP_ROOT: "/opt/old" })).toBe(path.resolve("/opt/old"))

    const base = mkdtempSync(path.join(tmpdir(), "ks-root-resolve-"))
    try {
      mkdirSync(path.join(base, "config"), { recursive: true })
      mkdirSync(path.join(base, "runtime"), { recursive: true })
      writeFileSync(path.join(base, "config", "model-catalog.template.json"), "{}")
      const fakeExec = path.join(base, "runtime", "Kausal.exe")
      expect(resolveHarnessRoot("/$bunfs/root", {}, fakeExec)).toBe(base)
      expect(resolveHarnessRoot("B:\\~BUN\\root", {}, fakeExec)).toBe(base)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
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
  const rpc = Object.create(CodexRpc.prototype) as CodexRpc, calls: { method: string; params: unknown; timeoutMs?: number }[] = [], writes: string[] = []
  rpc.call = async (method, params, timeoutMs) => { calls.push({ method, params, timeoutMs }); if (reject) throw response; return response }
  rpc.child = { exitCode: null, signalCode: null, stdin: { writable: true, destroyed: false, write: (text: string) => writes.push(text) } } as any
  return { rpc, calls, writes }
}
describe("RPC只读投影不改变原init协议", () => {
  test("仍发原initialize/initialized，返回undefined，仅保存解析后只读版本，且init超时默认120s并支持环境变量覆盖", async () => {
    const prev = process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS
    const prevKausal = process.env.KAUSAL_CODEX_INIT_TIMEOUT_MS
    delete process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS
    delete process.env.KAUSAL_CODEX_INIT_TIMEOUT_MS
    try {
      const { rpc, calls, writes } = rpcStub({ result: { userAgent: ua(), codexHome: "/must-not-retain" } })
      expect(await rpc.init()).toBeUndefined()
      expect(calls).toEqual([{ method: "initialize", params: { clientInfo: { name: "killstata", title: "Kausal", version: "0.0.0" }, capabilities: { experimentalApi: true } }, timeoutMs: 120_000 }])
      expect(writes).toEqual([JSON.stringify({ method: "initialized" }) + "\n"])
      expect(rpc.serverVersion).toBe("0.166.0")
      expect(Object.getOwnPropertyDescriptor(CodexRpc.prototype, "serverVersion")?.set).toBeUndefined()
      expect(() => { (rpc as any).serverVersion = "99.0.0" }).toThrow()
      expect(JSON.stringify(Object.values(rpc))).not.toContain(ua()); expect(JSON.stringify(Object.values(rpc))).not.toContain("/must-not-retain")

      process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS = "150000"
      const custom = rpcStub({ result: { userAgent: ua() } })
      await custom.rpc.init()
      expect(custom.calls[0]?.timeoutMs).toBe(150_000)

      process.env.KAUSAL_CODEX_INIT_TIMEOUT_MS = "180000"
      const kausalCustom = rpcStub({ result: { userAgent: ua() } })
      await kausalCustom.rpc.init()
      expect(kausalCustom.calls[0]?.timeoutMs).toBe(180_000)
      delete process.env.KAUSAL_CODEX_INIT_TIMEOUT_MS

      process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS = "invalid"
      const fallback = rpcStub({ result: { userAgent: ua() } })
      await fallback.rpc.init()
      expect(fallback.calls[0]?.timeoutMs).toBe(120_000)
    } finally {
      if (prevKausal === undefined) delete process.env.KAUSAL_CODEX_INIT_TIMEOUT_MS
      else process.env.KAUSAL_CODEX_INIT_TIMEOUT_MS = prevKausal
      if (prev === undefined) delete process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS
      else process.env.KILLSTATA_CODEX_INIT_TIMEOUT_MS = prev
    }
  })
  test("坏/缺UA仍initialized，不把未知版本变成阻断", async () => {
    for (const response of [{ result: {} }, { result: { userAgent: "unknown" } }, null]) {
      const { rpc, writes } = rpcStub(response)
      expect(await rpc.init()).toBeUndefined(); expect(rpc.serverVersion).toBeNull(); expect(writes).toHaveLength(1)
    }
  })
  test("initialize返回JSON-RPC error时拒绝并抛出，不设版本也不发送initialized", async () => {
    for (const response of [
      { error: { code: -32600, message: "init_failed" } },
      { error: { code: -1 } },
    ]) {
      const { rpc, writes } = rpcStub(response)
      await expect(rpc.init()).rejects.toThrow("initialize:")
      expect(rpc.serverVersion).toBeNull()
      expect(writes).toEqual([])
    }
  })
  test("call原始拒绝仍原样拒绝且不写initialized", async () => {
    const error = Error("synthetic original rejection"), { rpc, writes } = rpcStub(error, true)
    await expect(rpc.init()).rejects.toBe(error); expect(writes).toEqual([])
  })
  test("stdout多字节UTF-8跨chunk分片不损坏中文JSON-RPC消息", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ks-rpc-utf8-"))
    const rpc = new CodexRpc({}, home, home)
    try {
      const received: any[] = []
      rpc.onNotification = (m) => received.push(m)
      const payload = Buffer.from(JSON.stringify({ method: "status", params: { text: "研究中文状态正常" } }) + "\n", "utf8")
      const idx = payload.indexOf(Buffer.from("研", "utf8"))
      expect(idx).toBeGreaterThan(0)
      // Split directly inside the 3-byte UTF-8 sequence of '研' (0xE7 0xA0 0x94)
      rpc.child.stdout!.emit("data", payload.subarray(0, idx + 1))
      rpc.child.stdout!.emit("data", payload.subarray(idx + 1))
      expect(received).toHaveLength(1)
      expect(received[0]?.params?.text).toBe("研究中文状态正常")
    } finally {
      await rpc.closeAndWait().catch(() => {})
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("CodexRpc退出与关闭时的waiter清理", () => {
  test("closeAndWait或child意外退出时立即拒绝pending waiters并清理timer，关闭后call直接拒绝", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown) => unhandled.push(err)
    process.on("unhandledRejection", onUnhandled)
    const home = mkdtempSync(path.join(tmpdir(), "ks-rpc-close-"))
    const origClearTimeout = globalThis.clearTimeout
    let cleared = 0
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) cleared++
      return origClearTimeout(id)
    }) as typeof clearTimeout
    try {
      // 1) closeAndWait() mid-call rejects promptly (<1s), clears waiters & timer, and rejects post-close call
      const rpc1 = new CodexRpc({}, home, home)
      try {
        const origWrite1 = rpc1.child.stdin!.write.bind(rpc1.child.stdin!)
        rpc1.child.stdin!.write = ((chunk: any) => {
          if (String(chunk).includes('"initialize"')) return true
          return origWrite1(chunk)
        }) as any
        const clearedBefore = cleared
        const t0 = Date.now()
        const settled1 = rpc1.call("initialize", {}, 300).then(() => null, (err) => ({ err, elapsed: Date.now() - t0 }))
        await rpc1.closeAndWait()
        const res1 = await settled1
        expect(res1).not.toBeNull()
        expect(res1!.err).toBeInstanceOf(Error)
        expect(res1!.elapsed).toBeLessThan(1000)
        expect((rpc1 as any).waiters.size).toBe(0)
        expect(cleared).toBeGreaterThan(clearedBefore)
        await expect(rpc1.call("initialize", {}, 1000)).rejects.toThrow()
      } finally {
        await rpc1.closeAndWait().catch(() => {})
      }

      // 2) Unexpected child exit (SIGKILL) mid-call rejects promptly (<1s) and clears waiters & timer
      const rpc2 = new CodexRpc({}, home, home)
      try {
        const origWrite2 = rpc2.child.stdin!.write.bind(rpc2.child.stdin!)
        rpc2.child.stdin!.write = ((chunk: any) => {
          if (String(chunk).includes('"initialize"')) return true
          return origWrite2(chunk)
        }) as any
        const clearedBefore = cleared
        const t0 = Date.now()
        const settled2 = rpc2.call("initialize", {}, 300).then(() => null, (err) => ({ err, elapsed: Date.now() - t0 }))
        rpc2.child.kill("SIGKILL")
        const res2 = await settled2
        expect(res2).not.toBeNull()
        expect(res2!.err).toBeInstanceOf(Error)
        expect(res2!.elapsed).toBeLessThan(1000)
        expect((rpc2 as any).waiters.size).toBe(0)
        expect(cleared).toBeGreaterThan(clearedBefore)
        await expect(rpc2.call("initialize", {}, 1000)).rejects.toThrow()
      } finally {
        await rpc2.closeAndWait().catch(() => {})
      }

      // Wait past the 300ms call timeouts to verify cleared timers do not emit unhandledRejection
      await Bun.sleep(400)
      expect(unhandled).toEqual([])
    } finally {
      globalThis.clearTimeout = origClearTimeout
      process.off("unhandledRejection", onUnhandled)
      rmSync(home, { recursive: true, force: true })
    }
  }, 15000)
})
