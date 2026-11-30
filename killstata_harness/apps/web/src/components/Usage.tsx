import { useEffect, useState } from "react"
import type { TokenCounts } from "../../../../packages/contract/src"
import { useStore } from "../store"
import { projectUsageTiming } from "../usage"
import { Diagnostics } from "./Diagnostics"

const number = (value: number | null | undefined) => value == null ? "未知" : value.toLocaleString("zh-CN")
const clock = (value: number | null | undefined) => { if (value == null) return "未知"; const seconds = Math.floor(value / 1000); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` }
const phaseLabel = { running: "进行中", waiting: "等待你决定", ended: "已结束", unknown: "计时未知" }
function Counts({ label, value }: { label: string; value: TokenCounts | undefined }) {
  return <p>{label}：输入 {number(value?.input)} · 输出 {number(value?.output)} · 合计 {number(value?.total)} · 缓存命中 {number(value?.cachedInput)}（输入子集）</p>
}

export function Usage() {
  const readOnly = useStore((s) => s.readOnlyDemo), threadId = useStore((s) => s.threadId), turnId = useStore((s) => s.turnId)
  const snapshot = useStore((s) => s.threadId ? s.usage.byThread[s.threadId] : undefined)
  const limits = useStore((s) => s.health?.turnLimits)
  const [now, setNow] = useState(Date.now())
  const timing = snapshot?.timing && (!turnId || snapshot.timing.turnId === turnId) ? snapshot.timing : null
  useEffect(() => {
    setNow(Date.now())
    if (readOnly || !timing || !["running", "waiting"].includes(timing.phase)) return
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [readOnly, timing])
  if (readOnly || !threadId) return null
  const observed = projectUsageTiming(timing, now), phase = observed?.phase ?? "unknown"
  const consumption = snapshot?.consumption, known = consumption?.source === "provider_reported"
  const turn = known && (!turnId || consumption.turnId === turnId) ? consumption.turn : undefined
  return (
    <section aria-label="用量与时间" className="relative flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-line bg-sunk/80 px-3 py-1.5 text-xs text-soft">
      <span className="flex items-center gap-1.5 font-medium text-ink">
        <span className={`size-1.5 rounded-full ${phase === "waiting" ? "bg-warn" : phase === "running" ? "bg-accent" : "bg-mute"}`} aria-hidden />
        当前阶段：{phaseLabel[phase]}
      </span>
      <span>活动 <time aria-label="活动时间" className="num">{clock(observed?.activeMs)}</time></span>
      <span>等待 <time aria-label="等待时间" className="num">{clock(observed?.waitingMs)}</time></span>
      <span>实际本轮消费：<span className="num">{number(turn?.total)}</span></span>
      <span>实际累计消费：<span className="num">{number(known ? consumption.cumulative.total : null)}</span></span>
      {snapshot?.availability === "unavailable" ? <span className="text-warn">统计不可用：{snapshot.warning ?? "当前统计未知。"}</span> : null}
      <details className="relative ml-auto">
        <summary className="cursor-pointer font-medium text-accent hover:underline">消费、上下文与限额明细</summary>
        <div role="group" aria-label="消费、上下文与限额详情" tabIndex={0} className="thin-scroll absolute right-0 bottom-full z-30 mb-2 max-h-[60vh] w-[min(92vw,34rem)] space-y-2 overflow-y-auto rounded-xl border border-line bg-card p-3.5 leading-relaxed break-words shadow-pop">
          {known && !consumption.complete ? <p className="text-mute">消费记录尚不完整。</p> : null}
          <Counts label="实际上游本轮" value={turn} />
          <Counts label="实际上游累计" value={known ? consumption.cumulative : undefined} />
          <p className="font-medium text-ink">上下文统计（非实际消费）</p>
          <p>执行内核报告的上下文观察值可能因压缩重算；最近一次不等于这一轮消费。</p>
          <Counts label="上下文累计" value={snapshot?.codexContext?.total} />
          <Counts label="最近一次" value={snapshot?.codexContext?.last} />
          <p>上下文窗口：{number(snapshot?.codexContext?.modelContextWindow)}</p>
          <p>活动时间包含模型、网络与工具等待，不含等待你做决定的时间。</p>
          {limits ? <p>这一轮限额：观察用量 {number(limits.tokens)} tokens · 命令 {number(limits.commands)} 次 · 活动 {clock(limits.activeMs)} · 重复错误 {number(limits.repeatErrors)} 次 · 单进程内存 {number(limits.memoryMB)} MB</p> : <p>这一轮限额：未知</p>}
          <Diagnostics />
        </div>
      </details>
    </section>
  )
}
