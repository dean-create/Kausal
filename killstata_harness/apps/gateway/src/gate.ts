// 交付闸门的 Gateway 侧：gate 目录（模型沙箱写不到）、Hook 配置、对 Hook 的信任，以及回合结束时的未交付标记。
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { CodexRpc } from "../../../packages/codex-client/src/rpc"
import { harnessRoot } from "../../../packages/codex-client/src/rpc"
import { looksLikeRegressionResult } from "./gate-rule"
import type { WorkspacePaths } from "./workspaces"

export const gateDir = (w: WorkspacePaths) => path.join(w.codexHome, "gate")
/** 环境变量只给测试与运维用：换 Hook 脚本、改超时、整体关闭（关闭后退回“只标记”）。 */
const hookScript = () =>
  process.env.KAUSAL_GATE_HOOK_SCRIPT ?? process.env.KILLSTATA_GATE_HOOK_SCRIPT ?? path.join(harnessRoot, "apps/gateway/hooks/delivery-gate.ts")
const pretoolHookScript = () =>
  process.env.KAUSAL_PRETOOL_HOOK_SCRIPT ?? process.env.KILLSTATA_PRETOOL_HOOK_SCRIPT ?? path.join(harnessRoot, "apps/gateway/hooks/pretool-guard.ts")
export const gateEnabled = () => (process.env.KAUSAL_GATE ?? process.env.KILLSTATA_GATE) !== "off"
const hookTimeout = () => Number(process.env.KAUSAL_GATE_TIMEOUT_SEC ?? process.env.KILLSTATA_GATE_TIMEOUT_SEC) || HOOK_TIMEOUT_SEC
export function quoteHookArg(s: string, platform: NodeJS.Platform = process.platform): string {
  // 桌面版 Codex 在 Windows 用 PowerShell 执行研究 Hook，弯单引号同样是分隔符。
  if (platform === "win32") return "'" + s.replace(/['‘’‚‛]/g, "$&$&") + "'"
  return `'${s.replaceAll("'", `'\\''`)}'`
}
/** 写进 hooks.json 的命令；信任时要与它逐字一致，不信任任何别的命令。 */
export const hookCommandFor = (
  w: WorkspacePaths,
  platform: NodeJS.Platform = process.platform,
  execPath = process.execPath,
  script = hookScript(),
) => `${platform === "win32" ? "& " : ""}${quoteHookArg(execPath, platform)} ${quoteHookArg(script, platform)} ${quoteHookArg(gateDir(w), platform)}`
export const hookCommand = (w: WorkspacePaths) => hookCommandFor(w)
export const pretoolHookCommandFor = (
  platform: NodeJS.Platform = process.platform,
  execPath = process.execPath,
  script = pretoolHookScript(),
) => `${platform === "win32" ? "& " : ""}${quoteHookArg(execPath, platform)} ${quoteHookArg(script, platform)}`
export const pretoolHookCommand = () => pretoolHookCommandFor()
export const HOOK_TIMEOUT_SEC = 10


export function writeHooks(w: WorkspacePaths) {
  mkdirSync(gateDir(w), { recursive: true, mode: 0o700 })
  const file = path.join(w.codexHome, "hooks.json")
  if (!gateEnabled()) { rmSync(file, { force: true }); return }
  const hooks: Record<string, unknown> = {
    Stop: [{ hooks: [{ type: "command", command: hookCommand(w), timeout: hookTimeout() }] }],
  }
  if (existsSync(pretoolHookScript())) {
    hooks.PreToolUse = [{ matcher: "Bash", hooks: [{ type: "command", command: pretoolHookCommand(), timeout: hookTimeout() }] }]
  }
  writeFileSync(file, JSON.stringify({ hooks }))
}

/**
 * Codex 只运行已信任的用户 Hook（未信任时静默不运行）。这里只信任我们自己刚写入的 Stop 与 PreToolUse 条目：
 * 通过 hooks/list 取得 key 与当前哈希，再用 config/batchWrite 写入 hooks.state。返回闸门是否已生效。
 */
export async function trustOwnHook(rpc: CodexRpc, w: WorkspacePaths): Promise<boolean> {
  const list = await rpc.request("hooks/list", { cwds: [w.outputs] })
  const hooksFile = path.join(w.codexHome, "hooks.json")
  const allHooks = list.data?.[0]?.hooks ?? []
  const stopMatches = allHooks.filter((h: any) => h.eventName === "stop" && h.command === hookCommand(w) && sameFile(h.sourcePath, hooksFile))
  if (stopMatches.length !== 1) return false
  const expected: any[] = [stopMatches[0]]
  if (existsSync(pretoolHookScript())) {
    const preMatches = allHooks.filter((h: any) => h.eventName === "preToolUse" && h.command === pretoolHookCommand() && sameFile(h.sourcePath, hooksFile))
    if (preMatches.length !== 1) return false
    expected.push(preMatches[0])
  }
  const toTrust = expected.filter((h: any) => h.trustStatus !== "trusted")
  if (toTrust.length) {
    const statePatch = Object.fromEntries(toTrust.map((h: any) => [h.key, { trusted_hash: h.currentHash }]))
    await rpc.request("config/batchWrite", { edits: [{ keyPath: "hooks.state", value: statePatch, mergeStrategy: "upsert" }] })
  }
  const after = await rpc.request("hooks/list", { cwds: [w.outputs] })
  const afterHooks = after.data?.[0]?.hooks ?? []
  return expected.every((h: any) => afterHooks.some((x: any) => x.key === h.key && x.trustStatus === "trusted" && x.enabled))
}

/** macOS 经符号链接（/var → /private/var），Windows 可能带 \\?\ 前缀或盘符大小写差异；统一规整后再比较。 */
const normReal = (p: string) => {
  const r = realpathSync(p)
  return process.platform === "win32" ? r.replace(/^\\\\\?\\/, "").toLowerCase() : r
}
const sameFile = (a: string, b: string) => { try { return normReal(a) === normReal(b) } catch { return false } }
const safe = (id: string) => /^[0-9a-zA-Z-]+$/.test(id)
export function markDelivered(w: WorkspacePaths, turnId: string) { if (safe(turnId)) { mkdirSync(gateDir(w), { recursive: true, mode: 0o700 }); writeFileSync(path.join(gateDir(w), `${turnId}.delivered`), "1") } }
export const isDelivered = (w: WorkspacePaths, turnId: string) => safe(turnId) && existsSync(path.join(gateDir(w), `${turnId}.delivered`))

/** 回合结束时的判断（与 Hook 同一规则）：像估计结果、没交付 → 记录并返回 true。 */
export function recordIfUndelivered(w: WorkspacePaths, threadId: string, turnId: string, lastText: string | undefined): boolean {
  if (!safe(turnId) || !looksLikeRegressionResult(lastText) || isDelivered(w, turnId)) return false
  mkdirSync(gateDir(w), { recursive: true, mode: 0o700 }); writeFileSync(path.join(gateDir(w), `${turnId}.undelivered`), JSON.stringify({ threadId, turnId }))
  return true
}
export function listUndelivered(w: WorkspacePaths): { threadId: string; turnId: string }[] {
  const dir = gateDir(w); if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith(".undelivered")).flatMap((f) => { try { return [JSON.parse(readFileSync(path.join(dir, f), "utf8"))] } catch { return [] } })
}
