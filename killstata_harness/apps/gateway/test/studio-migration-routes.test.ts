import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { handleMigrationReplicationRoutes } from "../src/routes/migration-replication"
import { handleStudioFeatureRoutes } from "../src/routes/studio-features"
import type { WorkspacePaths } from "../src/workspaces"

const tempDirs: string[] = []

function makeWorkspace(): { wp: WorkspacePaths; outside: string } {
  const base = mkdtempSync(path.join(tmpdir(), "ks-routes-"))
  tempDirs.push(base)
  const root = path.join(base, "ws")
  const outside = path.join(base, "outside")
  const wp: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    deliveries: path.join(root, "deliveries"),
    repro: path.join(root, "repro"),
    codexHome: path.join(root, "codex-home"),
  }
  for (const d of [wp.inputs, wp.outputs, wp.deliveries, wp.repro, wp.codexHome, outside]) {
    mkdirSync(d, { recursive: true })
  }
  return { wp, outside }
}

function postJson(pathname: string, body: unknown, headers: Record<string, string> = {}): { req: Request; url: URL } {
  const url = new URL(`http://127.0.0.1:3090/api/workspaces/00000000-0000-0000-0000-000000000000${pathname}`)
  const payload = typeof body === "string" ? body : JSON.stringify(body)
  return {
    url,
    req: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: payload,
    }),
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("handleStudioFeatureRoutes validation", () => {
  test("validates methods, content-type, body limits, JSON syntax, and missing deliveries", async () => {
    const { wp } = makeWorkspace()
    const u = (p: string) => new URL(`http://127.0.0.1:3090/api/workspaces/00000000-0000-0000-0000-000000000000${p}`)

    expect(await handleStudioFeatureRoutes(new Request(u("/unknown")), u("/unknown"), wp, "/unknown")).toBeNull()

    const wrongMethod = await handleStudioFeatureRoutes(new Request(u("/causal-dag/analyze"), { method: "GET" }), u("/causal-dag/analyze"), wp, "/causal-dag/analyze")
    expect(wrongMethod?.status).toBe(405)

    const badCt = await handleStudioFeatureRoutes(
      new Request(u("/causal-dag/analyze"), { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }),
      u("/causal-dag/analyze"),
      wp,
      "/causal-dag/analyze",
    )
    expect(badCt?.status).toBe(400)

    const badJson = postJson("/causal-dag/analyze", "{broken")
    expect((await handleStudioFeatureRoutes(badJson.req, badJson.url, wp, "/causal-dag/analyze"))?.status).toBe(400)

    const oversizedDag = postJson("/causal-dag/analyze", { pad: "x".repeat(130 * 1024) })
    expect((await handleStudioFeatureRoutes(oversizedDag.req, oversizedDag.url, wp, "/causal-dag/analyze"))?.status).toBe(413)

    const oversizedRefresh = postJson("/manuscript/refresh", "{}", { "content-length": String(29 * 1024 * 1024) })
    expect((await handleStudioFeatureRoutes(oversizedRefresh.req, oversizedRefresh.url, wp, "/manuscript/refresh"))?.status).toBe(413)

    const emptyPlot = postJson("/plot-pdf", { title: "Coef", points: [] })
    expect((await handleStudioFeatureRoutes(emptyPlot.req, emptyPlot.url, wp, "/plot-pdf"))?.status).toBe(400)

    const missingDelivery = postJson("/manuscript/export", { deliveryId: randomUUID(), format: "md" })
    expect((await handleStudioFeatureRoutes(missingDelivery.req, missingDelivery.url, wp, "/manuscript/export"))?.status).toBe(404)

    const badFormat = postJson("/manuscript/export", { deliveryId: randomUUID(), format: "exe" })
    expect((await handleStudioFeatureRoutes(badFormat.req, badFormat.url, wp, "/manuscript/export"))?.status).toBe(400)

    const missingDiff = u(`/delivery-diff?left=${randomUUID()}&right=${randomUUID()}`)
    expect((await handleStudioFeatureRoutes(new Request(missingDiff), missingDiff, wp, "/delivery-diff"))?.status).toBe(404)

    const sameId = randomUUID()
    const equalDiff = u(`/delivery-diff?left=${sameId}&right=${sameId}`)
    expect((await handleStudioFeatureRoutes(new Request(equalDiff), equalDiff, wp, "/delivery-diff"))?.status).toBe(400)

    const badReviewId = postJson("/referee/response", { reviewId: randomUUID() })
    expect((await handleStudioFeatureRoutes(badReviewId.req, badReviewId.url, wp, "/referee/response"))?.status).toBe(404)

    const cyclicDag = postJson("/causal-dag/analyze", {
      treatment: "D",
      outcome: "Y",
      nodes: [{ id: "D" }, { id: "Y" }],
      edges: [
        { from: "D", to: "Y", kind: "directed" },
        { from: "Y", to: "D", kind: "directed" },
      ],
      controls: [],
    })
    const cyclicRes = await handleStudioFeatureRoutes(cyclicDag.req, cyclicDag.url, wp, "/causal-dag/analyze")
    expect(cyclicRes?.status).toBe(400)
    expect(((await cyclicRes!.json()) as { code: string }).code).toBe("DAG_HAS_CYCLE")

    const protoApply = postJson("/recipe/apply", '{"recipe":{"schema":"kausal_recipe_capsule","version":1,"__proto__":{"x":1}},"mapping":{"y":"y","d":"d"}}')
    expect((await handleStudioFeatureRoutes(protoApply.req, protoApply.url, wp, "/recipe/apply"))?.status).toBe(400)
    expect(({} as { x?: unknown }).x).toBeUndefined()

    const expReq = postJson("/recipe/export", { title: "空白研究模板" })
    const expRes = await handleStudioFeatureRoutes(expReq.req, expReq.url, wp, "/recipe/export")
    expect(expRes?.status).toBe(200)
    const exported = await expRes!.json()
    const applyReq = postJson("/recipe/apply", { recipe: exported, mapping: { y: "y", d: "d" } })
    expect((await handleStudioFeatureRoutes(applyReq.req, applyReq.url, wp, "/recipe/apply"))?.status).toBe(200)
  })
})

