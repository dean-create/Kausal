import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Delivery, ReportRecord, ReportRequest } from "../../../packages/contract/src"
import { api, setDemoReadOnly } from "../src/api"
import { MarkdownPreview, Preview } from "../src/components/Preview"

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch; setDemoReadOnly(false) })
const request: ReportRequest = { models: [{ path: "模型结果.json", label: "收入模型", role: "main" }], title: "论文表", interpretation: "", limitations: "", precision: 3, uncertainty: "se", stars: true }
const report: ReportRecord = { schema: "killstata_report", version: 1, id: "r", workspaceId: "w", deliveryId: "d", threadId: "t", createdAt: 1,
  rendererFingerprint: "a".repeat(64), options: request, models: [{ id: "m1", ...request.models[0]!, sha256: "b".repeat(64), bytes: 100 }],
  files: [{ path: "table.docx", sha256: "c".repeat(64), bytes: 10 }, { path: "table.xlsx", sha256: "d".repeat(64), bytes: 10 },
    { path: "report.md", sha256: "e".repeat(64), bytes: 10 }, { path: "coefficients.svg", sha256: "f".repeat(64), bytes: 10 }],
  notice: "来源记录不代表结论已获独立核验。" }
async function feature() {
  expect(existsSync(path.resolve(import.meta.dir, "../src/components/ReportExport.tsx")), "缺少论文表导出界面").toBe(true)
  return import("../src/components/ReportExport")
}

test("同源表图显示实际选项、独立核验边界与各格式下载，标签不变成HTML", async () => {
  const { ReportLinks } = await feature()
  const malicious = structuredClone(report); malicious.options.title = '<img src=x onerror="leak()">'
  const html = renderToStaticMarkup(createElement(ReportLinks, { workspaceId: "w", report: malicious }))
  expect(html).toContain("Word"); expect(html).toContain("Excel"); expect(html).toContain("3 位小数"); expect(html).toContain("标准误")
  expect(html).toContain(report.notice); expect(html).toContain("&lt;img"); expect(html).not.toContain('onerror="leak()"')
  expect(html).toContain("/reports/r/files/table.docx"); expect(html).toContain("/reports/r/files/table.xlsx")
  expect(html).toContain("下载表图包"); expect(html).toContain("/reports/r/bundle")
  expect(html).toContain("系数与置信区间"); expect(html).not.toContain("科研核验通过")
})

test("报告API只把显式排版选项提交后端、保取消信号与文件名编码", async () => {
  const featureApi = api as any
  expect(typeof featureApi.createReport).toBe("function")
  const calls: { url: string; init?: RequestInit }[] = [], controller = new AbortController()
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { calls.push({ url: String(url), init }); return Response.json(report) }) as typeof fetch
  await featureApi.createReport("w", "d", request, controller.signal)
  expect(calls[0]?.url).toBe("/api/workspaces/w/deliveries/d/reports")
  expect(calls[0]?.init?.method).toBe("POST"); expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(request)
  expect(calls[0]?.init?.signal).toBe(controller.signal)
  await featureApi.reports("w", "d", controller.signal); await featureApi.reportModelCandidates("w", "d", controller.signal)
  expect(calls.map(c => c.url)).toEqual(["/api/workspaces/w/deliveries/d/reports", "/api/workspaces/w/deliveries/d/reports", "/api/workspaces/w/deliveries/d/report-models"])
  expect(featureApi.reportFileUrl("w", "r", "../bad.svg", true)).toContain("..%2Fbad.svg?inline=1")
})

test("录制演示不能创建或查询报告，界面不挂真实下载", async () => {
  const { ReportExport } = await feature(); let calls = 0
  setDemoReadOnly(true)
  globalThis.fetch = (async () => { calls++; throw Error("readonly fetched") }) as typeof fetch
  const featureApi = api as any
  await expect(featureApi.createReport("w", "d", request)).rejects.toThrow("录制演示")
  await expect(featureApi.reports("w", "d")).rejects.toThrow("录制演示")
  const delivery = { id: "d", title: "冻结交付" } as Delivery
  const html = renderToStaticMarkup(createElement(ReportExport, { workspaceId: "w", delivery }))
  expect(html).toContain("录制演示"); expect(html).not.toContain('href="/api/'); expect(calls).toBe(0)
})

test("报告Markdown图片绑定当前报告文件，未知图片与外链不发请求", () => {
  const url = api.reportFileUrl("w", "r", "coefficients.svg", true)
  const html = renderToStaticMarkup(createElement(MarkdownPreview, { text: "![Coefficient estimates](coefficients.svg)", resources: { "coefficients.svg": url } }))
  expect(html).toContain(`src="${url}"`); expect(html).not.toContain('src="coefficients.svg"')
  for (const source of ["https://outside.invalid/x.png", "../other/coefficients.svg", "__proto__"]) {
    const blocked = renderToStaticMarkup(createElement(MarkdownPreview, { text: `![external](${source})`, resources: { "coefficients.svg": url } }))
    expect(blocked).not.toContain("<img"); expect(blocked).toContain("图片未包含在报告中")
  }
})

test("重新打开或选择旧版本时沿用该报告排版与有序模型，不带入其他工作区", async () => {
  const module = await feature(), seed = (module as any).reportDraft
  expect(typeof seed).toBe("function")
  const delivery = { id: "d", title: "默认标题", summary: "默认说明" } as Delivery
  const saved = structuredClone(report); saved.options.precision = 5; saved.options.uncertainty = "ci"; saved.options.title = "已保存标题"
  saved.models[0]!.label = "已保存表头"; saved.models[0]!.role = "robustness"
  const prior = structuredClone(saved), draft = seed("w", delivery, request.models, saved)
  expect(draft.options).toMatchObject({ precision: 5, uncertainty: "ci", title: "已保存标题" })
  expect(draft.models).toEqual([{ path: request.models[0]!.path, label: "已保存表头", role: "robustness" }])
  expect(seed("other", delivery, request.models, saved).options.title).toBe("默认标题")
  expect(seed("w", delivery, [], saved).models).toEqual([])
  expect(saved).toEqual(prior)
})

test("系数图预览提供原图尺寸操作，普通图片保持原预览", () => {
  const props = { title: "coefficients.svg", url: "/figure.svg", downloadUrl: "/figure.svg", onBack() {}, onClose() {} }
  const html = renderToStaticMarkup(createElement(Preview, { ...props, imageWidth: 1000 } as any))
  expect(html).toContain("按原图大小查看")
  expect(renderToStaticMarkup(createElement(Preview, props))).not.toContain("按原图大小查看")
})
