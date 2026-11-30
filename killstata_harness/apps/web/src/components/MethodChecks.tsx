import { useEffect, useRef, useState } from "react"
import type { MethodCheckRecord, MethodChecksResponse, MethodPackageQualification, MethodPackageSummary } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"

const SELF = { not_run: "自检未运行", passed: "包内自检通过", failed: "包内自检失败", stale: "包内自检已失效", unavailable: "包内自检不可用" }
const INDEPENDENT = { unverified: "尚未独立核验", passed: "包外合成核验通过", failed: "包外合成核验不匹配", stale: "独立资格已失效", unavailable: "独立核验未完成" }
const CASES = { bounded: "有界区间", two_rays: "双尾区间", all_real: "全实数" }
const OUTCOME = { passed: "脚本正常结束", failed: "脚本执行失败", cancelled: "已取消", timed_out: "已超时", unavailable: "检查不可用" }
const REASON = { script_completed: "脚本正常结束", script_failed: "脚本执行失败", comparison_matched: "三组参考均匹配", comparison_mismatched: "至少一组参考不匹配", cancelled: "已取消", timed_out: "已超时", dependencies_unavailable: "依赖不可用", source_changed: "来源已变化", execution_unavailable: "执行不可用", cleanup_unconfirmed: "清理未确认" }
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const text = (v: unknown): v is string => typeof v === "string"
const fields = (v: unknown, names: string) => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(" ") === names.split(" ").sort().join(" ")
function need(value: unknown): asserts value { if (!value) throw Error("自检记录归属或格式不一致，请重新读取。") }
function qualification(q: MethodPackageQualification) { need(fields(q, "candidate selfCheck independent") && q.candidate === true && Object.hasOwn(SELF, q.selfCheck) && Object.hasOwn(INDEPENDENT, q.independent)); return q }
function acceptRecord(r: MethodCheckRecord, workspaceId: string, packageId: string, contentHash: string) {
  const independent = r?.kind === "independent"
  need(fields(r, "schema version checkId workspaceId packageId contentHash kind outcome reasonCode exitCode startedAt completedAt checkerSHA256 environment" + (independent ? " suite" : ""))
    && r.schema === "killstata_method_check" && r.version === 1 && uuid(r.checkId) && r.workspaceId === workspaceId && r.packageId === packageId && r.contentHash === contentHash && (independent || r.kind === "self_check")
    && Object.hasOwn(OUTCOME, r.outcome) && Object.hasOwn(REASON, r.reasonCode) && (r.exitCode === null || Number.isSafeInteger(r.exitCode))
    && count(r.startedAt) && count(r.completedAt) && r.completedAt >= r.startedAt && r.completedAt <= 8.64e15 && hash(r.checkerSHA256))
  const e = r.environment
  need(e === null || fields(e, "fingerprint pythonVersion dependencies") && hash(e.fingerprint) && text(e.pythonVersion) && e.pythonVersion.length > 0 && e.pythonVersion.length <= 200
    && Array.isArray(e.dependencies) && e.dependencies.length <= 1000 && e.dependencies.every(d => fields(d, "name declared actual") && text(d.name) && !!d.name && text(d.declared) && !!d.declared && (d.actual === null || text(d.actual)))
    && new Set(e.dependencies.map(d => d.name)).size === e.dependencies.length)
  if (r.kind === "independent") {
    const result = r.suite, names = Object.keys(CASES)
    need(fields(result, "id version cases") && result.id === "ar-f-synthetic" && result.version === "1" && Array.isArray(result.cases) && result.cases.length <= names.length
      && result.cases.every((c, i) => fields(c, "id status") && c.id === names[i] && (c.status === "matched" || c.status === "mismatched")))
    if (r.outcome === "passed" || r.outcome === "failed") {
      need(result.cases.length === names.length && (r.outcome === "passed") === result.cases.every(c => c.status === "matched") && r.exitCode === 0
        && e !== null && e.dependencies.every(d => d.actual === d.declared) && r.reasonCode === (r.outcome === "passed" ? "comparison_matched" : "comparison_mismatched"))
    } else need(r.reasonCode !== "comparison_matched" && r.reasonCode !== "comparison_mismatched")
  } else if (r.outcome === "passed") need(r.reasonCode === "script_completed" && r.exitCode === 0 && e !== null && e.dependencies.every(d => d.actual === d.declared))
  else if (r.outcome === "failed") need(r.reasonCode === "script_failed" && r.exitCode !== null && r.exitCode !== 0)
  else need(r.reasonCode !== "script_completed" && r.reasonCode !== "script_failed")
  return r
}
function acceptResponse(v: MethodChecksResponse, workspaceId: string, packageId: string, contentHash: string) {
  const hasIndependent = Boolean(v && Object.hasOwn(v, "independentAvailable"))
  need(fields(v, "schema version workspaceId packageId contentHash qualification records" + (hasIndependent ? " independentAvailable" : "")) && v.schema === "killstata_method_checks_response" && v.version === 1
    && (!hasIndependent || typeof v.independentAvailable === "boolean")
    && v.workspaceId === workspaceId && v.packageId === packageId && v.contentHash === contentHash && Array.isArray(v.records) && v.records.length <= 200)
  qualification(v.qualification); for (const r of v.records) acceptRecord(r, workspaceId, packageId, contentHash)
  need(v.qualification.independent !== "passed" || v.independentAvailable === true)
  need(new Set(v.records.map(r => r.checkId)).size === v.records.length); return v
}
function acceptPackages(values: MethodPackageSummary[]) {
  need(Array.isArray(values) && values.length <= 200 && values.every(p => p && uuid(p.packageId) && count(p.revision) && p.revision > 0 && hash(p.contentHash) && text(p.name) && text(p.description) && Array.isArray(p.tags) && p.tags.length <= 1000 && p.tags.every(text) && qualification(p.qualification)))
  need(new Set(values.map(p => p.packageId)).size === values.length); return values
}

