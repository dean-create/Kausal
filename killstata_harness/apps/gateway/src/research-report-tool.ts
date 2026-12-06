// 模型只选已发布交付的固定结果；线程与执行作用域来自后端。
import { REPORT_PRESETS, type ReportRequest, type ReportRecord } from "../../../packages/contract/src"
import type { ManagedExec, ManagedRunScope } from "./managed-run"
import type { WorkspacePaths } from "./workspaces"
import { createReport, ReportsError } from "./reports"

export type ResearchReportToolRequest = { deliveryId: string; report: ReportRequest }
export type ResearchReportToolContext = Pick<ManagedRunScope, "threadId" | "turnId" | "mode" | "isCurrent">
export type ResearchReportToolResult = Pick<ReportRecord, "id" | "deliveryId" | "notice"> & {
  files: (ReportRecord["files"][number] & { url: string })[]; bundleUrl: string
}
export type ResearchReportToolHandler = (raw: unknown, context: ResearchReportToolContext, exec: ManagedExec) => Promise<ResearchReportToolResult>
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const modelProperties = {
  path: { type: "string", minLength: 1, maxLength: 4096 }, label: { type: "string", minLength: 1, maxLength: 500 }, role: { type: "string", enum: ["main", "robustness", "exploratory"] },
} satisfies Record<keyof ReportRequest["models"][number], unknown>
const reportProperties = {
  title: { type: "string", minLength: 1, maxLength: 500 }, interpretation: { type: "string", maxLength: 100000 }, limitations: { type: "string", maxLength: 100000 },
  precision: { type: "integer", minimum: 0, maximum: 12 }, uncertainty: { type: "string", enum: ["se", "ci", "t"] }, stars: { type: "boolean" },
  preset: { type: "string", enum: [...REPORT_PRESETS] },
  models: { type: "array", minItems: 1, maxItems: 8, items: { type: "object", additionalProperties: false, required: Object.keys(modelProperties), properties: modelProperties } },
} satisfies Record<keyof ReportRequest, unknown>
export const reportToolSpec = {
  name: "research_report", description: "从本线程已正式交付的固定结果生成论文表图。先research_deliver取得deliveryId，再明确选择已交付结果路径和排版选项。AR-F选择一个主结果，uncertainty为ci、stars为false。只做排版，不运行估计；Plan模式不可用。",
  inputSchema: { type: "object", additionalProperties: false, required: ["deliveryId", "report"], properties: {
    deliveryId: { type: "string", pattern: UUID.source },
    report: { type: "object", additionalProperties: false, required: Object.keys(reportProperties).filter((k) => k !== "preset"), properties: reportProperties },
  } },
}

/** ReportRequest继续由原reports入口校验；此处只闭合wrapper与可信模式/线程边界。 */
export async function createResearchReport(w: WorkspacePaths, raw: unknown, context: ResearchReportToolContext, exec: ManagedExec): Promise<ResearchReportToolResult> {
  try {
    if (!context || typeof context.threadId !== "string" || !UUID.test(context.threadId) || typeof context.turnId !== "string" || !UUID.test(context.turnId) || context.mode !== "default" || typeof context.isCurrent !== "function") throw new ReportsError("report_cancelled")
    const { threadId, mode, isCurrent } = context, current = () => mode === "default" && isCurrent() === true
    if (!current()) throw new ReportsError("report_cancelled")
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 2 || !Object.hasOwn(raw, "deliveryId") || !Object.hasOwn(raw, "report")) throw new ReportsError("report_invalid")
    const request = raw as Record<string, unknown>
    if (typeof request.deliveryId !== "string" || !UUID.test(request.deliveryId)) throw new ReportsError("report_invalid")
    const record = await createReport(w, request.deliveryId, request.report, exec, current, threadId)
    if (!current()) throw new ReportsError("report_cancelled")
    const base = `/api/workspaces/${record.workspaceId}/reports/${record.id}`
    return { id: record.id, deliveryId: record.deliveryId, files: record.files.map(file => ({ ...file, url: `${base}/files/${encodeURIComponent(file.path)}` })), bundleUrl: `${base}/bundle`, notice: record.notice }
  } catch (error) { if (error instanceof ReportsError) throw error; throw new ReportsError("report_io") }
}
