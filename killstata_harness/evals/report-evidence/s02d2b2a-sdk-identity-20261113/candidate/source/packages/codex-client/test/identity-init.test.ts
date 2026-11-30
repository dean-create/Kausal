// 仅本机真实Codex初始化；无thread/turn、真实凭据或Provider请求。
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CodexRpc, harnessRoot } from "../src/rpc"

test("锁定Codex初始化报告服务端版本，客户端0.0.0不成为服务端版本", async () => {
  const base = mkdtempSync(path.join(harnessRoot, ".cache/identity-init-")), home = path.join(base, "codex-home")
  mkdirSync(path.join(home, "home"), { recursive: true, mode: 0o700 })
  let modelRequests = 0
  const canary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { modelRequests++; return new Response("unexpected model request", { status: 500 }) } })
  writeFileSync(path.join(home, "config.toml"), `model = "synthetic-init-only"
model_provider = "init_canary"
web_search = "disabled"
[model_providers.init_canary]
name = "initialization-only canary"
base_url = "http://127.0.0.1:${canary.port}/v1"
env_key = "KILLSTATA_INIT_CANARY_TOKEN"
wire_api = "responses"
[features]
plugins = false
apps = false
memories = false
multi_agent = false
multi_agent_v2 = false
[skills.bundled]
enabled = false
`, { mode: 0o600 })
  const pinned = readFileSync(path.join(harnessRoot, "codex.lock"), "utf8").match(/^runtime=npm:@openai\/codex@([0-9.]+)$/m)?.[1]
  const rpc = new CodexRpc({ KILLSTATA_INIT_CANARY_TOKEN: "synthetic-init-only-token" }, home, base)
  const methods: string[] = [], original = rpc.call.bind(rpc); let clientVersion: string | null = null
  rpc.call = (method, params, timeoutMs) => {
    methods.push(method); expect(method).toBe("initialize")
    clientVersion = params.clientInfo?.version ?? null
    return original(method, params, Math.min(timeoutMs ?? 5000, 5000))
  }
  try {
    expect(rpc.serverVersion).toBeNull()
    expect(await rpc.init()).toBeUndefined()
    expect(rpc.serverVersion).toBe(pinned!); expect(rpc.serverVersion).not.toBe("0.0.0")
    expect<string | null>(clientVersion).toBe("0.0.0")
    expect(methods).toEqual(["initialize"])
    expect(Object.hasOwn(rpc, "userAgent")).toBe(false); expect(Object.hasOwn(rpc, "codexHome")).toBe(false)
  } finally { await rpc.closeAndWait(); canary.stop(true) }
  expect(modelRequests).toBe(0)
  expect(rpc.child.exitCode !== null || rpc.child.signalCode !== null).toBe(true)
  expect(existsSync(path.join(home, "auth.json"))).toBe(false)
  expect(existsSync(path.join(home, "sessions"))).toBe(false)
  console.log(JSON.stringify({ serverVersion: rpc.serverVersion, clientVersion, rpcMethods: methods, modelRequests, childExited: true }))
}, 15000)
