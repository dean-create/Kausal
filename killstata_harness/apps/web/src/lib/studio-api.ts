// 工作区高级研究工作流 API 适配层：桥接 Plot Studio PDF、活论文草稿、盲审对抗、交付对比、因果图、配方胶囊、Stata 迁徙与 PDF 复现矩阵。
import { isDemoReadOnly } from "../api"
import type { CausalDagPayload, DagAnalysisResult } from "../components/CausalDagDrawer"
import type { DeliveryDiffData } from "../components/DeliveryDiffModal"
import type { ManuscriptFormat, ManuscriptRefreshAudit } from "../components/LiveManuscriptPanel"
import type { PlotPdfPayload } from "../components/PlotStudio"
import type { PdfExtractedTable, PdfReplicationComparison } from "../components/PdfReplicationPanel"
import type { RecipeCapsuleData, RecipeSlotMapping } from "../components/RecipeCapsuleModal"
import type { RefereeCandidate, RefereeJournal, RefereeReviewRecord } from "../components/RefereePanel"
import type { StataCompareInputRow, StataCompareResult, StataMigrateAnalysis } from "../components/StataMigratePanel"

function basePath(workspaceId: string, suffix: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}${suffix}`
}

async function callJson<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: T & { code?: string; error?: string; message?: string } }> {
  if (isDemoReadOnly()) throw new Error("录制演示只供查看，请退出演示后开始研究。")
  const r = await fetch(url, {
    ...init,
    headers: init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : undefined,
  })
  const data = (await r.json().catch(() => ({}))) as T & { code?: string; error?: string; message?: string }
  return { ok: r.ok, status: r.status, data }
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await callJson<T>(url, { method: "POST", body: JSON.stringify(body) })
  if (!res.ok) throw new Error(res.data.error ?? res.data.message ?? `请求失败（${res.status}）`)
  return res.data
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = href
  a.download = filename
  a.rel = "noopener noreferrer"
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
}

export function triggerBase64Download(base64: string, mimeType: string, filename: string): void {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  triggerBlobDownload(new Blob([bytes], { type: mimeType }), filename)
}

export async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function normalizeReview(raw: Record<string, unknown>): RefereeReviewRecord {
  const created = raw.createdAt
  const overallDecision = typeof raw.overallDecision === "string" && raw.overallDecision.trim()
    ? raw.overallDecision.trim()
    : undefined
  const summary = typeof raw.summary === "string" && raw.summary.trim()
    ? raw.summary.trim()
    : undefined
  return {
    id: String(raw.id ?? ""),
    deliveryId: typeof raw.deliveryId === "string" ? raw.deliveryId : undefined,
    createdAt: typeof created === "number" ? new Date(created).toISOString() : typeof created === "string" ? created : undefined,
    blindMode: raw.blindMode === "heterogeneous" ? "heterogeneous" : "same_model_isolated",
    providerId: typeof raw.providerId === "string" ? raw.providerId : undefined,
    providerName: String(raw.providerName ?? ""),
    model: String(raw.model ?? ""),
    journal: raw.journal === "aer" || raw.journal === "qje" ? raw.journal : "economic_research",
    ...(overallDecision ? { overallDecision } : {}),
    ...(summary ? { summary } : {}),
    comments: Array.isArray(raw.comments) ? (raw.comments as RefereeReviewRecord["comments"]) : [],
  }
}

export const studioApi = {
  async exportPlotPdf(workspaceId: string, payload: PlotPdfPayload): Promise<void> {
    const res = await postJson<{ pdfBase64: string; filename: string }>(basePath(workspaceId, "/plot-pdf"), payload)
    triggerBase64Download(res.pdfBase64, "application/pdf", res.filename || "coef-plot.pdf")
  },

  async exportManuscript(workspaceId: string, deliveryId: string, format: ManuscriptFormat, title?: string): Promise<void> {
    const res = await postJson<{ contentBase64: string; mimeType: string; filename: string }>(
      basePath(workspaceId, "/manuscript/export"),
      { deliveryId, format, ...(title ? { title } : {}) },
    )
    triggerBase64Download(res.contentBase64, res.mimeType || "application/octet-stream", res.filename || `manuscript.${format}`)
  },

  async refreshManuscript(workspaceId: string, deliveryId: string, file: File, format: ManuscriptFormat): Promise<ManuscriptRefreshAudit> {
    const contentBase64 = await fileToBase64(file)
    const res = await postJson<{ contentBase64: string; mimeType: string; filename: string; audit: ManuscriptRefreshAudit }>(
      basePath(workspaceId, "/manuscript/refresh"),
      { deliveryId, format, contentBase64, filename: file.name },
    )
    triggerBase64Download(res.contentBase64, res.mimeType || "application/octet-stream", res.filename || `refreshed-${file.name}`)
    return res.audit
  },

  async listRefereeReviews(workspaceId: string, deliveryId?: string): Promise<{ reviews: RefereeReviewRecord[]; candidates: RefereeCandidate[] }> {
    const q = deliveryId ? `?deliveryId=${encodeURIComponent(deliveryId)}` : ""
    const res = await callJson<{ reviews?: Record<string, unknown>[]; candidates?: RefereeCandidate[] }>(basePath(workspaceId, `/referee/reviews${q}`))
    if (!res.ok) throw new Error(res.data.error ?? res.data.message ?? `请求失败（${res.status}）`)
    return {
      reviews: (res.data.reviews ?? []).map(normalizeReview),
      candidates: res.data.candidates ?? [],
    }
  },

  async simulateReferee(
    workspaceId: string,
    payload: { deliveryId: string; journal: RefereeJournal; providerId?: string; model?: string },
  ): Promise<RefereeReviewRecord> {
    const raw = await postJson<Record<string, unknown>>(basePath(workspaceId, "/referee/simulate"), payload)
    return normalizeReview(raw)
  },

  async exportRefereeResponse(workspaceId: string, reviewId: string, followupDeliveryIds: string[]): Promise<void> {
    const res = await postJson<{ markdown: string; filename: string }>(
      basePath(workspaceId, "/referee/response"),
      { reviewId, followupDeliveryIds },
    )
    triggerBlobDownload(new Blob([res.markdown], { type: "text/markdown;charset=utf-8" }), res.filename || "response-to-referees.md")
  },

  async diffDeliveries(workspaceId: string, leftId: string, rightId: string): Promise<DeliveryDiffData> {
    const q = `?left=${encodeURIComponent(leftId)}&right=${encodeURIComponent(rightId)}`
    const res = await callJson<Record<string, any>>(basePath(workspaceId, `/delivery-diff${q}`))
    if (!res.ok) throw new Error(res.data.error ?? res.data.message ?? `请求失败（${res.status}）`)
    const d = res.data
    const sf = d.sampleFlow ?? {}
    const sd = d.scriptDiff ?? {}
    return {
      leftId: d.left?.id ?? leftId,
      rightId: d.right?.id ?? rightId,
      leftLabel: d.left?.title,
      rightLabel: d.right?.title,
      coefficients: Array.isArray(d.coefficients) ? d.coefficients : [],
      sample: {
        left: { initialRows: sf.leftStartRows ?? null, finalRows: sf.leftFinalRows ?? null, dropRate: sf.leftDropRate ?? null },
        right: { initialRows: sf.rightStartRows ?? null, finalRows: sf.rightFinalRows ?? null, dropRate: sf.rightDropRate ?? null },
        initialDelta: sf.startDelta ?? null,
        finalDelta: sf.finalDelta ?? null,
        dropRateDelta: sf.dropRateDelta ?? null,
        rowFingerprintStatus: sf.rowFingerprintStatus === "available" ? "available" : "unavailable_legacy",
        notice: sf.rowFingerprintNotice ?? undefined,
        sharedCount: sf.sharedCount ?? null,
        onlyLeftCount: sf.onlyLeftCount ?? null,
        onlyRightCount: sf.onlyRightCount ?? null,
      },
      script: {
        lines: Array.isArray(sd.lines) ? sd.lines : [],
        truncated: Boolean(sd.truncated),
        leftPath: sd.leftPath ?? undefined,
        rightPath: sd.rightPath ?? undefined,
      },
    }
  },

  async analyzeCausalDag(workspaceId: string, payload: CausalDagPayload): Promise<DagAnalysisResult> {
    const res = await callJson<Record<string, any>>(basePath(workspaceId, "/causal-dag/analyze"), {
      method: "POST",
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      return {
        valid: false,
        ...(typeof res.data.code === "string" ? { code: res.data.code } : {}),
        ...(Array.isArray(res.data.cycleNodes)
          ? { cycleNodes: res.data.cycleNodes.filter((n: unknown): n is string => typeof n === "string") }
          : {}),
        error: res.data.message ?? res.data.error ?? "因果图输入无效。",
        roles: {},
        warnings: [],
        currentControlsValid: false,
        openBiasPaths: [],
        minimalAdjustmentSets: [],
      }
    }
    return {
      valid: res.data.valid !== false,
      error: res.data.error,
      roles: res.data.roles ?? {},
      warnings: Array.isArray(res.data.warnings) ? res.data.warnings : [],
      currentControlsValid: Boolean(res.data.currentControlsValid),
      openBiasPaths: Array.isArray(res.data.openBiasPaths) ? res.data.openBiasPaths : [],
      minimalAdjustmentSets: Array.isArray(res.data.minimalAdjustmentSets) ? res.data.minimalAdjustmentSets : [],
      truncated: Boolean(res.data.truncated),
    }
  },

  async exportRecipe(workspaceId: string, opts: { deliveryId?: string; title?: string }): Promise<void> {
    const capsule = await postJson<RecipeCapsuleData>(basePath(workspaceId, "/recipe/export"), opts)
    const slug = (capsule.title || "recipe").replace(/[^\w\u4e00-\u9fff-]+/g, "-").slice(0, 40) || "recipe"
    triggerBlobDownload(new Blob([JSON.stringify(capsule, null, 2)], { type: "application/json;charset=utf-8" }), `${slug}.kausal-recipe.json`)
  },

  async applyRecipe(workspaceId: string, recipe: RecipeCapsuleData, mapping: RecipeSlotMapping): Promise<string> {
    const res = await postJson<{ prompt: string }>(basePath(workspaceId, "/recipe/apply"), { recipe, mapping })
    return res.prompt
  },

  async analyzeStataProject(workspaceId: string, relDir?: string, source: "source" | "inputs" = "source"): Promise<StataMigrateAnalysis> {
    const raw = await postJson<Record<string, any>>(basePath(workspaceId, "/stata-migrate/analyze"), {
      ...(relDir ? { relDir } : {}),
      source,
    })
    const rawFiles: unknown[] = Array.isArray(raw.files) ? raw.files : []
    const filePaths: string[] = []
    const reads = new Set<string>()
    const writes = new Set<string>()
    for (const f of rawFiles) {
      if (typeof f === "string") {
        if (f) filePaths.push(f)
      } else if (f && typeof f === "object") {
        const rec = f as { path?: string; dataReads?: string[]; dataWrites?: string[] }
        if (rec.path) filePaths.push(String(rec.path))
        for (const r of rec.dataReads ?? []) reads.add(r)
        for (const w of rec.dataWrites ?? []) writes.add(w)
      }
    }
    const writeOps = new Set(["save", "saveold", "export", "export delimited", "export_delimited", "export excel", "export_excel", "outsheet", "esttab", "outreg2"])
    for (const dep of Array.isArray(raw.dataDeps) ? (raw.dataDeps as Array<{ op?: string; target?: string }>) : []) {
      const target = String(dep.target ?? "").trim()
      const op = String(dep.op ?? "").trim().toLowerCase()
      if (!target) continue
      if (writeOps.has(op)) writes.add(`${op}:${target}`)
      else reads.add(`${op}:${target}`)
    }
    return {
      fileCount: filePaths.length,
      files: filePaths,
      macroCount: Array.isArray(raw.macros) ? raw.macros.length : 0,
      dataReadCount: reads.size,
      dataWriteCount: writes.size,
      hasCycle: Boolean(raw.hasCycle),
      cyclePaths: Array.isArray(raw.cycles) ? raw.cycles : undefined,
      edges: Array.isArray(raw.edges) ? raw.edges : [],
      warnings: Array.isArray(raw.warnings)
        ? raw.warnings.map((w: Record<string, any>) => ({
            severity: w.severity === "high" || w.severity === "medium" ? w.severity : "info",
            file: String(w.file ?? ""),
            line: Number(w.line ?? 0),
            command: String(w.command ?? ""),
            reason: String(w.message ?? w.reason ?? ""),
            suggestion: typeof w.suggestion === "string" ? w.suggestion : undefined,
          }))
        : [],
      pythonSkeleton: String(raw.pythonSkeleton ?? ""),
      agentPrompt: String(raw.agentPrompt ?? ""),
    }
  },

  async compareStata(
    workspaceId: string,
    payload: { stataRows: StataCompareInputRow[]; pythonRows: StataCompareInputRow[]; tol?: number },
  ): Promise<StataCompareResult> {
    const raw = await postJson<Record<string, any>>(basePath(workspaceId, "/stata-migrate/compare"), payload)
    const summaryRaw = (raw.summary ?? {}) as Record<string, unknown>
    return {
      tol: typeof raw.tol === "number" ? raw.tol : payload.tol,
      summary: {
        green: Number(summaryRaw.green ?? 0),
        yellow: Number(summaryRaw.yellow ?? 0),
        red: Number(summaryRaw.red ?? 0),
        missing: Number(summaryRaw.missing ?? 0),
      },
      rows: Array.isArray(raw.rows)
        ? raw.rows.map((r: Record<string, any>) => ({
            variable: String(r.variable ?? r.name ?? ""),
            stataEstimate: typeof r.stataEstimate === "number" ? r.stataEstimate : null,
            pythonEstimate: typeof r.pythonEstimate === "number" ? r.pythonEstimate : null,
            delta: typeof r.delta === "number" ? r.delta : typeof r.diff === "number" ? r.diff : null,
            status: r.status === "green" || r.status === "yellow" || r.status === "red" ? r.status : "missing",
            note: typeof r.note === "string"
              ? r.note
              : typeof r.seDiff === "number" && Number.isFinite(r.seDiff)
                ? `SE 差 ${r.seDiff.toExponential(2)}`
                : undefined,
          }))
        : [],
    }
  },

  async extractPdfTables(
    workspaceId: string,
    relPath: string,
    source: "inputs" | "source" = "inputs",
  ): Promise<{ ok: true; tables: PdfExtractedTable[] } | { ok: false; code?: string; message: string }> {
    const res = await callJson<{ ok?: boolean; code?: string; message?: string; error?: string; tables?: PdfExtractedTable[] }>(
      basePath(workspaceId, "/pdf-replication/extract"),
      { method: "POST", body: JSON.stringify({ relPath, source }) },
    )
    if (!res.ok || res.data.ok === false) {
      return { ok: false, code: res.data.code, message: res.data.message ?? res.data.error ?? "PDF 抽取失败。" }
    }
    return { ok: true, tables: Array.isArray(res.data.tables) ? res.data.tables : [] }
  },

  async comparePdfTable(
    workspaceId: string,
    targetTable: PdfExtractedTable,
    columnDeliveries: Array<{ columnIndex: number; deliveryId: string }>,
  ): Promise<PdfReplicationComparison> {
    const raw = await postJson<Record<string, any>>(basePath(workspaceId, "/pdf-replication/compare"), {
      targetTable,
      columnDeliveries,
    })
    return {
      title: targetTable.title,
      columns: targetTable.columns,
      rows: Array.isArray(raw.rows)
        ? raw.rows.map((row: Record<string, any>, rIdx: number) => ({
            variable: String(row.variable ?? ""),
            cells: Array.isArray(row.cells)
              ? row.cells.map((c: Record<string, any>, cIdx: number) => {
                  const fallbackTarget = targetTable.rows[rIdx]?.cells[cIdx]?.text
                  const numDelta = typeof c.delta === "number" ? c.delta : typeof c.diff === "number" ? c.diff : null
                  const noteText = typeof c.note === "string" ? c.note : typeof c.reason === "string" ? c.reason : undefined
                  return {
                    status: c.status === "green" || c.status === "yellow" || c.status === "red" ? c.status : "missing",
                    targetText: typeof c.targetText === "string" ? c.targetText : fallbackTarget,
                    actualText: typeof c.actualText === "string" ? c.actualText : typeof c.actualEstimate === "number" ? `${c.actualEstimate.toFixed(3)}${c.actualStars ?? ""}` : undefined,
                    targetEstimate: typeof c.targetEstimate === "number" ? c.targetEstimate : null,
                    actualEstimate: typeof c.actualEstimate === "number" ? c.actualEstimate : null,
                    delta: numDelta,
                    note: noteText,
                  }
                })
              : [],
          }))
        : [],
      nobsDiffs: Array.isArray(raw.nobsDiffs)
        ? raw.nobsDiffs.map((n: Record<string, any>) => ({
            columnIndex: Number(n.columnIndex ?? 0),
            target: n.targetNobs ?? n.target ?? null,
            actual: n.actualNobs ?? n.actual ?? null,
            matched: typeof n.matched === "boolean" ? n.matched : n.matched === null ? null : typeof n.match === "boolean" ? n.match : null,
          }))
        : undefined,
      summary: raw.summary,
      agentPrompt: typeof raw.agentPrompt === "string" ? raw.agentPrompt : undefined,
    }
  },
}
