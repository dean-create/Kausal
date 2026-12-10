// 协议覆盖：Codex 会发的每一种通知/请求/条目类型，都必须在矩阵里登记；矩阵里写的处理方式必须和代码一致。
import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import ts from "typescript"
import { afterAll as __ksAfterAll } from "bun:test"
import { captureEnvSnapshot as __ksCaptureEnv, restoreEnvSnapshot as __ksRestoreEnv } from "../../../scripts/test-env-isolation"
const __ksEnvSnapshot = __ksCaptureEnv()
process.env.KILLSTATA_DATA_DIR = mkdtempSync(path.join(tmpdir(), "ks-cov-"))
import { generate, DOC, SNAPSHOT, type Snapshot } from "../../../scripts/protocol-snapshot"
import { itemTypes, notifications, renderCoverageDoc, serverRequests } from "../src/protocol-coverage"
import { renderConfig } from "../src/codex-home"
import { workspacePaths } from "../src/workspaces"

const root = path.resolve(import.meta.dir, "../../..")
const snap: Snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8"))
const worker = readFileSync(path.join(root, "apps/gateway/src/worker.ts"), "utf8")
const items = readFileSync(path.join(root, "apps/web/src/components/Items.tsx"), "utf8")
const cases = (src: string) => new Set([...src.matchAll(/case "([^"]+)":/g)].map((m) => m[1]!))
const between = (src: string, a: string, b: string) => { const i = src.indexOf(a), j = src.indexOf(b, i + a.length); if (i < 0 || j < 0) throw new Error(`找不到代码段 ${a} … ${b}`); return src.slice(i, j) }
const ordinaryRequestCases = (src: string) => {
  const tree = ts.createSourceFile("worker.ts", src, ts.ScriptTarget.Latest, true)
  const workerClass = tree.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "WorkspaceWorker")
  const handler = workerClass?.members.find((node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node) && node.name.getText(tree) === "onServerRequest")
  const requestSwitch = handler?.body?.statements.find(ts.isSwitchStatement)
  if (!requestSwitch) throw new Error("找不到普通Worker的服务端请求switch")
  return new Set(requestSwitch.caseBlock.clauses.flatMap(clause => ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression) ? [clause.expression.text] : []))
}
const notificationCases = cases(between(worker, "private onNotification", "// ---- 服务端请求"))
const requestCases = ordinaryRequestCases(worker)
const config = renderConfig(workspacePaths("00000000-0000-4000-8000-000000000000"), "http://127.0.0.1:1/v1")
const keys = (r: Record<string, unknown>) => Object.keys(r).sort()

describe("矩阵与协议快照一致", () => {
  test("通知：快照里的每一种都已登记，矩阵里没有多余项", () => { expect(keys(notifications)).toEqual([...snap.notifications].sort()) })
  test("服务端请求：同上", () => { expect(keys(serverRequests)).toEqual([...snap.serverRequests].sort()) })
  test("条目类型：同上", () => { expect(keys(itemTypes)).toEqual([...snap.itemTypes].sort()) })
  test("快照与运行时 Codex 实际导出的协议一致（升级 Codex 后这里会失败，提醒重新登记）", async () => {
    if (!existsSync(path.join(root, ".cache/npm-codex/node_modules/.bin/codex"))) return // 没有运行时：跳过，不算通过也不算失败
    const live = await generate()
    expect(live).toEqual(snap)
  }, 60000)
  test("每条登记都写了理由", () => {
    for (const rec of [notifications, serverRequests, itemTypes]) for (const [k, e] of Object.entries(rec)) expect(e.why.trim().length, k).toBeGreaterThan(3)
  })
})

describe("矩阵与代码一致", () => {
  test("自检嵌套switch不能截断普通请求，也不能补足普通处理", () => {
    const source = `class WorkspaceWorker { private async onServerRequest(m: any) {
      if (this.probe) { switch(m.method) { case "probe-only": return; case "shared": return; default: return } }
      switch(m.method) { case "ordinary-only": return; default: return }
    } }`
    expect([...ordinaryRequestCases(source)]).toEqual(["ordinary-only"])
    expect(ordinaryRequestCases(source).has("shared")).toBe(false)
    expect(ordinaryRequestCases(source).has("probe-only")).toBe(false)
  })
  test("通知：声称显示/合并/仅日志的，worker 里有 case；声称有意忽略的，没有", () => {
    for (const [k, e] of Object.entries(notifications)) {
      if (e.how === "有意忽略") expect(notificationCases.has(k), `${k} 标为有意忽略，但 worker.ts 里处理了它`).toBe(false)
      else expect(notificationCases.has(k), `${k} 标为${e.how}，但 worker.ts 里没有处理`).toBe(true)
    }
  })
  test("worker 处理的每个通知都登记过（不会有悄悄新增的处理）", () => {
    for (const c of notificationCases) expect(notifications[c], `worker.ts 处理了未登记的通知 ${c}`).toBeDefined()
  })
  test("服务端请求：显示/合并的有 case；拒绝的没有（走 default 明确拒绝）", () => {
    for (const [k, e] of Object.entries(serverRequests)) {
      if (e.how === "拒绝") expect(requestCases.has(k), `${k} 标为拒绝，但 worker.ts 里处理了它`).toBe(false)
      else expect(requestCases.has(k), `${k} 标为${e.how}，但 worker.ts 里没有处理`).toBe(true)
    }
    expect(worker).toContain("Gateway 不支持") // default 分支确实会拒绝
  })
  test("条目类型：显示/合并的在 Web 的 Items.tsx 里有渲染；有意忽略的没有", () => {
    for (const [k, e] of Object.entries(itemTypes)) {
      const rendered = new RegExp(`["']${k}["']`).test(items)
      if (e.how === "有意忽略") expect(rendered, `${k} 标为有意忽略，但 Items.tsx 里渲染了它`).toBe(false)
      else expect(rendered, `${k} 标为${e.how}，但 Items.tsx 里没有渲染`).toBe(true)
    }
  })
})

describe("“有意忽略”的理由站得住", () => {
  test("依据为配置的，生成的 Codex 配置文本确实满足（出现，或以 ! 开头则不出现）", () => {
    let checked = 0
    for (const [k, e] of [...Object.entries(notifications), ...Object.entries(serverRequests), ...Object.entries(itemTypes)]) {
      if (e.basis !== "config") continue
      expect(e.guard, `${k} 依据为配置却没有写 guard`).toBeDefined(); checked++
      const g = e.guard!; if (g.startsWith("!")) expect(config.includes(g.slice(1)), `${k}：配置里不该出现 ${g.slice(1)}`).toBe(false)
      else expect(config.includes(g), `${k}：配置里应当出现 ${g}`).toBe(true)
    }
    expect(checked).toBeGreaterThan(10)
  })
})

describe("文档与矩阵一致", () => {
  test("docs/protocol-coverage.md 是矩阵生成的（改了矩阵没重新生成会失败）", () => {
    expect(readFileSync(DOC, "utf8")).toBe(renderCoverageDoc(snap.codexRuntime))
  })
})
__ksAfterAll(() => __ksRestoreEnv(__ksEnvSnapshot))
