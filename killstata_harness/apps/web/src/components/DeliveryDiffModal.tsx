import { X } from "lucide-react"
import { useId, useRef, useState } from "react"
import { useModalFocus } from "../focus"

export type DeliveryDiffOption = {
  id: string
  label: string
  createdAt?: string
}

export type DeliveryCoefDiffRow = {
  name: string
  leftEstimate: number | null
  rightEstimate: number | null
  delta: number | null
  leftSe?: number | null
  rightSe?: number | null
  leftStars?: string
  rightStars?: string
  signFlip: boolean
  significanceFlip: boolean
  status: "changed" | "added" | "removed" | "unchanged"
}

export type DeliverySampleFlowSide = {
  initialRows?: number | null
  finalRows?: number | null
  dropRate?: number | null
}

export type DeliverySampleDiff = {
  left?: DeliverySampleFlowSide | null
  right?: DeliverySampleFlowSide | null
  initialDelta?: number | null
  finalDelta?: number | null
  dropRateDelta?: number | null
  rowFingerprintStatus: "available" | "unavailable_legacy"
  notice?: string
  sharedCount?: number | null
  onlyLeftCount?: number | null
  onlyRightCount?: number | null
}

export type DeliveryScriptDiffLine = {
  kind: "ctx" | "add" | "del"
  leftLine?: number | null
  rightLine?: number | null
  text: string
}

export type DeliveryScriptDiff = {
  lines: DeliveryScriptDiffLine[]
  truncated?: boolean
  leftPath?: string
  rightPath?: string
}

export type DeliveryDiffData = {
  leftId: string
  rightId: string
  leftLabel?: string
  rightLabel?: string
  coefficients: DeliveryCoefDiffRow[]
  sample: DeliverySampleDiff
  script: DeliveryScriptDiff
}

export type DeliveryDiffTab = "coefficients" | "sample" | "script"

export type DeliveryDiffModalProps = {
  open: boolean
  options: DeliveryDiffOption[]
  leftId: string
  rightId: string
  onSelect: (leftId: string, rightId: string) => void
  data: DeliveryDiffData | null
  loading?: boolean
  error?: string | null
  initialTab?: DeliveryDiffTab
  onClose: () => void
}

const TABS: ReadonlyArray<{ id: DeliveryDiffTab; label: string }> = [
  { id: "coefficients", label: "系数变化" },
  { id: "sample", label: "样本差异" },
  { id: "script", label: "脚本改动" },
]

function fmtNum(v: number | null | undefined, digits = 3, signed = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—"
  const abs = Math.abs(v)
  const core = abs !== 0 && (abs < 1e-3 || abs >= 1e6) ? v.toExponential(2) : v.toFixed(digits)
  return signed && v > 0 ? `+${core}` : core
}

function fmtInt(v: number | null | undefined, signed = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—"
  const rounded = Math.round(v)
  const text = rounded.toLocaleString("en-US")
  return signed && rounded > 0 ? `+${text}` : text
}

function fmtPct(v: number | null | undefined, signed = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—"
  const pct = v * 100
  const text = `${pct.toFixed(1)}%`
  return signed && pct > 0 ? `+${text}` : text
}

function computeDelta(left: number | null | undefined, right: number | null | undefined): number | null {
  if (left === null || left === undefined || right === null || right === undefined) return null
  if (!Number.isFinite(left) || !Number.isFinite(right)) return null
  return right - left
}

export function DeliveryDiffModal(props: DeliveryDiffModalProps) {
  if (!props.open) return null
  return <DeliveryDiffDialog {...props} />
}

