import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { PlotSpecV1 } from "../../../packages/contract/src"
import { sanitizePlotSpec, summarize } from "../src/results"
import { handleStudioFeatureRoutes } from "../src/routes/studio-features"
import type { WorkspacePaths } from "../src/workspaces"

const tempDirs: string[] = []

function makeWorkspace(): WorkspacePaths {
  const base = mkdtempSync(path.join(tmpdir(), "ks-plot-spec-"))
  tempDirs.push(base)
  const root = path.join(base, "ws")
  const wp: WorkspacePaths = {
    root,
    inputs: path.join(root, "inputs"),
    outputs: path.join(root, "outputs"),
    deliveries: path.join(root, "deliveries"),
    repro: path.join(root, "repro"),
    codexHome: path.join(root, "codex-home"),
  }
  for (const d of Object.values(wp)) mkdirSync(d, { recursive: true })
  return wp
}

function postPlotPdf(body: unknown) {
  const url = new URL("http://127.0.0.1:3090/api/workspaces/00000000-0000-0000-0000-000000000000/plot-pdf")
  return {
    url,
    req: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  }
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const EVENT_SPEC: PlotSpecV1 = {
  schema: "kausal_plot_spec",
  version: 1,
  kind: "event_study",
  title: "事件研究\n动态效应",
  points: [
    { label: "t-2", period: -2, estimate: 0.01, se: 0.02 },
    { label: "t-1", period: -1, estimate: 0.0, se: 0.0, isRef: true },
    { label: "t0", period: 0, estimate: 0.08, se: 0.02 },
    { label: "t+1", period: 1, estimate: 4.2, se: 0.04 },
  ],
}

const PLACEBO_SPEC: PlotSpecV1 = {
  schema: "kausal_plot_spec",
  version: 1,
  kind: "placebo_density",
  title: "安慰剂检验",
  actualEffect: 0.16,
  pValue: 0.004,
  bins: [
    { x0: -0.1, x1: 0.0, density: 4.5, count: 45 },
    { x0: 0.0, x1: 0.1, density: 5.5, count: 55 },
  ],
  kde: [
    { x: -0.12, y: 0.2 },
    { x: 0.0, y: 6.2 },
    { x: 0.12, y: 0.2 },
  ],
}

const RDD_SPEC: PlotSpecV1 = {
  schema: "kausal_plot_spec",
  version: 1,
  kind: "rdd_binscatter",
  title: "断点回归分箱",
  cutoff: 0,
  rdBins: [
    { x: -0.5, y: 1.1, se: 0.06, n: 30, side: "left" },
    { x: 0.5, y: 1.9, se: 0.07, n: 32, side: "right" },
  ],
  fitLeft: [
    { x: -1, y: 1.0, ciLow: 0.9, ciHigh: 1.1 },
    { x: 0, y: 1.2, ciLow: 1.1, ciHigh: 1.3 },
  ],
  fitRight: [
    { x: 0, y: 1.8, ciLow: 1.7, ciHigh: 1.9 },
    { x: 1, y: 2.0, ciLow: 1.9, ciHigh: 2.1 },
  ],
  bandwidth: 0.6,
  tau: 0.6,
  tauSe: 0.11,
}

const SCM_SPEC: PlotSpecV1 = {
  schema: "kausal_plot_spec",
  version: 1,
  kind: "scm_trajectory",
  title: "合成控制轨迹",
  periods: [2010, 2011, 2012, 2013],
  treated: [10.0, 10.5, 12.0, 13.5],
  synthetic: [10.1, 10.4, 10.9, 11.4],
  treatPeriod: 2012,
  treatedLabel: "处理组",
  syntheticLabel: "合成控制",
  preRmspe: 0.1,
  postGapMean: 1.6,
}

describe("results.summarize plot_spec passthrough & sanitization", () => {
  test("透传四类合法 extra.plot_spec 并清洗控制字符，支持空系数结果", () => {
    for (const spec of [EVENT_SPEC, PLACEBO_SPEC, RDD_SPEC, SCM_SPEC]) {
      const sum = summarize({
        schema_version: 2,
        label: `res_${spec.kind}`,
        coefficients: { names: [], estimate: [] },
        extra: { plot_spec: spec },
      })
      expect(sum).not.toBeNull()
      expect(sum!.plotSpec?.kind).toBe(spec.kind)
      expect(sum!.plotSpec?.title).not.toContain("\n")
    }
  })

  test("静默忽略各类畸形 extra.plot_spec 且不破坏既有 summarize", () => {
    const malformed: unknown[] = [
      "not-object",
      { schema: "wrong", version: 1, kind: "event_study", points: EVENT_SPEC.points },
      { schema: "kausal_plot_spec", version: 2, kind: "event_study", points: EVENT_SPEC.points },
      { schema: "kausal_plot_spec", version: 1, kind: "event_study", points: [{ label: "a", estimate: Number.NaN, se: 0.1 }] },
      { schema: "kausal_plot_spec", version: 1, kind: "event_study", points: Array.from({ length: 501 }, (_, i) => ({ label: `x${i}`, estimate: 0.1, se: 0.1 })) },
      { schema: "kausal_plot_spec", version: 1, kind: "placebo_density", actualEffect: 0.2, pValue: 1.5, bins: PLACEBO_SPEC.bins },
      { schema: "kausal_plot_spec", version: 1, kind: "placebo_density", actualEffect: 0.2 },
      { schema: "kausal_plot_spec", version: 1, kind: "rdd_binscatter", cutoff: 0, rdBins: [{ x: 0.1, y: 1, side: "center" }] },
      { schema: "kausal_plot_spec", version: 1, kind: "scm_trajectory", periods: [1, 2], treated: [1], synthetic: [1, 2], treatPeriod: 2 },
    ]
    for (const bad of malformed) {
      expect(sanitizePlotSpec(bad)).toBeUndefined()
      const sum = summarize({
        schema_version: 2,
        label: "ok_model",
        coefficients: { names: ["treat"], estimate: [0.25], std_error: [0.05], p: [0.001] },
        extra: { plot_spec: bad },
      })
      expect(sum).not.toBeNull()
      expect(sum!.terms).toHaveLength(1)
      expect(sum!.plotSpec).toBeUndefined()
    }
  })
})

describe("POST /plot-pdf route with plotSpec and legacy points", () => {
  test("放行四类合法 plotSpec 与旧版 points 并返回有效矢量 PDF", async () => {
    const wp = makeWorkspace()
    const payloads = [
      { title: "Legacy", points: [{ label: "treat", estimate: 0.2, se: 0.05 }] },
      { plotSpec: EVENT_SPEC, clipOutliers: true, style: { palette: "aer" } },
      { plotSpec: PLACEBO_SPEC, style: { palette: "economic_research" } },
      { plotSpec: RDD_SPEC, style: { palette: "slate_blue" } },
      { plotSpec: SCM_SPEC, style: { palette: "mono_print" } },
    ]
    for (const payload of payloads) {
      const { req, url } = postPlotPdf(payload)
      const res = await handleStudioFeatureRoutes(req, url, wp, "/plot-pdf")
      expect(res?.status).toBe(200)
      const data = (await res!.json()) as { ok: boolean; pdfBase64: string; byteLength: number }
      expect(data.ok).toBe(true)
      const raw = Buffer.from(data.pdfBase64, "base64")
      expect(raw.subarray(0, 5).toString("ascii")).toBe("%PDF-")
      expect(data.byteLength).toBe(raw.length)
    }
  }, 30_000)

  test("严格拒绝畸形 plotSpec、非布尔 clipOutliers 与超限载荷", async () => {
    const wp = makeWorkspace()
    const badPayloads = [
      { plotSpec: null },
      { plotSpec: { schema: "wrong", version: 1, kind: "placebo_density", actualEffect: 0.1, bins: PLACEBO_SPEC.bins } },
      { plotSpec: { schema: "kausal_plot_spec", version: 1, kind: "placebo_density", actualEffect: 0.1 } },
      { plotSpec: { schema: "kausal_plot_spec", version: 1, kind: "scm_trajectory", periods: [1, 2], treated: [1], synthetic: [1, 2], treatPeriod: 2 } },
      { plotSpec: PLACEBO_SPEC, clipOutliers: "true" },
      { title: "", points: [{ label: "a", estimate: 0.1, se: 0.1 }] },
    ]
    for (const payload of badPayloads) {
      const { req, url } = postPlotPdf(payload)
      const res = await handleStudioFeatureRoutes(req, url, wp, "/plot-pdf")
      expect(res?.status).toBe(400)
    }

    const huge = postPlotPdf({ plotSpec: PLACEBO_SPEC, title: "x".repeat(300 * 1024) })
    const hugeRes = await handleStudioFeatureRoutes(huge.req, huge.url, wp, "/plot-pdf")
    expect(hugeRes?.status).toBe(413)
  })
})
