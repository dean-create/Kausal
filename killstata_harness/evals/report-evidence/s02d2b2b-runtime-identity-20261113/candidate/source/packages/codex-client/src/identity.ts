import path from "node:path"

export const codexLauncherPath = (root: string) => path.join(root, ".cache/npm-codex/node_modules/.bin/codex")

/** 只读取本客户端的服务端build头；尾部killstata;0.0.0是客户端版本。 */
export function parseCodexServerVersion(userAgent: unknown): string | null {
  if (typeof userAgent !== "string" || userAgent.length > 4096 || /[\x00-\x1f\x7f]/.test(userAgent)) return null
  const head = /^killstata\/((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?) \(/.exec(userAgent)
  if (!head || head[2]?.split(".").some(part => /^0[0-9]+$/.test(part))) return null
  return head[1]!
}

export function codexProcessEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: path.join(home, "home"), CODEX_HOME: home, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", ...extra }
}
