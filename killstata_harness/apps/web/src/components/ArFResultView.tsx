import { parseArFResult, type ArFInterval, type ArFResult } from "../../../../packages/contract/src/arci"

const number = (value: number, full: boolean) => {
  if (full) return Object.is(value, -0) ? "-0" : String(value)
  const absolute = Math.abs(value)
  return absolute !== 0 && (absolute < 1e-3 || absolute >= 1e6) ? value.toExponential(3) : value.toFixed(3)
}
function setText(intervals: ArFInterval[], full = false) {
  if (!intervals.length) return "∅"
  return intervals.map(interval => {
    if (interval.lower !== null && interval.lower === interval.upper) return `{${number(interval.lower, full)}}`
    const lower = interval.lower === null ? "−∞" : number(interval.lower, full), upper = interval.upper === null ? "+∞" : number(interval.upper, full)
    return `${interval.lowerClosed ? "[" : "("}${lower}, ${upper}${interval.upperClosed ? "]" : ")"}`
  }).join(" ∪ ")
}
function shape(intervals: ArFInterval[]) {
  const first = intervals[0]
  if (!first) return "空集"
  if (intervals.length === 2) return "两条射线"
  if (first.lower === null && first.upper === null) return "全实数"
  if (first.lower === null || first.upper === null) return "半直线"
  return first.lower === first.upper ? "单点置信集" : "有界区间"
}

/** 只转述严格数值声明，不签执行来源、实际样本或方法资格。 */
export function ArFResultView({ result }: { result: ArFResult }) {
  const checked = parseArFResult(result), intervals = checked.confidenceSet.intervals
  return <article aria-label="AR-F 95%置信集" className="w-full min-w-0 max-w-full space-y-3 rounded-xl border border-line bg-card p-3.5 text-xs leading-relaxed text-ink">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">同方差经典 AR-F</h3><span className="min-w-0 break-words rounded bg-hover px-1.5 py-0.5 text-mute">过程声明，执行来源尚未核对</span></div>
    <dl className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
      <div className="min-w-0"><dt className="text-mute">声明观测数 N</dt><dd aria-label="声明观测数" className="num break-all font-mono">{checked.nobs}</dd></div>
      <div className="min-w-0"><dt className="text-mute">F 分布双自由度</dt><dd aria-label="F 双自由度" className="num break-all font-mono">{`F(${checked.dfn}, ${checked.dfd})`}</dd></div>
      <div className="min-w-0 sm:col-span-2"><dt className="text-mute">集合形态</dt><dd aria-label="置信集形态" className="break-words">{shape(intervals)}</dd></div>
    </dl>
    <section aria-label="舍入显示的置信集" className="min-w-0 space-y-1">
      <h4 className="font-medium">95% 置信集</h4>
      <p aria-label="95% 置信集" className="num min-w-0 max-w-full break-all font-mono text-[13px] [overflow-wrap:anywhere]">{setText(intervals)}</p>
      <p className="text-mute">默认数字取三位小数；极大或极小值用科学记数法。请展开核对原始完整精度。</p>
    </section>
    <details className="min-w-0 max-w-full rounded-lg border border-line p-2">
      <summary className="cursor-pointer rounded px-1 py-1 font-medium text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">查看原始完整精度</summary>
      <p aria-label="原始完整精度置信集" className="num mt-2 min-w-0 max-w-full break-all font-mono [overflow-wrap:anywhere]">{setText(intervals, true)}</p>
    </details>
  </article>
}
