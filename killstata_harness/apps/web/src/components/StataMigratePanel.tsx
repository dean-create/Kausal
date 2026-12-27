import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, FolderSearch, GitBranch, X } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { tidyPaths } from "../hygiene"

export type StataMigrateEdge = {
  from: string
  to: string
  kind?: "do" | "run" | "include" | string
  line?: number
}

export type StataMigrateWarning = {
  severity: "high" | "medium" | "info"
  file: string
  line: number
  command: string
  reason: string
  suggestion?: string
}

export type StataMigrateAnalysis = {
  fileCount: number
  files?: string[]
  macroCount: number
  dataReadCount: number
  dataWriteCount: number
  hasCycle: boolean
  cyclePaths?: string[][]
  edges: StataMigrateEdge[]
  warnings: StataMigrateWarning[]
  pythonSkeleton: string
  agentPrompt: string
}

export type StataCompareRow = {
  variable: string
  stataEstimate: number | null
  pythonEstimate: number | null
  delta: number | null
  status: "green" | "yellow" | "red" | "missing"
  note?: string
}

export type StataCompareResult = {
  tol?: number
  summary: { green: number; yellow: number; red: number; missing: number }
  rows: StataCompareRow[]
}

export type StataCompareInputRow = {
  name: string
  estimate: number | null
  se?: number | null
}

export type StataPythonResultOption = {
  id: string
  label: string
  rows: StataCompareInputRow[]
}

export type StataMigratePanelProps = {
  sourceLabel?: string
  initialAnalysis?: StataMigrateAnalysis | null
  initialComparison?: StataCompareResult | null
  pythonResultOptions?: StataPythonResultOption[]
  onAnalyze: (relDir?: string) => Promise<StataMigrateAnalysis>
  onCompare?: (payload: { stataRows: StataCompareInputRow[]; pythonRows: StataCompareInputRow[]; tol?: number }) => Promise<StataCompareResult>
  onFillPrompt: (prompt: string) => void
  onClose?: () => void
}

const SEVERITY_META = {
  high: { dot: "bg-danger", text: "text-danger", bg: "bg-danger-soft", label: "高" },
  medium: { dot: "bg-warn", text: "text-warn", bg: "bg-warn-soft", label: "中" },
  info: { dot: "bg-accent", text: "text-accent", bg: "bg-accent-soft", label: "提示" },
} as const

const COMPARE_META = {
  green: { cls: "bg-ok-soft text-ok", label: "一致" },
  yellow: { cls: "bg-warn-soft text-warn", label: "口径差" },
  red: { cls: "bg-danger-soft text-danger", label: "超差" },
  missing: { cls: "bg-sunk text-mute", label: "缺失" },
} as const

function fmtNum(value: number | null | undefined, digits = 6): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—"
  const abs = Math.abs(value)
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e6)) return value.toExponential(2)
  return value.toFixed(digits)
}

function buildFallbackPrompt(analysis: StataMigrateAnalysis, relDir: string): string {
  const scope = relDir ? `子目录 ${relDir}` : "当前项目"
  return `请将${scope}中的 ${analysis.fileCount} 个 Stata .do 脚本按依赖顺序迁移为可复现的 Python 脚本，重点核对 ${analysis.warnings.length} 条口径差异警示，并输出估计结果对照表。`
}

const STATA_NUM_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/

