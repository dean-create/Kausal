import { afterAll, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { captureEnvSnapshot, restoreEnvSnapshot } from "../../../scripts/test-env-isolation"
import { buildDataEditorAudit } from "../src/data-editor-audit"
import { checkSampleFlow } from "../src/ledger"
import { exportSampleFlowAppendixA1, SampleFlowAppendixError } from "../src/sample-flow-appendix"

const envSnap = captureEnvSnapshot()
const dataRoot = mkdtempSync(path.join(os.tmpdir(), "ks-a1-merge-"))
process.env.KILLSTATA_DATA_DIR = dataRoot
process.env.KAUSAL_DATA_DIR = dataRoot

const { startGateway } = await import("../src/http")
const { workspacePaths } = await import("../src/workspaces")

const gw = startGateway({ port: 0 })
const base = `http://127.0.0.1:${gw.server.port}`
const authHeaders = { origin: base, cookie: `ks_session=${gw.session}` }

afterAll(async () => {
  await gw.stop()
  restoreEnvSnapshot(envSnap)
  rmSync(dataRoot, { recursive: true, force: true })
})

function sha256(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex")
}

function makeSampleFlow(withMerge = true) {
  const steps: any[] = [
    { reason: "只保留合并报表 & 剔除 ST_股 (100%)", kind: "sample_filter", before: 500, after: 420, dropped: 80 },
  ]
  if (withMerge) {
    steps.push({
      reason: "合并 财务表 与 行业表（one_to_one，inner）：匹配 400，仅左 20，仅右 15",
      kind: "sample_filter",
      before: 420,
      after: 400,
      dropped: 20,
      merge: {
        rightName: "行业分类表",
        on: ["stkcd", "year"],
        how: "inner",
        relationship: "one_to_one",
        leftRows: 420,
        rightRows: 415,
        matched: 400,
        leftOnly: 20,
        rightOnly: 15,
        nullKeyRows: { "财务表": 1, "行业分类表": 0 },
      },
    })
  }
  return {
    schema: "sample_flow",
    version: 1,
    name: "财务表",
    startRows: 500,
    finalRows: withMerge ? 400 : 420,
    steps,
  }
}

function seedFrozenDelivery(
  wsId: string,
  files: Record<string, string>,
  opts: { tamperOnDisk?: string } = {},
) {
  const wp = workspacePaths(wsId)
  const deliveryId = randomUUID()
  const filesDir = path.join(wp.deliveries, deliveryId, "files")
  mkdirSync(filesDir, { recursive: true })
  const manifestFiles: Array<{ path: string; size: number; sha256: string; role: "result" }> = []
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(filesDir, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    const raw = Buffer.from(content, "utf8")
    writeFileSync(full, raw)
    manifestFiles.push({ path: rel, size: raw.byteLength, sha256: sha256(raw), role: "result" })
  }
  if (opts.tamperOnDisk) {
    writeFileSync(path.join(filesDir, opts.tamperOnDisk), '{"schema":"sample_flow","version":1,"name":"x","startRows":1,"finalRows":1,"steps":[]}')
  }
  const delivery = {
    id: deliveryId,
    threadId: randomUUID(),
    title: "测试交付",
    summary: "含多表合并血缘",
    createdAt: Date.now(),
    files: manifestFiles,
    verification: "unverified",
    reproduction: { status: "not_requested", reason: "test", files: [], note: "test" },
    inputs: [],
    environment: {},
  }
  writeFileSync(path.join(wp.deliveries, deliveryId, "manifest.json"), JSON.stringify(delivery, null, 2))
  writeFileSync(path.join(wp.deliveries, `${deliveryId}.json`), JSON.stringify(delivery, null, 2))
  return { wp, deliveryId }
}

describe("checkSampleFlow merge lineage validation", () => {
  test("accepts legacy flows without merge and valid merge steps across all modes", () => {
    expect(checkSampleFlow(makeSampleFlow(false))).toEqual([])
    expect(checkSampleFlow(makeSampleFlow(true))).toEqual([])

    // many_to_many expansion with outer join
    const m2m = {
      schema: "sample_flow",
      version: 1,
      name: "左表",
      startRows: 4,
      finalRows: 9,
      steps: [{
        reason: "多对多外连接",
        kind: "variable_construction",
        before: 4,
        after: 9,
        dropped: -5,
        merge: {
          rightName: "右表",
          on: ["id"],
          how: "outer",
          relationship: "many_to_many",
          leftRows: 4,
          rightRows: 6,
          matched: 6,
          leftOnly: 1,
          rightOnly: 2,
        },
      }],
    }
    expect(checkSampleFlow(m2m)).toEqual([])
  })

  test("rejects tampered merge lineage fields", () => {
    const mutateAndCheck = (mutate: (doc: any) => void) => {
      const doc = makeSampleFlow(true)
      mutate(doc)
      expect(checkSampleFlow(doc).length).toBeGreaterThan(0)
    }

    mutateAndCheck((d) => { d.steps[1].merge = "not-an-object" })
    mutateAndCheck((d) => { d.steps[1].merge.matched = -1 })
    mutateAndCheck((d) => { d.steps[1].merge.leftRows = 419 })
    mutateAndCheck((d) => { d.steps[1].merge.on = [] })
    mutateAndCheck((d) => { d.steps[1].merge.how = "cross" })
    mutateAndCheck((d) => { d.steps[1].merge.relationship = "bad" })
    mutateAndCheck((d) => { d.steps[1].merge.rightName = "  " })
    mutateAndCheck((d) => { d.steps[1].merge.leftOnly = 25 }) // matched + leftOnly !== leftRows
    mutateAndCheck((d) => { d.steps[1].merge.how = "left" }) // after 400 !== 420
    mutateAndCheck((d) => { d.steps[1].merge.how = "right" }) // after 400 !== 415
    mutateAndCheck((d) => { d.steps[1].merge.how = "outer" }) // after 400 !== 435
    mutateAndCheck((d) => { d.steps[1].merge.nullKeyRows = { a: -1 } })
  })
})

describe("GET /api/workspaces/:id/deliveries/:did/appendix-a1", () => {
  test("exports md, tex, docx with security headers and deterministic docx bytes", async () => {
    const createRes = await fetch(`${base}/api/workspaces`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "A1测试项目" }),
    })
    expect(createRes.status).toBe(201)
    const ws = (await createRes.json()) as { id: string }

    const dataChecks = {
      schema: "data_checks",
      version: 1,
      merges: [{
        left: "财务表",
        right: "行业分类表",
        on: ["stkcd", "year"],
        relationship: "one_to_one",
        how: "inner",
        left_rows: 420,
        right_rows: 415,
        matched: 400,
        left_only: 20,
        right_only: 15,
        result_rows: 400,
      }],
      variables: [],
      periods: [],
    }
    const { deliveryId } = seedFrozenDelivery(ws.id, {
      "sample_flow.json": JSON.stringify(makeSampleFlow(true)),
      "data_checks.json": JSON.stringify(dataChecks),
    })

    // Markdown (ej_zh)
    const mdRes = await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${deliveryId}/appendix-a1?format=md&preset=ej_zh`, { headers: authHeaders })
    expect(mdRes.status).toBe(200)
    expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
    expect(mdRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(mdRes.headers.get("cache-control")).toBe("private, no-store")
    expect(mdRes.headers.get("content-disposition")).toContain("attachment;")
    expect(mdRes.headers.get("content-disposition")).toContain("filename*=UTF-8''")
    const mdText = await mdRes.text()
    expect(mdRes.headers.get("x-content-sha256")).toBe(sha256(mdText))
    expect(mdText).toContain("附表 A1")
    expect(mdText).toContain("多表合并血缘明细")
    expect(mdText).toContain("行业分类表")
    expect(mdText).toContain("data_checks.json")

    // LaTeX (aer)
    const texRes = await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${deliveryId}/appendix-a1?format=tex&preset=aer`, { headers: authHeaders })
    expect(texRes.status).toBe(200)
    expect(texRes.headers.get("content-type")).toBe("application/x-tex; charset=utf-8")
    const texText = await texRes.text()
    expect(texText).toContain("Appendix Table A1")
    expect(texText).toContain("\\toprule")
    expect(texText).toContain("\\bottomrule")
    expect(texText).toContain("\\&")
    expect(texText).toContain("\\_")
    expect(texText).toContain("\\%")

    // Word (glsj_zh) — deterministic bytes across 2 requests
    const docxRes1 = await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${deliveryId}/appendix-a1?format=docx&preset=glsj_zh`, { headers: authHeaders })
    const docxRes2 = await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${deliveryId}/appendix-a1?format=docx&preset=glsj_zh`, { headers: authHeaders })
    expect(docxRes1.status).toBe(200)
    expect(docxRes2.status).toBe(200)
    expect(docxRes1.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    const buf1 = new Uint8Array(await docxRes1.arrayBuffer())
    const buf2 = new Uint8Array(await docxRes2.arrayBuffer())
    expect(buf1[0]).toBe(0x50)
    expect(buf1[1]).toBe(0x4b)
    expect(sha256(buf1)).toBe(sha256(buf2))
    expect(docxRes1.headers.get("x-content-sha256")).toBe(sha256(buf1))
  })

  test("returns explicit 404 when delivery lacks sample_flow.json, 422 on tampered flow, 400/405 on invalid requests", async () => {
    const createRes = await fetch(`${base}/api/workspaces`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "A1异常测试" }),
    })
    const ws = (await createRes.json()) as { id: string }

    const noFlow = seedFrozenDelivery(ws.id, { "report.md": "# only report\n" })
    const res404 = await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${noFlow.deliveryId}/appendix-a1?format=docx`, { headers: authHeaders })
    expect(res404.status).toBe(404)
    const body404 = (await res404.json()) as { code?: string }
    expect(body404.code).toBe("sample_flow_missing")

    // Tampered hash on disk -> 422
    const tamperedHash = seedFrozenDelivery(
      ws.id,
      { "sample_flow.json": JSON.stringify(makeSampleFlow(true)) },
      { tamperOnDisk: "sample_flow.json" },
    )
    const resTamper = await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${tamperedHash.deliveryId}/appendix-a1?format=md`, { headers: authHeaders })
    expect(resTamper.status).toBe(422)
    expect(((await resTamper.json()) as { code?: string }).code).toBe("sample_flow_invalid")

    // Invalid merge math inside frozen flow -> 422
    const badFlow = makeSampleFlow(true)
    badFlow.steps[1].merge.matched = 399
    const badFlowDelivery = seedFrozenDelivery(ws.id, { "sample_flow.json": JSON.stringify(badFlow) })
    const res422 = await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${badFlowDelivery.deliveryId}/appendix-a1?format=md`, { headers: authHeaders })
    expect(res422.status).toBe(422)
    expect(((await res422.json()) as { code?: string }).code).toBe("sample_flow_invalid")

    // Bad query parameters & method
    expect((await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${noFlow.deliveryId}/appendix-a1?format=pdf`, { headers: authHeaders })).status).toBe(400)
    expect((await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${noFlow.deliveryId}/appendix-a1?format=md&preset=bad`, { headers: authHeaders })).status).toBe(400)
    expect((await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${noFlow.deliveryId}/appendix-a1?format=md&extra=1`, { headers: authHeaders })).status).toBe(400)
    expect((await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${noFlow.deliveryId}/appendix-a1?format=md&format=tex`, { headers: authHeaders })).status).toBe(400)
    expect((await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${noFlow.deliveryId}/appendix-a1?format=md`, { method: "POST", headers: authHeaders })).status).toBe(405)
    expect((await fetch(`${base}/api/workspaces/${ws.id}/deliveries/not-a-uuid/appendix-a1?format=md`, { headers: authHeaders })).status).toBe(400)
    expect((await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${randomUUID()}/appendix-a1?format=md`, { headers: authHeaders })).status).toBe(404)

    // Engine failure propagation via direct service call
    const goodDelivery = seedFrozenDelivery(ws.id, { "sample_flow.json": JSON.stringify(makeSampleFlow(true)) })
    await expect(
      exportSampleFlowAppendixA1(goodDelivery.wp, goodDelivery.deliveryId, { format: "docx" }, async () => ({
        ok: true,
        data: { contentBase64: Buffer.from("not-a-zip").toString("base64"), filename: "x.docx", mimeType: "application/octet-stream" },
      })),
    ).rejects.toThrow(SampleFlowAppendixError)

    // P1-2: tampered negative after/finalRows, one_to_one rightOnly, and many_to_many impossible coverage
    expect(checkSampleFlow({
      schema: "sample_flow",
      version: 1,
      name: "bad",
      startRows: 10,
      finalRows: -5,
      steps: [{ reason: "bad", kind: "sample_filter", before: 10, after: -5, dropped: 15 }],
    }).length).toBeGreaterThan(0)
    const badRight = makeSampleFlow(true)
    badRight.steps[1]!.merge!.rightOnly = 999
    expect(checkSampleFlow(badRight).length).toBeGreaterThan(0)
    const badM2M = makeSampleFlow(true)
    badM2M.steps[1]!.merge = {
      ...badM2M.steps[1]!.merge!,
      relationship: "many_to_many",
      leftRows: 420,
      rightRows: 415,
      matched: 400,
      leftOnly: 420,
      rightOnly: 415,
    }
    expect(checkSampleFlow(badM2M).length).toBeGreaterThan(0)

    // P1-1: expanding outer SampleFlow.merge passes data-editor-audit with 净增 detail
    const outerFlow = {
      schema: "sample_flow" as const,
      version: 1 as const,
      name: "主表",
      startRows: 10,
      finalRows: 12,
      steps: [{
        reason: "全外连接辅表",
        kind: "variable_construction",
        before: 10,
        after: 12,
        dropped: -2,
        merge: {
          rightName: "辅表",
          on: ["id"],
          how: "outer" as const,
          relationship: "one_to_one" as const,
          leftRows: 10,
          rightRows: 10,
          matched: 8,
          leftOnly: 2,
          rightOnly: 2,
        },
      }],
    }
    expect(checkSampleFlow(outerFlow)).toEqual([])
    const outerDelivery = seedFrozenDelivery(ws.id, { "sample_flow.json": JSON.stringify(outerFlow) })
    const manifestPath = path.join(outerDelivery.wp.deliveries, `${outerDelivery.deliveryId}.json`)
    const manifestObj = JSON.parse(await Bun.file(manifestPath).text()) as Record<string, any>
    manifestObj.ledger = { estimation: false, sampleFlow: outerFlow }
    writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2))
    const audit = buildDataEditorAudit(outerDelivery.wp, outerDelivery.deliveryId)
    const flowCheck = audit.checks.find((c) => c.id === "sample_flow_conservation")
    expect(flowCheck?.status).toBe("pass")
    expect(flowCheck?.detail).toContain("净增 2 行")

    // P1-4: nested intermediate symlink directory inside delivery files must be rejected
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "kausal-outside-a1-"))
    try {
      const outsideFlow = JSON.stringify(makeSampleFlow(false))
      writeFileSync(path.join(outsideDir, "sample_flow.json"), outsideFlow)
      const symDeliveryId = randomUUID()
      const filesRoot = path.join(goodDelivery.wp.deliveries, symDeliveryId, "files")
      mkdirSync(filesRoot, { recursive: true })
      symlinkSync(outsideDir, path.join(filesRoot, "sub"))
      writeFileSync(
        path.join(goodDelivery.wp.deliveries, `${symDeliveryId}.json`),
        JSON.stringify({
          id: symDeliveryId,
          threadId: randomUUID(),
          title: "符号链接逃逸测试",
          summary: "test",
          createdAt: Date.now(),
          verification: "unverified",
          provenance: "script_reproduced",
          reproduction: { status: "reproduced", reason: "ok", files: [], note: "" },
          files: [{ path: "sub/sample_flow.json", size: Buffer.byteLength(outsideFlow), sha256: sha256(outsideFlow), role: "result" }],
          inputs: [],
          environment: {},
        }),
      )
      const symRes = await fetch(`${base}/api/workspaces/${ws.id}/deliveries/${symDeliveryId}/appendix-a1?format=md`, { headers: authHeaders })
      expect(symRes.status).toBe(422)
      expect(((await symRes.json()) as { code?: string }).code).toBe("sample_flow_invalid")
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})