describe("handleMigrationReplicationRoutes path safety and validation", () => {
  test("blocks ../../etc traversal, absolute paths, encoded dots, and symlink escapes", async () => {
    const { wp, outside } = makeWorkspace()
    writeFileSync(path.join(outside, "leak.do"), "reg y x\n")
    writeFileSync(path.join(outside, "leak.pdf"), "%PDF-1.4\n")
    writeFileSync(path.join(wp.inputs, "notes.txt"), "plain text")
    symlinkSync(outside, path.join(wp.inputs, "sym-dir"))
    symlinkSync(path.join(outside, "leak.pdf"), path.join(wp.inputs, "sym-file.pdf"))

    for (const relDir of ["../../etc", "/etc", "%2e%2e/etc", "sub/../../outside", "a\0b"]) {
      const { req, url } = postJson("/stata-migrate/analyze", { source: "inputs", relDir })
      const res = await handleMigrationReplicationRoutes(req, url, wp, "/stata-migrate/analyze")
      expect(res?.status).toBe(400)
    }

    const symDirReq = postJson("/stata-migrate/analyze", { source: "inputs", relDir: "sym-dir" })
    expect((await handleMigrationReplicationRoutes(symDirReq.req, symDirReq.url, wp, "/stata-migrate/analyze"))?.status).toBe(403)

    const unboundSource = postJson("/stata-migrate/analyze", { source: "source" })
    expect((await handleMigrationReplicationRoutes(unboundSource.req, unboundSource.url, wp, "/stata-migrate/analyze"))?.status).toBe(404)

    const missingSubdir = postJson("/stata-migrate/analyze", { source: "inputs", relDir: "no-such-dir" })
    expect((await handleMigrationReplicationRoutes(missingSubdir.req, missingSubdir.url, wp, "/stata-migrate/analyze"))?.status).toBe(404)

    for (const relPath of ["../../etc/passwd.pdf", "/etc/passwd.pdf", "%2e%2e%2fleak.pdf"]) {
      const { req, url } = postJson("/pdf-replication/extract", { source: "inputs", relPath })
      expect((await handleMigrationReplicationRoutes(req, url, wp, "/pdf-replication/extract"))?.status).toBe(400)
    }

    const symPdfReq = postJson("/pdf-replication/extract", { source: "inputs", relPath: "sym-file.pdf" })
    expect((await handleMigrationReplicationRoutes(symPdfReq.req, symPdfReq.url, wp, "/pdf-replication/extract"))?.status).toBe(403)

    const wrongExt = postJson("/pdf-replication/extract", { source: "inputs", relPath: "notes.txt" })
    expect((await handleMigrationReplicationRoutes(wrongExt.req, wrongExt.url, wp, "/pdf-replication/extract"))?.status).toBe(400)

    const missingPdf = postJson("/pdf-replication/extract", { source: "inputs", relPath: "missing.pdf" })
    expect((await handleMigrationReplicationRoutes(missingPdf.req, missingPdf.url, wp, "/pdf-replication/extract"))?.status).toBe(404)

    const badTol = postJson("/stata-migrate/compare", { stataRows: [], pythonRows: [], tol: -0.01 })
    expect((await handleMigrationReplicationRoutes(badTol.req, badTol.url, wp, "/stata-migrate/compare"))?.status).toBe(400)

    const badCompare = postJson("/pdf-replication/compare", {
      targetTable: { columns: ["(1)"], rows: [] },
      columnDeliveries: [{ columnIndex: 0, deliveryId: "not-a-uuid" }],
    })
    expect((await handleMigrationReplicationRoutes(badCompare.req, badCompare.url, wp, "/pdf-replication/compare"))?.status).toBe(400)

    const missingCompare = postJson("/pdf-replication/compare", {
      targetTable: { columns: ["(1)"], rows: [] },
      columnDeliveries: [{ columnIndex: 0, deliveryId: randomUUID() }],
    })
    expect((await handleMigrationReplicationRoutes(missingCompare.req, missingCompare.url, wp, "/pdf-replication/compare"))?.status).toBe(404)

    const u = new URL("http://127.0.0.1:3090/api/workspaces/00000000-0000-0000-0000-000000000000/other")
    expect(await handleMigrationReplicationRoutes(new Request(u), u, wp, "/other")).toBeNull()
  })
})
