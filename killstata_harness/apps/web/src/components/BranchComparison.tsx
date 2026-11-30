import { useEffect, useRef, useState } from "react"
import type { ResearchBranchCandidate, ResearchBranchComparison, ResearchBranchComparisonRequest, ResearchBranchOrigin, ResearchBranchSource } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { tidyPaths } from "../hygiene"

type Expected = { branchId: string; workspaceId: string; threadId: string; parent: ResearchBranchSource; request: ResearchBranchComparisonRequest }
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const count = (v: unknown): v is number => finite(v) && Number.isSafeInteger(v) && v >= 0
const optional = (v: unknown) => v === null || finite(v)
function need(value: unknown): asserts value { if (!value) throw Error("比较结果的归属或内容不一致，请重新读取。") }
export function acceptBranchComparison(value: ResearchBranchComparison, expected: Expected) {
  need(value && value.schema === "killstata_branch_comparison" && value.version === 1 && value.branchId === expected.branchId && value.basisSHA256 === expected.request.expectedBasisSHA256
    && value.parent && Object.entries(expected.parent).every(([field, v]) => value.parent[field as keyof ResearchBranchSource] === v)
    && value.childScope?.workspaceId === expected.workspaceId && value.childScope.threadId === expected.threadId
    && value.selection?.runId === expected.request.runId && value.selection.expectedResultSHA256 === expected.request.expectedResultSHA256)
  if (value.status === "incomplete") { need(value.child === null && value.comparison === null && typeof value.message === "string"); return value }
  need(value.status === "completed" && value.message === null && value.child?.workspaceId === expected.workspaceId && value.child.threadId === expected.threadId
    && value.child.runId === expected.request.runId && value.child.resultSHA256 === expected.request.expectedResultSHA256)
  const c = value.comparison, s = c?.sample
  need(c && s && ["matched", "changed", "not_comparable"].includes(s.status) && [s.parentPhysical, s.childPhysical, s.parentNobs, s.childNobs].every(count)
    && (s.reason === null || typeof s.reason === "string") && [s.intersection, s.parentOnly, s.childOnly].every(v => v === null || count(v)) && (s.sameOrder === null || typeof s.sameOrder === "boolean"))
  if (s.status === "not_comparable") need(s.intersection === null && s.parentOnly === null && s.childOnly === null && s.sameOrder === null)
  else need(s.intersection !== null && s.parentOnly !== null && s.childOnly !== null && s.intersection + s.parentOnly === s.parentPhysical && s.intersection + s.childOnly === s.childPhysical)
  need(Array.isArray(c.changes) && c.changes.every(row => row && [row.field, row.parent, row.child].every(v => typeof v === "string"))
    && Array.isArray(c.coefficients) && c.coefficients.every(row => row && typeof row.name === "string" && optional(row.estimateDelta) && [row.parent, row.child].every(side => side === null || !!side && finite(side.estimate) && [side.standardError, side.ciLow, side.ciHigh].every(optional)))
    && c.inference && typeof c.inference.comparable === "boolean" && Array.isArray(c.inference.reasons) && c.inference.reasons.every(reason => typeof reason === "string"))
  return value
}
const fieldNames: Record<string, string> = { dependent: "被解释变量", explanatory: "核心解释变量", controls: "控制变量", sample: "样本说明", fixedEffects: "固定效应", clusterBy: "聚类", inference: "推断说明", identification: "识别说明", execution: "处理与估计参数", codeSHA256: "执行代码版本" }
const number = (value: number | null) => value === null ? "未知" : Number(value.toPrecision(8)).toString()
export function BranchComparisonView({ value }: { value: ResearchBranchComparison }) {
  if (value.status === "incomplete" || !value.comparison) return <p role="status" className="break-words text-mute">{tidyPaths(value.message ?? "尚无可比较的成功运行。")}</p>
  const c = value.comparison, s = c.sample
  const coefficient = (side: typeof c.coefficients[number]["parent"]) => side === null ? "此模型无该项" : `${number(side.estimate)} · SE ${number(side.standardError)} · CI [${number(side.ciLow)}, ${number(side.ciHigh)}]`
  return <article aria-label="与原研究的比较结果" className="min-w-0 space-y-3 rounded border border-line p-2">
    <h5 className="font-medium">与原研究比较</h5>
    <p>原运行：{s.parentPhysical} 行 / N {s.parentNobs}；本次：{s.childPhysical} 行 / N {s.childNobs}</p>
    {s.status === "not_comparable" ? <p className="text-warn">样本无法对齐：{tidyPaths(s.reason ?? "来源身份不足。")}</p> : <p>共同样本 {s.intersection} 行；各自独有：原运行 {s.parentOnly} 行，本次 {s.childOnly} 行。{s.sameOrder === false ? "行顺序有变化。" : ""}</p>}
    <section className="min-w-0 space-y-1"><h6 className="font-medium">设定变化</h6>{c.changes.length ? c.changes.map(row => <details key={row.field} className="min-w-0 rounded border border-line p-1.5"><summary className="cursor-pointer">{fieldNames[row.field] ?? row.field}</summary><p className="whitespace-pre-wrap [overflow-wrap:anywhere]">原：{tidyPaths(row.parent)}</p><p className="whitespace-pre-wrap [overflow-wrap:anywhere]">本次：{tidyPaths(row.child)}</p></details>) : <p className="text-mute">已记录的完整设定相同。</p>}</section>
    <div role="region" aria-label="系数比较表，可横向滚动" tabIndex={0} className="min-w-0 max-w-full overflow-x-auto rounded border border-line"><table className="w-full min-w-[34rem] border-collapse text-left"><caption className="p-1.5 text-left font-medium">系数与区间</caption><thead><tr>{["变量", "原运行", "本次", "系数变化"].map(label => <th key={label} scope="col" className="border-b border-line p-1.5 font-medium">{label}</th>)}</tr></thead><tbody>{c.coefficients.map(row => <tr key={row.name}><th scope="row" className="border-b border-line p-1.5 font-medium [overflow-wrap:anywhere]">{tidyPaths(row.name)}</th><td className="border-b border-line p-1.5">{coefficient(row.parent)}</td><td className="border-b border-line p-1.5">{coefficient(row.child)}</td><td className="border-b border-line p-1.5">{number(row.estimateDelta)}</td></tr>)}</tbody></table></div>
    <p className="text-mute">{c.inference.comparable ? "已记录的样本、模型与推断口径一致。" : "推断口径不能直接比较。"}这份比较不判断因果识别或研究结论是否成立。</p>
    {c.inference.reasons.length ? <ul className="list-disc space-y-1 pl-4 text-warn">{c.inference.reasons.map((reason, i) => <li key={i}>{tidyPaths(reason)}</li>)}</ul> : null}
  </article>
}
type Props = { workspaceId: string; threadId: string; origin: ResearchBranchOrigin; runs: ResearchBranchCandidate[] }
export function BranchComparison({ workspaceId, threadId, origin, runs }: Props) {
  const scope = JSON.stringify([workspaceId, threadId, origin.record.branchId, origin.record.basisSHA256]), [chosen, setChosen] = useState("")
  const keyOf = (run: ResearchBranchCandidate) => `${run.runId}:${run.resultSHA256}`, selected = runs.find(run => keyOf(run) === chosen), selection = selected ? keyOf(selected) : ""
  const current = useRef({ scope, selection }); current.current = { scope, selection }
  const request = useRef<AbortController | null>(null), [loading, setLoading] = useState(false), [error, setError] = useState<string>()
  const [result, setResult] = useState<{ scope: string; selection: string; value: ResearchBranchComparison }>()
  useEffect(() => { request.current?.abort(); setLoading(false); setError(undefined); return () => request.current?.abort() }, [scope, selection])
  const compare = async () => {
    if (!selected || isDemoReadOnly() || current.current.scope !== scope || current.current.selection !== selection) return
    const controller = new AbortController(); request.current?.abort(); request.current = controller; setLoading(true); setError(undefined); setResult(undefined)
    const valid = () => !controller.signal.aborted && current.current.scope === scope && current.current.selection === selection && !isDemoReadOnly()
    const query = { expectedBasisSHA256: origin.record.basisSHA256, runId: selected.runId, expectedResultSHA256: selected.resultSHA256 }
    try {
      const value = await api.branchComparison(workspaceId, threadId, query, controller.signal)
      if (valid()) setResult({ scope, selection, value: acceptBranchComparison(value, { workspaceId, threadId, branchId: origin.record.branchId, parent: origin.record.source, request: query }) })
    } catch (failure) { if (valid()) setError(failure instanceof Error ? failure.message : "比较暂不可用。") }
    finally { if (valid()) setLoading(false) }
  }
  const shown = result?.scope === scope && result.selection === selection ? result.value : undefined
  if (origin.record.child.threadId !== threadId) return <p className="text-mute">请选择创建分支时的研究进行比较。</p>
  return <section aria-label="选择分支运行进行比较" className="min-w-0 space-y-2">
    <label className="block min-w-0">对比运行与结果版本<select aria-label="对比运行与结果版本" value={selection} onChange={event => { request.current?.abort(); current.current.selection = event.target.value; setChosen(event.target.value); setResult(undefined) }} className="mt-1 w-full min-w-0 max-w-full rounded border border-line bg-card px-1 py-1"><option value="">请选择本分支的已完成运行</option>{runs.map(run => <option key={keyOf(run)} value={keyOf(run)}>{run.dependent} · N {run.nobs} · {run.runId.slice(0, 8)} · SHA {run.resultSHA256.slice(0, 12)}</option>)}</select></label>
    {!runs.length ? <p className="text-mute">尚无已完成运行；未执行或失败的研究不会被当成可比较结果。</p> : null}
    <button type="button" aria-label="比较此运行" disabled={!selected || loading} onClick={compare} className="rounded border border-line px-2 py-1 hover:bg-hover disabled:opacity-50">{loading ? "正在比较…" : "比较此运行"}</button>
    {error ? <p role="alert" className="break-words text-danger">{tidyPaths(error)}</p> : null}{shown ? <BranchComparisonView value={shown} /> : null}
  </section>
}
