import { AlertTriangle, CircleAlert, ShieldAlert } from "lucide-react"
import { useEffect, useState } from "react"
import type { DataQualityGateCheckCode, DataQualityGateStatus, DataQualityGateSummary, PendingValidator } from "../../../../packages/contract/src"
import { isDemoReadOnly } from "../api"
import { tidyPaths } from "../hygiene"
import { openCanvas, useStore, type CanvasTab } from "../store"

const CHECK_LABELS: Record<DataQualityGateCheckCode, string> = {
  non_zero_sample: "非空有效样本",
  model_columns_valid: "模型变量有效性",
  key_uniqueness: "主键唯一性",
  excessive_sample_loss: "样本流失比例",
}

const GATE_STATUS_STYLE: Record<DataQualityGateStatus, { label: string; cls: string }> = {
  blocked: { label: "质量门禁已阻断", cls: "bg-danger-soft text-danger" },
  warning: { label: "质量门禁待关注", cls: "bg-warn-soft text-warn" },
  passed: { label: "质量门禁已通过", cls: "bg-ok-soft text-ok" },
}

const formatPercent = (fraction: number) => `${Number((Math.max(0, fraction) * 100).toFixed(1))}%`

function gateIssueMessages(gate: DataQualityGateSummary): string[] {
  const listed = [...gate.blockers, ...gate.warnings]
  if (listed.length > 0) return listed.map((item) => tidyPaths(item))
  return gate.checks.filter((check) => check.status !== "passed").map((check) => tidyPaths(check.message))
}

const HIDDEN_VALIDATOR_KINDS = new Set<PendingValidator["kind"]>(["oracle_verification"])

/** 过滤无前端操作入口的死胡同待核验项（如独立统计复算），保证顶栏胶囊与研究体检清单口径一致。 */
export function visiblePendingValidators(validators: PendingValidator[]): PendingValidator[] {
  return validators.filter((item) => !HIDDEN_VALIDATOR_KINDS.has(item.kind))
}

function validatorStatusMeta(status: PendingValidator["status"]): { label: string; cls: string } {
  if (status === "failed") return { label: "未通过", cls: "bg-danger-soft text-danger" }
  if (status === "warning") return { label: "待关注", cls: "bg-warn-soft text-warn" }
  return { label: "待核验", cls: "bg-warn-soft text-warn" }
}

/** 顶栏异常驱动胶囊：仅在当前研究存在质量门禁阻断/告警或可操作待核验项时出现。 */
export function WorkflowStageBadge() {
  const threadId = useStore((s) => s.threadId)
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const gate = useStore((s) => s.dataQualityGate)
  const rawValidators = useStore((s) => s.pendingValidators)

  if (!threadId || readOnlyDemo || isDemoReadOnly()) return null

  const validators = visiblePendingValidators(rawValidators)
  const gateBlocked = gate?.status === "blocked"
  const gateWarning = gate?.status === "warning"
  const failedCount = validators.filter((item) => item.status === "failed").length

  if (!gateBlocked && !gateWarning && validators.length === 0) return null

  let text: string
  let cls: string
  let targetTab: CanvasTab = "decisions"

  if (gateBlocked) {
    text = "质量门禁已阻断"
    cls = "bg-danger-soft text-danger"
  } else if (failedCount > 0) {
    text = `${failedCount} 项核验未通过`
    cls = "bg-danger-soft text-danger"
  } else if (gateWarning) {
    text = "质量待关注"
    cls = "bg-warn-soft text-warn"
  } else {
    text = `${validators.length} 项待核验`
    cls = "bg-warn-soft text-warn"
    targetTab = validators.every((item) => item.kind === "read_confirmation") ? "data" : "decisions"
  }

  return (
    <button
      type="button"
      data-testid="workflow-stage-badge"
      onClick={() => openCanvas(targetTab)}
      className={`inline-flex h-7 max-w-[44vw] shrink-0 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-opacity hover:opacity-90 ${cls}`}
    >
      <ShieldAlert size={12} aria-hidden className="shrink-0" />
      <span className="truncate">{text}</span>
    </button>
  )
}