type Props = { workspaceId: string; packageId: string; contentHash: string; onChecked?: (packages: MethodPackageSummary[]) => void }
/** 当前资格只取后端投影；历史正常退出不能晋升独立核验或已失效资格。 */
export function MethodChecks({ workspaceId, packageId, contentHash, onChecked }: Props) {
  const demo = isDemoReadOnly(), [refresh, setRefresh] = useState(0), scope = JSON.stringify([workspaceId, packageId, contentHash, demo, refresh])
  const [value, setValue] = useState<{ scope: string; response: MethodChecksResponse }>(), [loading, setLoading] = useState(true), [busy, setBusy] = useState<MethodCheckRecord["kind"] | null>(null)
  const [error, setError] = useState<string>(), [notice, setNotice] = useState<string>()
  const reading = useRef<AbortController | null>(null), mutation = useRef<AbortController | null>(null), mounted = useRef(true)
  const shown = value?.scope === scope ? value.response : undefined
  const current = useRef({ scope, ready: false, onChecked }); current.current = { scope, ready: !!shown && !loading && !busy, onChecked }
  const valid = (request?: AbortController) => mounted.current && current.current.scope === scope && !isDemoReadOnly() && !request?.signal.aborted
  const abortAll = () => { reading.current?.abort(); mutation.current?.abort() }
  useEffect(() => {
    mounted.current = true; abortAll(); mutation.current = null; setValue(undefined); setError(undefined); setNotice(undefined); setBusy(null); setLoading(!demo)
    const request = new AbortController(); reading.current = request
    if (!demo) {
      if (!uuid(workspaceId) || !uuid(packageId) || !hash(contentHash)) { setError("自检记录归属或格式不一致，请重新读取。"); setLoading(false) }
      else Promise.all([api.methodChecks(workspaceId, packageId, contentHash, request.signal), refresh ? api.methodPackages(request.signal) : null]).then(([raw, packages]) => {
        if (!valid(request)) return
        const response = acceptResponse(raw, workspaceId, packageId, contentHash), catalog = packages === null ? null : acceptPackages(packages)
        setValue({ scope, response }); if (catalog) current.current.onChecked?.(catalog)
      }).catch(() => { if (valid(request)) setError("自检记录归属或格式不一致，或暂时无法读取，请刷新确认。") }).finally(() => { if (valid(request)) setLoading(false) })
    }
    return () => { mounted.current = false; current.current.ready = false; abortAll() }
  }, [scope])
  const run = async (kind: MethodCheckRecord["kind"]) => {
    if (!valid() || !current.current.ready || mutation.current || kind === "independent" && !shown?.independentAvailable) return
    const request = new AbortController(); mutation.current = request; reading.current?.abort(); current.current.ready = false
    setBusy(kind); setValue(undefined); setError(undefined); setNotice(undefined)
    let rejectedRecord = false
    try {
      try {
        const result = await api.createMethodCheck(workspaceId, packageId, contentHash, { kind }, request.signal)
        if (!valid(request)) return
        try { need(result.kind === kind); acceptRecord(result, workspaceId, packageId, contentHash) }
        catch { rejectedRecord = true; setError("自检记录归属或格式不一致，请刷新确认后端记录。") }
      } catch { if (!valid(request)) return; setError(kind === "independent" ? "独立核验未完成，请查看后端尝试记录。" : "自检请求未完成，请查看后端尝试记录。") }
      const [raw, packages] = await Promise.all([api.methodChecks(workspaceId, packageId, contentHash, request.signal), api.methodPackages(request.signal)])
      if (!valid(request)) return
      const response = acceptResponse(raw, workspaceId, packageId, contentHash), catalog = acceptPackages(packages)
      if (!rejectedRecord) { setValue({ scope, response }); setNotice("当前资格与历史尝试已重新读取。"); current.current.onChecked?.(catalog) }
    } catch { if (valid(request)) { setValue(undefined); setError("自检记录归属或格式不一致，无法确认当前资格，请刷新。") } }
    finally { if (valid(request)) setBusy(null); if (mutation.current === request) mutation.current = null }
  }
  const cancel = () => {
    if (!valid() || !mutation.current) return
    abortAll(); mutation.current = null; current.current.ready = false; setBusy(null); setValue(undefined); setError(undefined); setNotice(busy === "independent" ? "已取消独立核验，请刷新查看尝试记录。" : "已取消自检；请刷新查看后端尝试记录。")
  }
  const reload = () => { if (!valid() || mutation.current) return; abortAll(); current.current.scope = ""; current.current.ready = false; setRefresh(v => v + 1) }
  if (demo) return <p className="text-xs text-mute">录制演示仅供查看；退出后可运行包内自检。</p>
  const records = [...(shown?.records ?? [])].sort((a, b) => b.completedAt - a.completedAt || a.checkId.localeCompare(b.checkId)).slice(0, 20)
  return <section aria-label="方法自检" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5 text-xs leading-relaxed">
    <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-medium">方法检查</h4><button type="button" aria-label="刷新自检记录" disabled={!!busy} onClick={reload} className="rounded px-2 py-1 text-soft hover:bg-hover disabled:opacity-50">刷新自检记录</button></div>
    <p className="text-mute">自检通过仅表示包内脚本正常结束，不代表方法正确。包外合成核验另用新生成的数值对照。</p>
    {shown ? <p aria-label="当前自检资格" className="break-words text-soft">当前资格：实验候选 · {SELF[shown.qualification.selfCheck]} · {INDEPENDENT[shown.qualification.independent]}</p> : null}
    {loading ? <p role="status" className="text-mute">正在读取自检资格与记录…</p> : null}
    {busy ? <p role="status" className="text-soft">{busy === "independent" ? "正在用新合成数据核验…" : "正在运行包内自检…"}</p> : null}
    {notice ? <p role="status" className="break-words text-soft">{notice}</p> : null}{error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
    <div className="flex flex-wrap gap-2">
      <button type="button" aria-label="运行包内自检" disabled={!shown || loading || !!busy} onClick={() => void run("self_check")} className="rounded border border-line px-2 py-1 hover:bg-hover disabled:opacity-50">运行包内自检</button>
      {shown?.independentAvailable ? <button type="button" aria-label="运行独立核验" disabled={loading || !!busy} onClick={() => void run("independent")} className="rounded border border-line px-2 py-1 hover:bg-hover disabled:opacity-50">运行独立核验</button> : null}
      {busy ? <button type="button" aria-label={busy === "independent" ? "取消独立核验" : "取消自检"} onClick={cancel} className="rounded border border-line px-2 py-1 text-soft hover:bg-hover">{busy === "independent" ? "取消独立核验" : "取消自检"}</button> : null}
    </div>
    {shown ? <div><p className="text-mute">历史尝试：共 {shown.records.length} 次，显示最近 {records.length} 次。</p><ol aria-label="自检历史，可滚动" tabIndex={0} className="max-h-60 min-w-0 space-y-2 overflow-y-auto rounded">
      {records.map(r => <li key={r.checkId} className="min-w-0 rounded border border-line p-2">
        <p className="text-soft">{r.kind === "independent" ? `独立核验 · ${REASON[r.reasonCode]}` : `历史尝试 · ${OUTCOME[r.outcome]}`}</p>
        <p className="break-words text-mute">{new Date(r.completedAt).toLocaleString()} · {REASON[r.reasonCode]} · {r.exitCode === null ? "退出码未知" : `退出码 ${r.exitCode}`}</p>
        {r.kind === "independent" ? <p className="break-words text-mute">{r.suite.cases.map(c => `${CASES[c.id]}${c.status === "matched" ? "匹配" : "不匹配"}`).join(" · ")}</p> : null}
      </li>)}
      {!records.length ? <li className="text-mute">当前工作区尚无此版本的自检尝试。</li> : null}
    </ol></div> : null}
  </section>
}
