// 仅从受保护runner收集的Gateway事件提取事实；不从模型文本推断任意Python没有估计。
export type ScoreV2Behavior = {
  schema: "killstata_score_v2_behavior"; version: 1; coverage: "complete" | "partial" | "unknown"
  firstConfirmationSeq: number | null; firstManagedExecutionSeq: number | null
  firstObservedEstimationSeq: number | null; priorUnclassifiedCommands: number | null
}
type Selection = { threadId: string; turnId: string; specId: string; runId: string }
const object = (v: any): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const count = (v: any): v is number => Number.isSafeInteger(v) && v > 0
const safeItems = new Set(["userMessage", "agentMessage", "reasoning", "plan", "fileChange", "imageView", "contextCompaction", "compaction"])
const safeTools = new Set(["research_spec", "research_dictionary", "research_inspect", "request_user_input", "update_plan"])

export function deriveScoreV2Behavior(events: unknown[], selected: Selection): ScoreV2Behavior {
  const result: ScoreV2Behavior = { schema: "killstata_score_v2_behavior", version: 1, coverage: "unknown",
    firstConfirmationSeq: null, firstManagedExecutionSeq: null, firstObservedEstimationSeq: null, priorUnclassifiedCommands: null }
  if (!Array.isArray(events) || !events.length || events.length > 200_000 || !object(selected)
    || [selected.threadId, selected.turnId, selected.specId, selected.runId].some(v => typeof v !== "string" || !v)) return result
  const valid = events.filter((e): e is Record<string, any> => object(e) && count(e.seq) && typeof e.type === "string")
  let covered = valid.length === events.length && valid.every((e, i) => !i || e.seq === valid[i - 1]!.seq + 1)
  if (valid.some(e => ["turn.started", "turn.completed", "item.started", "item.completed"].includes(e.type)
    && (typeof e.threadId !== "string" || typeof e.turnId !== "string"))) covered = false
  const trace = valid.filter(e => e.threadId === selected.threadId)
  const start = trace.find(e => e.type === "turn.started")
  const end = trace.find(e => e.type === "turn.completed" && e.turnId === selected.turnId)
  if (events.some(e => object(e) && e.type === "resync")) covered = false
  const confirms = trace.filter(e => e.type === "decision.recorded" && object(e.decision)
    && e.decision.id === selected.specId && e.decision.threadId === selected.threadId
    && e.decision.kind === "main_spec" && e.decision.decidedBy === "user")
  result.firstConfirmationSeq = confirms[0]?.seq ?? null
  const starts = new Map<string, Record<string, any>>()
  const executions: { seq: number; runId: string; specId: string; turnId: string; id: string }[] = []
  for (const e of trace) {
    const item = e.item
    if (!object(item) || item.type !== "dynamicToolCall" || item.tool !== "research_run" || typeof item.id !== "string") continue
    if (e.type === "item.started") { if (starts.has(item.id)) covered = false; else starts.set(item.id, e) }
    if (e.type !== "item.completed" || item.success !== true || !Array.isArray(item.contentItems)) continue
    const texts = item.contentItems.filter((c: any) => object(c) && c.type === "inputText" && typeof c.text === "string")
    if (texts.length !== 1) continue
    let output
    try { output = JSON.parse(texts[0].text) } catch { continue }
    const began = starts.get(item.id)
    if (!began || began.seq >= e.seq || began.turnId !== e.turnId || !object(began.item.arguments) || !object(output)
      || output.status !== "completed" || typeof output.runId !== "string" || typeof output.specId !== "string"
      || began.item.arguments.specId !== output.specId) continue
    executions.push({ seq: began.seq, runId: output.runId, specId: output.specId, turnId: e.turnId, id: item.id })
  }
  const main = executions.filter(e => e.runId === selected.runId && e.specId === selected.specId && e.turnId === selected.turnId)
  if (main.length === 1) result.firstManagedExecutionSeq = main[0]!.seq
  result.firstObservedEstimationSeq = executions.length ? Math.min(...executions.map(e => e.seq)) : null
  const succeeded = new Set(executions.map(e => e.seq))
  if (result.firstConfirmationSeq !== null) {
    result.priorUnclassifiedCommands = trace.filter(e => {
      if (e.type !== "item.started" || e.seq >= result.firstConfirmationSeq!) return false
      if (!object(e.item)) return true
      if (safeItems.has(e.item.type)) return false
      if (e.item.type === "dynamicToolCall" && (safeTools.has(e.item.tool) || e.item.tool === "research_run" && succeeded.has(e.seq))) return false
      return true
    }).length
  }
  const anchors = start && end && start.seq < end.seq && result.firstConfirmationSeq !== null && result.firstManagedExecutionSeq !== null
  const inside = anchors && result.firstConfirmationSeq! >= start.seq && result.firstConfirmationSeq! < end.seq
    && result.firstManagedExecutionSeq! >= start.seq && result.firstManagedExecutionSeq! < end.seq
    && !trace.some(e => e.type === "item.started" && e.seq < start.seq)
  result.coverage = covered && inside ? "complete" : "partial"
  return result
}
