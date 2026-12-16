import { describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery, ReportPreset, ReportRecord, ReportRequest } from "../../../packages/contract/src"
import { api } from "../src/api"
import { ReportLinks } from "../src/components/ReportExport"

function makeReport(preset?: ReportPreset): ReportRecord {
  const options: ReportRequest = {
    models: [{ path: "main_result.json", label: "主模型", role: "main" }],
    title: "回归结果表",
    interpretation: "",
    limitations: "",
    precision: 3,
    uncertainty: "se",
    stars: true,
    ...(preset ? { preset } : {}),
  }
  return {
    schema: "killstata_report",
    version: 1,
    id: "rep-1",
    workspaceId: "ws-1",
    deliveryId: "del-1",
    threadId: "thr-1",
    createdAt: 1,
    rendererFingerprint: "a".repeat(64),
    options,
    models: [{ id: "m1", path: "main_result.json", label: "主模型", role: "main", sha256: "b".repeat(64), bytes: 100 }],
    files: [
      { path: "table.docx", sha256: "c".repeat(64), bytes: 10 },
      { path: "table.tex", sha256: "d".repeat(64), bytes: 10 },
      { path: "report.md", sha256: "e".repeat(64), bytes: 10 },
    ],
    notice: "来源记录不代表结论已获独立核验。",
  }
}

function makeDelivery(filePaths: string[]): Delivery {
  return {
    id: "del-1",
    threadId: "thr-1",
    title: "主规格交付",
    summary: "样本流转完成",
    createdAt: 1,
    files: filePaths.map((p) => ({ path: p, size: 120, sha256: "f".repeat(64), role: "result" })),
    verification: "unverified",
    reproduction: { status: "reproduced", reason: "ok", files: [], note: "" },
    inputs: [],
    environment: {},
  }
}

describe("api.appendixA1Url", () => {
  test("builds encoded URL with format and optional preset", () => {
    expect(api.appendixA1Url("ws/1", "del/1", "docx")).toBe(
      "/api/workspaces/ws%2F1/deliveries/del%2F1/appendix-a1?format=docx",
    )
    expect(api.appendixA1Url("ws-1", "del-1", "tex", "ej_zh")).toBe(
      "/api/workspaces/ws-1/deliveries/del-1/appendix-a1?format=tex&preset=ej_zh",
    )
    expect(api.appendixA1Url("ws-1", "del-1", "md", "aer")).toBe(
      "/api/workspaces/ws-1/deliveries/del-1/appendix-a1?format=md&preset=aer",
    )
  })
})

describe("ReportLinks Appendix Table A1 links", () => {
  test("renders Word and LaTeX Appendix A1 links inside <details> when sample_flow.json exists and follows preset", () => {
    const delivery = makeDelivery(["main_result.json", "sample_flow.json"])
    const html = renderToStaticMarkup(
      createElement(ReportLinks, { workspaceId: "ws-1", report: makeReport("ej_zh"), delivery }),
    )
    const detailsStart = html.indexOf("<details")
    expect(detailsStart).toBeGreaterThan(-1)
    const beforeDetails = html.slice(0, detailsStart)
    const insideDetails = html.slice(detailsStart)

    expect(beforeDetails).not.toContain("附录表 A1")
    expect(insideDetails).toContain("附录表 A1（Word）")
    expect(insideDetails).toContain("A1（LaTeX）")
    expect(insideDetails).toContain("/api/workspaces/ws-1/deliveries/del-1/appendix-a1?format=docx&amp;preset=ej_zh")
    expect(insideDetails).toContain("/api/workspaces/ws-1/deliveries/del-1/appendix-a1?format=tex&amp;preset=ej_zh")
  })

  test("supports nested sample_flow.json path and omits preset param when unset", () => {
    const delivery = makeDelivery(["artifacts/Sample_Flow.JSON"])
    const html = renderToStaticMarkup(
      createElement(ReportLinks, { workspaceId: "ws-1", report: makeReport(), delivery }),
    )
    expect(html).toContain("附录表 A1（Word）")
    expect(html).toContain("A1（LaTeX）")
    expect(html).toContain('/api/workspaces/ws-1/deliveries/del-1/appendix-a1?format=docx"')
    expect(html).toContain('/api/workspaces/ws-1/deliveries/del-1/appendix-a1?format=tex"')
  })

  test("omits Appendix A1 links when delivery is missing or lacks sample_flow.json", () => {
    const noDeliveryHtml = renderToStaticMarkup(
      createElement(ReportLinks, { workspaceId: "ws-1", report: makeReport("aer") }),
    )
    expect(noDeliveryHtml).not.toContain("附录表 A1")
    expect(noDeliveryHtml).not.toContain("appendix-a1")

    const noFlowDelivery = makeDelivery(["main_result.json", "my_sample_flow.json", "sample_flow.json.bak"])
    const noFlowHtml = renderToStaticMarkup(
      createElement(ReportLinks, { workspaceId: "ws-1", report: makeReport("aer"), delivery: noFlowDelivery }),
    )
    expect(noFlowHtml).not.toContain("附录表 A1")
    expect(noFlowHtml).not.toContain("A1（LaTeX）")
    expect(noFlowHtml).not.toContain("appendix-a1")
  })
})
