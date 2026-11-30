import { Check, ChevronRight, Circle, LoaderCircle } from "lucide-react"
import { useState } from "react"
import { useStore } from "../store"

/** 模型用 update_plan 给出的研究计划：运行中展开、未完成时收起留进度、全部完成后自动隐藏。 */
export function PlanPanel() {
  const plan = useStore((s) => (s.threadId ? s.plans[s.threadId] : undefined)); const running = useStore((s) => !!s.turnId)
  const [toggled, setToggled] = useState<boolean>()
  if (!plan) return null
  const done = plan.plan.filter((s) => s.status === "completed").length
  if (!running && plan.plan.length > 0 && done === plan.plan.length) return null
  const open = toggled ?? running
  return (
    <section aria-label="研究计划" className="rounded-xl border border-line bg-card px-3 py-1.5 text-[13px] shadow-card">
      <button aria-expanded={open} onClick={() => setToggled(!open)} className="flex w-full min-w-0 items-center gap-2 py-0.5 text-left text-soft hover:text-ink">
        <ChevronRight size={13} className={`shrink-0 text-mute transition-transform ${open ? "rotate-90" : ""}`} />
        <span className="shrink-0 font-medium text-ink">研究计划</span>
        <span className="num shrink-0 text-mute">已完成 {done}/{plan.plan.length}</span>
        <span aria-hidden className="ml-1 hidden h-1 w-16 shrink-0 overflow-hidden rounded-full bg-hover sm:block"><span className="block h-full rounded-full bg-accent transition-[width]" style={{ width: `${(done / Math.max(1, plan.plan.length)) * 100}%` }} /></span>      </button>
      {open ? (
        <ol className="mt-1 mb-0.5 space-y-0.5 pl-0.5">
          {plan.explanation ? <li className="list-none pb-0.5 text-xs text-mute">{plan.explanation}</li> : null}
          {plan.plan.map((s, i) => (
            <li key={i} className={`flex items-start gap-2 ${s.status === "completed" ? "text-mute" : s.status === "inProgress" ? "font-medium text-ink" : "text-soft"}`}>
              <span role="img" className="mt-0.5 grid size-4 shrink-0 place-items-center" aria-label={{ pending: "待办", inProgress: "进行中", completed: "已完成" }[s.status]}>
                {s.status === "completed" ? <Check size={13} className="text-ok" /> : s.status === "inProgress" ? <LoaderCircle size={13} className={`text-accent ${running ? "spin" : ""}`} /> : <Circle size={11} className="text-mute" />}
              </span>
              <span className={`min-w-0 break-words ${s.status === "completed" ? "line-through decoration-line-strong" : ""}`}>{s.step}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  )
}