function parseNumToken(raw: string | undefined): number | null {
  if (!raw) return null
  const cleaned = raw.trim().replace(/[−–—]/g, "-").replace(/[,*†‡()]/g, "")
  if (!STATA_NUM_RE.test(cleaned)) return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

/** 解析粘贴的 Stata 系数文本（JSON 数组或 Stata 回归表行 / 空白或逗号分隔行）。 */
export function parseStataCoeffText(raw: string): StataCompareInputRow[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed.flatMap((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return []
          const rec = item as Record<string, unknown>
          const name = String(rec.name ?? rec.variable ?? "").trim()
          const est = typeof rec.estimate === "number" && Number.isFinite(rec.estimate) ? rec.estimate : parseNumToken(String(rec.estimate ?? ""))
          if (!name || est === null) return []
          const se = typeof rec.se === "number" && Number.isFinite(rec.se) ? rec.se : parseNumToken(String(rec.se ?? rec.stdError ?? ""))
          return [{ name, estimate: est, ...(se !== null ? { se } : {}) }]
        })
      }
    } catch { /* 回退到逐行解析 */ }
  }
  const rows: StataCompareInputRow[] = []
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^[-+=|_.\s]+$/.test(line)) continue
    const pipeIdx = line.indexOf("|")
    if (pipeIdx > 0) {
      const name = line.slice(0, pipeIdx).trim()
      const nums = line.slice(pipeIdx + 1).trim().split(/\s+/).map(parseNumToken).filter((n): n is number => n !== null)
      if (name && nums.length > 0) rows.push({ name, estimate: nums[0]!, ...(nums[1] !== undefined ? { se: nums[1] } : {}) })
      continue
    }
    const parts = line.replace(/\s*=\s*/, " ").split(/[\t,]+|\s+/).filter(Boolean)
    if (parts.length < 2) continue
    const est = parseNumToken(parts[1])
    if (est === null) continue
    const se = parseNumToken(parts[2])
    rows.push({ name: parts[0]!, estimate: est, ...(se !== null ? { se } : {}) })
  }
  return rows
}

