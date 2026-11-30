// 协议快照：用运行时 Codex 二进制自己导出的 JSON Schema（不是读源码，也不是凭印象），列出它会发给我们的
// 服务端通知、服务端请求和 ThreadItem 类型，写到 apps/gateway/test/fixtures/codex-protocol.json。
// 用法：bun scripts/protocol-snapshot.ts [--check]    （--check 只比较、不写文件，升级 Codex 后用它发现新增类型）
// 使用独立的临时 CODEX_HOME，不读写 ~/.codex。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { renderCoverageDoc } from "../apps/gateway/src/protocol-coverage"

const root = path.resolve(import.meta.dir, "..")
export const SNAPSHOT = path.join(root, "apps/gateway/test/fixtures/codex-protocol.json")
export const DOC = path.join(root, "docs/protocol-coverage.md")
const codexBin = path.join(root, ".cache/npm-codex/node_modules/.bin/codex")

export type Snapshot = { codexRuntime: string; notifications: string[]; serverRequests: string[]; itemTypes: string[] }

const methodsOf = (schema: any): string[] => (schema.oneOf ?? []).flatMap((o: any) => { const m = o.properties?.method; return m ? (m.enum ?? [m.const]) : [] }).sort()

export async function generate(): Promise<Snapshot> {
  const home = mkdtempSync(path.join(tmpdir(), "ks-proto-home-")); const out = mkdtempSync(path.join(tmpdir(), "ks-proto-out-"))
  try {
    const run = (args: string[]) => Bun.spawnSync([codexBin, ...args], { env: { ...process.env, CODEX_HOME: home }, stdout: "pipe", stderr: "pipe" })
    const gen = run(["app-server", "generate-json-schema", "--out", out]); if (gen.exitCode !== 0) throw new Error("导出 Codex 协议失败：" + gen.stderr.toString().slice(0, 300))
    const version = run(["--version"]).stdout.toString().trim()
    const read = (f: string) => JSON.parse(readFileSync(path.join(out, f), "utf8"))
    const v2 = read("codex_app_server_protocol.v2.schemas.json"); const defs = v2.definitions ?? v2
    const itemTypes = (defs.ThreadItem.oneOf as any[]).flatMap((o) => { const t = o.properties.type; return t.enum ?? [t.const] }).sort()
    return { codexRuntime: version, notifications: methodsOf(read("ServerNotification.json")), serverRequests: methodsOf(read("ServerRequest.json")), itemTypes }
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }) }
}

if (import.meta.main) {
  if (!existsSync(codexBin)) { console.log("SKIPPED: 没有 Codex 运行时（bun run setup codex）"); process.exit(0) }
  const snap = await generate()
  if (process.argv.includes("--check")) {
    const old: Snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8")); const diff = (a: string[], b: string[]) => a.filter((x) => !b.includes(x))
    const added = { notifications: diff(snap.notifications, old.notifications), serverRequests: diff(snap.serverRequests, old.serverRequests), itemTypes: diff(snap.itemTypes, old.itemTypes) }
    const removed = { notifications: diff(old.notifications, snap.notifications), serverRequests: diff(old.serverRequests, snap.serverRequests), itemTypes: diff(old.itemTypes, snap.itemTypes) }
    const changed = JSON.stringify([added, removed]) !== JSON.stringify([{ notifications: [], serverRequests: [], itemTypes: [] }, { notifications: [], serverRequests: [], itemTypes: [] }])
    console.log(changed ? "协议与快照不一致：" + JSON.stringify({ added, removed }, null, 1) : `协议与快照一致（${snap.codexRuntime}）`); process.exit(changed ? 1 : 0)
  }
  writeFileSync(SNAPSHOT, JSON.stringify(snap, null, 1) + "\n"); mkdirSync(path.dirname(DOC), { recursive: true }); writeFileSync(DOC, renderCoverageDoc(snap.codexRuntime)); console.log(`已写入 ${path.relative(root, SNAPSHOT)}：${snap.codexRuntime}，${snap.notifications.length} 种通知、${snap.serverRequests.length} 种服务端请求、${snap.itemTypes.length} 种条目`)
}
