import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { inGatewayDataDir } from "../src/env"
import { startGateway } from "../src/http"
import { isSafeSystemOpenPath, resolveWorkspaceFileAction } from "../src/workspace-file-actions"
import { createWorkspace, workspacePaths } from "../src/workspaces"

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
})

describe("workspace-file-actions security & HTTP route", () => {
  test("allows safe researcher formats for open and blocks scripts/macro/active-html while permitting reveal", () => {
    expect(isSafeSystemOpenPath("/tmp/table1.docx")).toBe(true)
    expect(isSafeSystemOpenPath("/tmp/panel.dta")).toBe(true)
    expect(isSafeSystemOpenPath("/tmp/fig1.png")).toBe(true)
    expect(isSafeSystemOpenPath("/tmp/package.zip")).toBe(true)
    expect(isSafeSystemOpenPath("/tmp/run.py")).toBe(false)
    expect(isSafeSystemOpenPath("/tmp/install.sh")).toBe(false)
    expect(isSafeSystemOpenPath("/tmp/macro.xlsm")).toBe(false)
    expect(isSafeSystemOpenPath("/tmp/review.html")).toBe(false)
    expect(isSafeSystemOpenPath("/tmp/chart.svg")).toBe(false)
    expect(isSafeSystemOpenPath("/tmp/script.do")).toBe(false)
    expect(isSafeSystemOpenPath("/tmp/evil.exe")).toBe(false)
    expect(isSafeSystemOpenPath("/tmp/evil.command")).toBe(false)

    const root = tempDir("ks-fileact-")
    inGatewayDataDir(root, () => {
      const ws = createWorkspace("demo")
      const wp = workspacePaths(ws.id)
      const deliveryId = "11111111-1111-4111-8111-111111111111"
      const snapFilesDir = path.join(wp.deliveries, deliveryId, "files")
      mkdirSync(snapFilesDir, { recursive: true })
      writeFileSync(path.join(wp.outputs, "table1.docx"), "fake-docx")
      writeFileSync(path.join(wp.outputs, "analysis.py"), "print(1)")
      writeFileSync(path.join(wp.outputs, "review.html"), "<html></html>")
      writeFileSync(path.join(snapFilesDir, "report.pdf"), "%PDF-1.4")
      writeFileSync(path.join(snapFilesDir, "run.py"), "print(2)")
      const manifest = {
        id: deliveryId,
        threadId: "t1",
        title: "测试交付",
        summary: "ok",
        createdAt: Date.now(),
        files: [
          { path: "report.pdf", size: 8, sha256: "a".repeat(64), role: "result" },
          { path: "run.py", size: 8, sha256: "b".repeat(64), role: "code" },
        ],
      }
      writeFileSync(path.join(wp.deliveries, deliveryId, "manifest.json"), JSON.stringify(manifest))
      writeFileSync(path.join(wp.deliveries, `${deliveryId}.json`), JSON.stringify(manifest))
      const outside = path.join(root, "outside.txt")
      writeFileSync(outside, "secret")
      symlinkSync(outside, path.join(wp.outputs, "link.txt"))

      expect(resolveWorkspaceFileAction(wp, { scope: "outputs", path: "table1.docx", action: "open" }).action).toBe("open")
      expect(resolveWorkspaceFileAction(wp, { scope: "outputs", path: "analysis.py", action: "reveal" }).action).toBe("reveal")
      expect(resolveWorkspaceFileAction(wp, { scope: "outputs", path: "review.html", action: "reveal" }).action).toBe("reveal")
      // Real delivery files live under deliveries/<id>/files/<rel>
      const resolvedDelivery = resolveWorkspaceFileAction(wp, { scope: "deliveries", deliveryId, path: "report.pdf", action: "open" })
      expect(resolvedDelivery.action).toBe("open")
      expect(resolvedDelivery.full).toEndWith(path.join(deliveryId, "files", "report.pdf"))
      expect(resolveWorkspaceFileAction(wp, { scope: "deliveries", deliveryId, path: "run.py", action: "reveal" }).action).toBe("reveal")

      // Internal manifest.json is not in delivery.files and must be denied
      expect(() => resolveWorkspaceFileAction(wp, { scope: "deliveries", deliveryId, path: "manifest.json", action: "reveal" })).toThrow("交付清单中不存在该文件")
      // Scripts & active HTML cannot be opened with default system handler
      expect(() => resolveWorkspaceFileAction(wp, { scope: "outputs", path: "analysis.py", action: "open" })).toThrow("仅允许用默认软件打开")
      expect(() => resolveWorkspaceFileAction(wp, { scope: "outputs", path: "review.html", action: "open" })).toThrow("仅允许用默认软件打开")
      expect(() => resolveWorkspaceFileAction(wp, { scope: "deliveries", deliveryId, path: "run.py", action: "open" })).toThrow("仅允许用默认软件打开")
      // Traversal, symlink, bad deliveryId, unknown keys are rejected
      expect(() => resolveWorkspaceFileAction(wp, { scope: "outputs", path: "../secret.txt", action: "reveal" })).toThrow("越界")
      expect(() => resolveWorkspaceFileAction(wp, { scope: "outputs", path: "link.txt", action: "reveal" })).toThrow("符号链接")
      expect(() => resolveWorkspaceFileAction(wp, { scope: "deliveries", deliveryId: "bad", path: "report.pdf", action: "open" })).toThrow("deliveryId")
      expect(() => resolveWorkspaceFileAction(wp, { scope: "outputs", path: "table1.docx", action: "open", extra: 1 })).toThrow("不支持的参数")
    })
  })

  test("POST /api/workspaces/:id/file-action enforces auth and KAUSAL_NO_OPEN=1", async () => {
    const dataRoot = tempDir("ks-fileact-http-")
    const prevDataDir = process.env.KAUSAL_DATA_DIR
    const prevNoOpen = process.env.KAUSAL_NO_OPEN
    process.env.KAUSAL_DATA_DIR = dataRoot
    process.env.KAUSAL_NO_OPEN = "1"
    const g = startGateway({ port: 0 })
    try {
      const origin = new URL(g.launchUrl).origin
      const authHeaders = { origin, cookie: `ks_session=${g.session}`, "content-type": "application/json" }
      const wsRes = await fetch(`${origin}/api/workspaces`, { method: "POST", headers: authHeaders, body: JSON.stringify({ name: "act" }) })
      const ws = (await wsRes.json()) as { id: string }
      const wp = inGatewayDataDir(dataRoot, () => workspacePaths(ws.id))
      writeFileSync(path.join(wp.outputs, "out.csv"), "a,b\n1,2\n")
      writeFileSync(path.join(wp.outputs, "run.py"), "print(1)\n")

      const unauth = await fetch(`${origin}/api/workspaces/${ws.id}/file-action`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ scope: "outputs", path: "out.csv", action: "open" }),
      })
      expect(unauth.status).toBe(401)

      const okOpen = await fetch(`${origin}/api/workspaces/${ws.id}/file-action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ scope: "outputs", path: "out.csv", action: "open" }),
      })
      expect(okOpen.status).toBe(200)

      const denyScript = await fetch(`${origin}/api/workspaces/${ws.id}/file-action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ scope: "outputs", path: "run.py", action: "open" }),
      })
      expect(denyScript.status).toBe(403)

      const okRevealScript = await fetch(`${origin}/api/workspaces/${ws.id}/file-action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ scope: "outputs", path: "run.py", action: "reveal" }),
      })
      expect(okRevealScript.status).toBe(200)
    } finally {
      await g.stopAndWait()
      if (prevDataDir === undefined) delete process.env.KAUSAL_DATA_DIR
      else process.env.KAUSAL_DATA_DIR = prevDataDir
      if (prevNoOpen === undefined) delete process.env.KAUSAL_NO_OPEN
      else process.env.KAUSAL_NO_OPEN = prevNoOpen
    }
  })
})