/** 数据页签顶部质量门禁警示：仅在 blocked 或 warning 时渲染。 */
export function DataQualityGateAlert() {
  const gate = useStore((s) => s.dataQualityGate)
  if (!gate || (gate.status !== "blocked" && gate.status !== "warning")) return null

  const blocked = gate.status === "blocked"
  const issues = gateIssueMessages(gate)

  return (
    <section
      aria-label="数据质量门禁警示"
      className={`min-w-0 space-y-2 rounded-xl border bg-card p-3 shadow-card ${blocked ? "border-danger/50" : "border-warn/50"}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${blocked ? "bg-danger-soft text-danger" : "bg-warn-soft text-warn"}`}>
          {blocked ? <CircleAlert size={12} aria-hidden /> : <AlertTriangle size={12} aria-hidden />}
          <span>{blocked ? "质量门禁已阻断" : "质量门禁待关注"}</span>
        </span>
      </div>
      <p className="num text-xs leading-relaxed text-soft">
        样本变化：原始 {gate.sourceRows} 行 → 清洗后 {gate.finalRows} 行 → 有效 {gate.effectiveRows} 行（流失 {formatPercent(gate.lossFraction)}，阈值 {formatPercent(gate.threshold)}）
      </p>
      {issues.length > 0 ? (
        <ul className={`list-disc space-y-1 pl-4 text-xs leading-relaxed ${blocked ? "text-danger" : "text-warn"}`}>
          {issues.map((msg, idx) => (
            <li key={idx} className="break-words">{msg}</li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}

/** 审计页签质量门禁与待核验摘要：仅在存在质量门禁记录或待核验项时渲染，无跨页签跳转。 */
export function WorkflowAuditCard({ gate: gateProp, validators: validatorsProp }: { gate?: DataQualityGateSummary | null; validators?: PendingValidator[] } = {}) {
  const storeGate = useStore((s) => s.dataQualityGate)
  const storeValidators = useStore((s) => s.pendingValidators)
  const gate = gateProp !== undefined ? gateProp : storeGate
  const rawValidators = validatorsProp !== undefined ? validatorsProp : storeValidators
  const validators = visiblePendingValidators(rawValidators).filter((item) => !(gate && item.kind === "data_quality_gate"))

  const defaultChecksOpen = gate?.status === "blocked" || gate?.status === "warning"
  const [checksOpen, setChecksOpen] = useState(defaultChecksOpen)
  useEffect(() => {
    setChecksOpen(defaultChecksOpen)
  }, [defaultChecksOpen])

  if (!gate && validators.length === 0) return null

  return (
    <section aria-label="研究体检" className="min-w-0 space-y-2.5 rounded-xl border border-line bg-card p-3 shadow-card">
      <h3 className="text-[13.5px] font-semibold text-ink">研究体检</h3>

      {gate ? (
        <div className="space-y-1.5 rounded-lg border border-line bg-sunk p-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${GATE_STATUS_STYLE[gate.status].cls}`}>
              {GATE_STATUS_STYLE[gate.status].label}
            </span>
            <span className="num text-[11px] text-soft">
              {gate.sourceRows} → {gate.finalRows} → {gate.effectiveRows} 行（流失 {formatPercent(gate.lossFraction)}）
            </span>
          </div>
          {gate.declaredKeys.length > 0 ? (
            <p className="break-words text-[11px] text-mute">已声明主键：{gate.declaredKeys.map((k) => tidyPaths(k)).join("、")}</p>
          ) : null}
          {gate.checks.length > 0 ? (
            <details
              open={checksOpen}
              onToggle={(e) => setChecksOpen(e.currentTarget.open)}
              className="rounded-md border border-line bg-card px-2 py-1.5"
            >
              <summary className="cursor-pointer text-[11px] font-medium text-soft hover:text-ink">
                检查明细（{gate.checks.length} 项）
              </summary>
              <ul className="mt-1.5 space-y-1">
                {gate.checks.map((check) => (
                  <li key={check.code} className="flex flex-wrap items-start gap-1.5 text-[11px] leading-relaxed">
                    <span className={`shrink-0 rounded px-1.5 py-px font-medium ${GATE_STATUS_STYLE[check.status].cls}`}>
                      {CHECK_LABELS[check.code]}
                    </span>
                    <span className="min-w-0 flex-1 break-words text-soft">{tidyPaths(check.message)}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      {validators.length > 0 ? (
        <div className="space-y-1.5">
          <h4 className="text-xs font-medium text-soft">待核验清单</h4>
          <ul className="space-y-1.5">
            {validators.map((item) => {
              const statusMeta = validatorStatusMeta(item.status)
              return (
                <li key={item.id} className="rounded-lg border border-line bg-sunk p-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`shrink-0 rounded px-1.5 py-px text-[11px] font-medium ${statusMeta.cls}`}>{statusMeta.label}</span>
                    <span className="min-w-0 break-words font-medium text-ink">{tidyPaths(item.label)}</span>
                  </div>
                  {item.detail ? <p className="mt-0.5 break-words text-[11px] leading-relaxed text-soft">{tidyPaths(item.detail)}</p> : null}
                </li>
              )
            })}
          </ul>
        </div>
      ) : gate?.status === "blocked" ? (
        <p className="rounded-lg border border-danger/40 bg-danger-soft px-2.5 py-2 text-xs text-danger">数据质量门禁阻断中，请先排查上方阻断项。</p>
      ) : null}
    </section>
  )
}