/** Stata .do 项目扫描、口径差警示、Python 骨架预览与数值对账面板。 */
export function StataMigratePanel({
  sourceLabel,
  initialAnalysis = null,
  initialComparison = null,
  pythonResultOptions = [],
  onAnalyze,
  onCompare,
  onFillPrompt,
  onClose,
}: StataMigratePanelProps) {
  const [relDir, setRelDir] = useState("")
  const [analysis, setAnalysis] = useState<StataMigrateAnalysis | null>(initialAnalysis)
  const [comparison, setComparison] = useState<StataCompareResult | null>(initialComparison)
  const [compareOpen, setCompareOpen] = useState(false)
  const [selectedPyId, setSelectedPyId] = useState(pythonResultOptions[0]?.id ?? "")
  const [stataText, setStataText] = useState("")
  const [tol, setTol] = useState(1e-8)
  const [comparing, setComparing] = useState(false)
  const [compareError, setCompareError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [skeletonOpen, setSkeletonOpen] = useState(false)
  const [copyState, setCopyState] = useState<"idle" | "done" | "fail">("idle")
  const reqSeq = useRef(0)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inputId = useId()

  useEffect(() => {
    setAnalysis(initialAnalysis)
  }, [initialAnalysis])

  useEffect(() => {
    setComparison(initialComparison)
  }, [initialComparison])

  useEffect(() => {
    if (pythonResultOptions.length === 0) {
      if (selectedPyId) setSelectedPyId("")
    } else if (!pythonResultOptions.some((o) => o.id === selectedPyId)) {
      setSelectedPyId(pythonResultOptions[0]!.id)
    }
  }, [pythonResultOptions, selectedPyId])

  useEffect(() => {
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current)
    }
  }, [])

  const runAnalyze = async () => {
    const seq = ++reqSeq.current
    setBusy(true)
    setError(null)
    try {
      const trimmed = relDir.trim()
      const next = await onAnalyze(trimmed || undefined)
      if (seq !== reqSeq.current) return
      setAnalysis(next)
      setSkeletonOpen(false)
    } catch (err) {
      if (seq !== reqSeq.current) return
      setError(tidyPaths(err instanceof Error ? err.message : String(err)))
    } finally {
      if (seq === reqSeq.current) setBusy(false)
    }
  }

  const copySkeleton = async (code: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("unavailable")
      await navigator.clipboard.writeText(code)
      setCopyState("done")
    } catch {
      setCopyState("fail")
    }
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopyState("idle"), 1800)
  }

  const handleFill = () => {
    if (!analysis || analysis.fileCount === 0) return
    const prompt = analysis.agentPrompt.trim() || buildFallbackPrompt(analysis, relDir.trim())
    onFillPrompt(prompt)
  }

  const runCompare = async () => {
    if (!onCompare || comparing) return
    const pyOpt = pythonResultOptions.find((o) => o.id === selectedPyId)
    const stataRows = parseStataCoeffText(stataText)
    if (!pyOpt || pyOpt.rows.length === 0) {
      setCompareError("请先选择一个已保存的 Python 模型结果。")
      return
    }
    if (stataRows.length === 0) {
      setCompareError("请输入至少一行 Stata 系数或合法 JSON 数组。")
      return
    }
    setComparing(true)
    setCompareError(null)
    try {
      const next = await onCompare({ stataRows, pythonRows: pyOpt.rows, tol })
      setComparison(next)
    } catch (err) {
      setCompareError(tidyPaths(err instanceof Error ? err.message : String(err)))
    } finally {
      setComparing(false)
    }
  }

  const skeletonText = analysis ? tidyPaths(analysis.pythonSkeleton) : ""
  const skeletonLines = skeletonText ? skeletonText.split(/\r?\n/).length : 0

  return (
    <section aria-label="Stata 项目迁移" className="min-w-0 space-y-3 rounded-2xl border border-line bg-card p-4 shadow-card">
      <header className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold text-ink">Stata 项目迁移</h2>
          {sourceLabel ? <span className="truncate text-xs text-mute">{tidyPaths(sourceLabel)}</span> : null}
        </div>
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭迁移面板"
            className="shrink-0 rounded-lg p-1 text-mute hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        ) : null}
      </header>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void runAnalyze()
        }}
        className="flex min-w-0 flex-wrap items-center gap-2"
      >
        <label htmlFor={inputId} className="sr-only">可选子目录</label>
        <input
          id={inputId}
          type="text"
          value={relDir}
          onChange={(e) => setRelDir(e.target.value)}
          placeholder="可选子目录（留空扫描全部）"
          maxLength={240}
          className="min-w-0 flex-1 basis-44 rounded-xl border border-line bg-bg px-3 py-1.5 text-[13px] text-ink placeholder:text-mute focus:border-accent"
        />
        <button
          type="submit"
          disabled={busy}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-accent px-3 py-1.5 text-[13px] font-medium text-accent-ink hover:opacity-95 disabled:opacity-50"
        >
          <FolderSearch className="size-3.5" aria-hidden="true" />
          {busy ? "扫描中…" : "扫描 .do 项目"}
        </button>
      </form>

      {error ? (
        <p role="alert" className="rounded-xl border border-danger/25 bg-danger-soft px-3 py-2 text-xs text-danger [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : null}

      {analysis ? (
        <div className="min-w-0 space-y-3">
          {/* ① 文件与依赖摘要 */}
          <div className="space-y-2 rounded-xl border border-line bg-sunk p-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-soft">文件与依赖摘要</h3>
              {analysis.hasCycle ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-warn-soft px-2 py-0.5 text-[11px] font-medium text-warn">
                  <AlertTriangle className="size-3" aria-hidden="true" />
                  存在循环引用
                </span>
              ) : null}
            </div>
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                { label: ".do 文件", value: analysis.fileCount },
                { label: "宏定义", value: analysis.macroCount },
                { label: "读取数据", value: analysis.dataReadCount },
                { label: "写出数据", value: analysis.dataWriteCount },
              ].map((item) => (
                <div key={item.label} className="min-w-0 rounded-lg border border-line bg-card px-2.5 py-1.5">
                  <dt className="text-[11px] text-mute">{item.label}</dt>
                  <dd className="num font-mono text-sm font-semibold text-ink">{item.value}</dd>
                </div>
              ))}
            </dl>
            {analysis.hasCycle && analysis.cyclePaths?.length ? (
              <ul className="space-y-1 text-xs text-warn">
                {analysis.cyclePaths.map((cycle, idx) => (
                  <li key={idx} className="break-all font-mono">
                    {cycle.map(tidyPaths).join(" → ")}
                  </li>
                ))}
              </ul>
            ) : null}
            {analysis.edges.length > 0 ? (
              <ul aria-label="脚本依赖边" className="thin-scroll max-h-32 space-y-1 overflow-y-auto border-t border-line pt-2 text-xs">
                {analysis.edges.map((edge, idx) => (
                  <li key={`${edge.from}-${edge.to}-${edge.line ?? idx}`} className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-soft">
                    <GitBranch className="size-3 shrink-0 text-mute" aria-hidden="true" />
                    <span className="break-all text-ink">{tidyPaths(edge.from)}</span>
                    {edge.line !== undefined ? <span className="num text-mute">:{edge.line}</span> : null}
                    <span className="text-mute">→</span>
                    <span className="break-all text-ink">{tidyPaths(edge.to)}</span>
                    {edge.kind ? <span className="rounded bg-card px-1.5 py-0.5 text-[10px] text-mute">{edge.kind}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {/* ② Stata 18 口径差警示 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-soft">Stata 18 口径差警示</h3>
              <span className="num text-xs text-mute">{analysis.warnings.length} 条</span>
            </div>
            {analysis.warnings.length === 0 ? (
              <p className="rounded-xl border border-line bg-sunk px-3 py-2 text-xs text-mute">
                {analysis.fileCount === 0 ? "未找到 .do 文件。" : "未发现已知口径差异。"}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {analysis.warnings.map((w, idx) => {
                  const meta = SEVERITY_META[w.severity] ?? SEVERITY_META.info
                  return (
                    <li key={`${w.file}-${w.line}-${w.command}-${idx}`} className="min-w-0 rounded-xl border border-line bg-bg px-3 py-2 text-xs">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className={`size-2 shrink-0 rounded-full ${meta.dot}`} aria-hidden="true" />
                        <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${meta.bg} ${meta.text}`}>{meta.label}</span>
                        <span className="num break-all font-mono text-mute">{`${tidyPaths(w.file)}:${w.line}`}</span>
                        <code className="rounded border border-line bg-sunk px-1.5 py-0.5 font-mono text-[11px] text-ink">{w.command}</code>
                      </div>
                      <p className="mt-1 leading-relaxed text-ink [overflow-wrap:anywhere]">{tidyPaths(w.reason)}</p>
                      {w.suggestion ? (
                        <p className="mt-0.5 leading-relaxed text-soft [overflow-wrap:anywhere]">{tidyPaths(w.suggestion)}</p>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {/* ③ Python 骨架预览与填入任务 */}
          <div className="rounded-xl border border-line bg-sunk">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2">
              <button
                type="button"
                aria-expanded={skeletonOpen}
                onClick={() => setSkeletonOpen((v) => !v)}
                className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-ink hover:text-accent"
              >
                {skeletonOpen ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
                <span>Python 骨架预览</span>
                {skeletonLines > 15 ? <span className="num text-mute">共 {skeletonLines} 行</span> : null}
              </button>
              {skeletonText ? (
                <button
                  type="button"
                  onClick={() => void copySkeleton(skeletonText)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line bg-card px-2 py-1 text-[11px] text-soft hover:bg-hover hover:text-ink"
                >
                  {copyState === "done" ? <Check className="size-3 text-ok" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                  {copyState === "done" ? "已复制" : copyState === "fail" ? "复制失败" : "复制"}
                </button>
              ) : null}
            </div>
            {skeletonOpen ? (
              <pre
                tabIndex={0}
                aria-label="Python 迁移骨架代码"
                className="thin-scroll max-h-64 overflow-auto border-t border-line px-3 py-2.5 font-mono text-xs leading-relaxed text-ink"
              >
                {skeletonText || "# 暂无可生成骨架"}
              </pre>
            ) : null}
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              disabled={analysis.fileCount === 0}
              onClick={handleFill}
              className="rounded-xl bg-accent px-3.5 py-1.5 text-[13px] font-medium text-accent-ink hover:opacity-95 disabled:opacity-45"
            >
              填入迁移任务
            </button>
          </div>
        </div>
      ) : null}

      {onCompare ? (
        <div className="rounded-xl border border-line bg-sunk/60">
          <button
            type="button"
            aria-expanded={compareOpen}
            onClick={() => setCompareOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-ink hover:text-accent"
          >
            <span className="inline-flex items-center gap-1.5">
              {compareOpen ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
              <span>数值对账</span>
            </span>
            <span className="text-[11px] text-mute">{compareOpen ? "收起" : "粘贴 Stata 系数比对"}</span>
          </button>
          {compareOpen ? (
            <div className="space-y-2 border-t border-line p-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Python 对比结果"
                  value={selectedPyId}
                  onChange={(e) => setSelectedPyId(e.target.value)}
                  disabled={pythonResultOptions.length === 0 || comparing}
                  className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-card px-2 text-xs text-ink disabled:opacity-55"
                >
                  {pythonResultOptions.length === 0 ? (
                    <option value="">暂无已保存的 Python 模型结果</option>
                  ) : (
                    pythonResultOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>{opt.label}</option>
                    ))
                  )}
                </select>
                <select
                  aria-label="对账容差"
                  value={String(tol)}
                  onChange={(e) => setTol(Number(e.target.value))}
                  disabled={comparing}
                  className="h-8 shrink-0 rounded-lg border border-line bg-card px-2 font-mono text-xs text-ink"
                >
                  <option value="1e-8">1e-8</option>
                  <option value="1e-6">1e-6</option>
                  <option value="1e-4">1e-4</option>
                </select>
              </div>
              <textarea
                aria-label="Stata 系数输入"
                rows={3}
                value={stataText}
                onChange={(e) => { setStataText(e.target.value); setCompareError(null) }}
                placeholder={"粘贴 Stata 回归行或 JSON，例如：\ntreat | .4213  .0512"}
                className="w-full rounded-lg border border-line bg-card p-2 font-mono text-xs text-ink placeholder:font-sans placeholder:text-mute focus:border-accent"
              />
              {compareError ? <p role="alert" className="text-xs text-danger">{compareError}</p> : null}
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={comparing || !selectedPyId || !stataText.trim()}
                  onClick={() => void runCompare()}
                  className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:opacity-95 disabled:opacity-45"
                >
                  {comparing ? "比对中…" : "开始对账"}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {comparison ? (
        <div className="min-w-0 space-y-2 border-t border-line pt-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-soft">
              数值对账{comparison.tol !== undefined ? `（容差 ${comparison.tol.toExponential(0)}）` : ""}
            </h3>
            <div className="num flex flex-wrap gap-1.5 text-[11px]">
              <span className="rounded-full bg-ok-soft px-2 py-0.5 text-ok">一致 {comparison.summary.green}</span>
              <span className="rounded-full bg-warn-soft px-2 py-0.5 text-warn">口径差 {comparison.summary.yellow}</span>
              <span className="rounded-full bg-danger-soft px-2 py-0.5 text-danger">超差 {comparison.summary.red}</span>
              <span className="rounded-full bg-sunk px-2 py-0.5 text-mute">缺失 {comparison.summary.missing}</span>
            </div>
          </div>
          <div className="thin-scroll overflow-x-auto">
            <table className="ks-three-line min-w-[360px]">
              <thead>
                <tr>
                  <th className="text-left">变量</th>
                  <th className="text-right">Stata</th>
                  <th className="text-right">Python</th>
                  <th className="text-right">差值</th>
                  <th className="text-center">状态</th>
                </tr>
              </thead>
              <tbody>
                {comparison.rows.map((row) => {
                  const meta = COMPARE_META[row.status] ?? COMPARE_META.missing
                  return (
                    <tr key={row.variable}>
                      <td className="font-mono text-ink">{row.variable}</td>
                      <td className="num text-right font-mono text-ink">{fmtNum(row.stataEstimate)}</td>
                      <td className="num text-right font-mono text-ink">{fmtNum(row.pythonEstimate)}</td>
                      <td className="num text-right font-mono text-soft">{fmtNum(row.delta)}</td>
                      <td className="text-center">
                        <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-medium ${meta.cls}`} title={row.note}>
                          {meta.label}
                        </span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </section>
  )
}