function DeliveryDiffDialog({
  options,
  leftId,
  rightId,
  onSelect,
  data,
  loading = false,
  error = null,
  initialTab = "coefficients",
  onClose,
}: DeliveryDiffModalProps) {
  const box = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const [tab, setTab] = useState<DeliveryDiffTab>(initialTab)
  useModalFocus(box, onClose)

  const sameSelection = Boolean(leftId && rightId && leftId === rightId)
  const signFlipCount = data ? data.coefficients.filter((r) => r.signFlip).length : 0
  const sigFlipCount = data ? data.coefficients.filter((r) => r.significanceFlip).length : 0

  const initDelta = data?.sample.initialDelta ?? computeDelta(data?.sample.left?.initialRows, data?.sample.right?.initialRows)
  const finalDelta = data?.sample.finalDelta ?? computeDelta(data?.sample.left?.finalRows, data?.sample.right?.finalRows)
  const dropDelta = data?.sample.dropRateDelta ?? computeDelta(data?.sample.left?.dropRate, data?.sample.right?.dropRate)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 backdrop-blur-[1px] sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[88vh] w-full max-w-3xl min-w-0 flex-col rounded-2xl border border-line bg-card shadow-pop"
      >
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <h2 id={titleId} className="text-sm font-semibold text-ink">版本对比</h2>
          <button
            type="button"
            aria-label="关闭版本对比"
            onClick={onClose}
            className="rounded-lg p-1 text-mute hover:bg-hover hover:text-ink"
          >
            <X size={15} aria-hidden />
          </button>
        </div>

        <div className="space-y-3 border-b border-line px-4 py-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="block min-w-0 space-y-1">
              <span className="text-[11px] font-medium text-soft">基准版本</span>
              <select
                aria-label="基准版本"
                value={leftId}
                onChange={(e) => onSelect(e.target.value, rightId)}
                className="h-8 w-full min-w-0 rounded-lg border border-line bg-card px-2 text-xs text-ink"
              >
                {options.map((opt) => (
                  <option key={opt.id} value={opt.id}>{opt.label}</option>
                ))}
              </select>
            </label>
            <label className="block min-w-0 space-y-1">
              <span className="text-[11px] font-medium text-soft">对比版本</span>
              <select
                aria-label="对比版本"
                value={rightId}
                onChange={(e) => onSelect(leftId, e.target.value)}
                className="h-8 w-full min-w-0 rounded-lg border border-line bg-card px-2 text-xs text-ink"
              >
                {options.map((opt) => (
                  <option key={opt.id} value={opt.id}>{opt.label}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div role="tablist" aria-label="对比维度" className="inline-flex rounded-lg border border-line bg-sunk p-0.5">
              {TABS.map((item) => {
                const active = tab === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setTab(item.id)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${active ? "bg-card text-ink shadow-card" : "text-soft hover:text-ink"}`}
                  >
                    {item.label}
                  </button>
                )
              })}
            </div>

            {data && (signFlipCount > 0 || sigFlipCount > 0) ? (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                {signFlipCount > 0 ? (
                  <span className="num rounded bg-danger-soft px-1.5 py-0.5 font-medium text-danger">
                    符号反转 {signFlipCount}
                  </span>
                ) : null}
                {sigFlipCount > 0 ? (
                  <span className="num rounded bg-warn-soft px-1.5 py-0.5 font-medium text-warn">
                    显著性变化 {sigFlipCount}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {error ? (
            <p role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
              {error}
            </p>
          ) : sameSelection ? (
            <p className="py-8 text-center text-xs text-mute">请选择两个不同的版本进行对比。</p>
          ) : loading ? (
            <p className="py-8 text-center text-xs text-mute">正在对比版本…</p>
          ) : !data ? (
            <p className="py-8 text-center text-xs text-mute">暂无对比结果。</p>
          ) : tab === "coefficients" ? (
            data.coefficients.length === 0 ? (
              <p className="py-8 text-center text-xs text-mute">暂无可对比的系数。</p>
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table className="ks-three-line">
                  <thead>
                    <tr>
                      <th className="text-left">变量</th>
                      <th className="text-right">{data.leftLabel || "基准"}</th>
                      <th className="text-right">{data.rightLabel || "对比"}</th>
                      <th className="text-right">差值</th>
                      <th className="text-right">状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.coefficients.map((row) => {
                      const rowTone = row.signFlip ? "bg-danger-soft/45" : row.significanceFlip ? "bg-warn-soft/45" : ""
                      return (
                        <tr key={row.name} className={rowTone}>
                          <td className="whitespace-nowrap font-mono text-ink">{row.name}</td>
                          <td className="num whitespace-nowrap text-right font-mono text-soft">
                            <div>{fmtNum(row.leftEstimate)}{row.leftStars ?? ""}</div>
                            {row.leftSe !== null && row.leftSe !== undefined ? (
                              <div className="text-[10.5px] text-mute">({fmtNum(row.leftSe)})</div>
                            ) : null}
                          </td>
                          <td className="num whitespace-nowrap text-right font-mono text-ink">
                            <div>{fmtNum(row.rightEstimate)}{row.rightStars ?? ""}</div>
                            {row.rightSe !== null && row.rightSe !== undefined ? (
                              <div className="text-[10.5px] text-mute">({fmtNum(row.rightSe)})</div>
                            ) : null}
                          </td>
                          <td className={`num whitespace-nowrap text-right font-mono ${row.delta !== null && row.delta > 0 ? "text-ok" : row.delta !== null && row.delta < 0 ? "text-danger" : "text-mute"}`}>
                            {fmtNum(row.delta, 3, true)}
                          </td>
                          <td className="whitespace-nowrap text-right">
                            <div className="inline-flex flex-wrap justify-end gap-1 text-[10.5px]">
                              {row.signFlip ? <span className="rounded bg-danger-soft px-1.5 py-px font-medium text-danger">符号反转</span> : null}
                              {row.significanceFlip ? <span className="rounded bg-warn-soft px-1.5 py-px font-medium text-warn">显著性翻转</span> : null}
                              {!row.signFlip && !row.significanceFlip ? (
                                <span className={row.status === "added" ? "rounded bg-ok-soft px-1.5 py-px font-medium text-ok" : "text-mute"}>
                                  {row.status === "added" ? "新增" : row.status === "removed" ? "移除" : row.status === "changed" ? "变动" : "未变"}
                                </span>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : tab === "sample" ? (
            <div className="space-y-3">
              <div className="thin-scroll overflow-x-auto">
                <table className="ks-three-line">
                  <thead>
                    <tr>
                      <th className="text-left">指标</th>
                      <th className="text-right">{data.leftLabel || "基准"}</th>
                      <th className="text-right">{data.rightLabel || "对比"}</th>
                      <th className="text-right">差值</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className="text-ink">初始样本</td>
                      <td className="num text-right font-mono text-soft">{fmtInt(data.sample.left?.initialRows)}</td>
                      <td className="num text-right font-mono text-ink">{fmtInt(data.sample.right?.initialRows)}</td>
                      <td className="num text-right font-mono text-soft">{fmtInt(initDelta, true)}</td>
                    </tr>
                    <tr>
                      <td className="text-ink">最终样本</td>
                      <td className="num text-right font-mono text-soft">{fmtInt(data.sample.left?.finalRows)}</td>
                      <td className="num text-right font-mono text-ink">{fmtInt(data.sample.right?.finalRows)}</td>
                      <td className="num text-right font-mono text-soft">{fmtInt(finalDelta, true)}</td>
                    </tr>
                    <tr>
                      <td className="text-ink">删样率</td>
                      <td className="num text-right font-mono text-soft">{fmtPct(data.sample.left?.dropRate)}</td>
                      <td className="num text-right font-mono text-ink">{fmtPct(data.sample.right?.dropRate)}</td>
                      <td className="num text-right font-mono text-soft">{fmtPct(dropDelta, true)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {data.sample.rowFingerprintStatus === "available" ? (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="rounded-lg border border-line bg-sunk/60 px-3 py-2">
                    <div className="text-[11px] text-mute">共同观测</div>
                    <div className="num mt-0.5 font-mono text-sm font-semibold text-ink">{fmtInt(data.sample.sharedCount)}</div>
                  </div>
                  <div className="rounded-lg border border-line bg-sunk/60 px-3 py-2">
                    <div className="text-[11px] text-mute">仅基准版本</div>
                    <div className="num mt-0.5 font-mono text-sm font-semibold text-danger">{fmtInt(data.sample.onlyLeftCount)}</div>
                  </div>
                  <div className="rounded-lg border border-line bg-sunk/60 px-3 py-2">
                    <div className="text-[11px] text-mute">仅对比版本</div>
                    <div className="num mt-0.5 font-mono text-sm font-semibold text-ok">{fmtInt(data.sample.onlyRightCount)}</div>
                  </div>
                </div>
              ) : (
                <p data-testid="sample-fingerprint-unavailable" className="rounded-lg border border-line bg-sunk/60 px-3 py-2 text-xs text-soft">
                  {data.sample.notice || "历史交付无行级指纹，仅对比样本流统计。"}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              {data.script.lines.length > 15 || data.script.truncated ? (
                <div className="num text-[11px] text-mute">
                  共 {data.script.lines.length} 行{data.script.truncated ? "（已截断）" : ""}
                </div>
              ) : null}
              {data.script.lines.length === 0 ? (
                <p className="py-8 text-center text-xs text-mute">脚本无改动。</p>
              ) : (
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="脚本差异内容"
                  className="thin-scroll max-h-[52vh] overflow-auto rounded-lg border border-line bg-sunk font-mono text-[11.5px] leading-5"
                >
                  {data.script.lines.map((line, idx) => {
                    const cls = line.kind === "add"
                      ? "bg-ok-soft text-ok"
                      : line.kind === "del"
                        ? "bg-danger-soft text-danger"
                        : "text-soft"
                    const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "
                    return (
                      <div key={idx} className={`flex whitespace-pre px-2.5 ${cls}`}>
                        <span className="num w-8 shrink-0 select-none pr-2 text-right text-mute">{line.leftLine ?? ""}</span>
                        <span className="num w-8 shrink-0 select-none pr-2 text-right text-mute">{line.rightLine ?? ""}</span>
                        <span className="w-4 shrink-0 select-none">{prefix}</span>
                        <span>{line.text}</span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
