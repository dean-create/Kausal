import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { CodexRpc } from "./source/packages/codex-client/src/rpc"
import { parseCodexServerVersion } from "./source/packages/codex-client/src/identity"

function inMemoryRpc() {
  const rpc = Object.create(CodexRpc.prototype) as CodexRpc
  const writes: string[] = []
  Object.assign(rpc, { buf: "", id: 0, waiters: new Map(), notes: [], serverRequests: [],
    serverVersionValue: null, child: { stdin: { write(value: string) { writes.push(value) } } } })
  return { rpc, writes }
}

test("实际call/onMessage初始化仅存服务端版本，不留完整回包/路径", async () => {
  const { rpc, writes } = inMemoryRpc(), response = {
    id: 1, result: { userAgent: "killstata/0.166.0 (synthetic OS) (killstata; 99.88.77)", codexHome: "SYNTHETIC_PRIVATE_HOME" },
  }
  expect(rpc.serverVersion).toBeNull()
  const pending = rpc.init()
  expect(JSON.parse(writes[0]!)).toEqual({ id: 1, method: "initialize", params: {
    clientInfo: { name: "killstata", title: "KillStata", version: "0.0.0" }, capabilities: { experimentalApi: true },
  } })
  ;(rpc as any).onMessage(response)
  expect(await pending).toBeUndefined()
  expect(rpc.serverVersion).toBe("0.166.0")
  expect(writes[1]).toBe('{"method":"initialized"}\n')
  expect((rpc as any).waiters.size).toBe(0)
  expect(rpc.notes).toEqual([]); expect(rpc.serverRequests).toEqual([])
  expect(JSON.stringify(Object.values(rpc))).not.toContain(response.result.userAgent)
  expect(JSON.stringify(Object.values(rpc))).not.toContain(response.result.codexHome)
})

test("真实response分派的error不更改原init路径；坏头不能借客户端尾部", async () => {
  const { rpc, writes } = inMemoryRpc()
  const pending = rpc.init()
  ;(rpc as any).onMessage({ id: 1, error: { code: -32600, message: "synthetic original behavior" } })
  expect(await pending).toBeUndefined()
  expect(rpc.serverVersion).toBeNull(); expect(writes).toHaveLength(2)
  for (const bad of ["other/0.166.0 (OS) (killstata; 9.8.7)", "killstata/1.02.3 (OS) (killstata; 9.8.7)",
    "killstata/0.166.0\r (OS)", "prefix-killstata/0.166.0 (OS)"]) {
    expect(parseCodexServerVersion(bad)).toBeNull()
  }
})

test("真实init封存后的泛型注解确实被Bun擦除，不执行该测试", () => {
  const source = readFileSync(new URL("./source/packages/codex-client/test/identity-init.test.ts", import.meta.url), "utf8")
  const beforeAnnotation = source.replace("expect<string | null>(clientVersion)", "expect(clientVersion)")
  expect(beforeAnnotation).not.toBe(source)
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  expect(transpiler.transformSync(source)).toBe(transpiler.transformSync(beforeAnnotation))
})
