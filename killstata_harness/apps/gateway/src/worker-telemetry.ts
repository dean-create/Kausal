// Gateway 回合遥测聚合、partial 标记与会话工具条目还原（纯无状态辅助模块）。
import type { TurnTelemetry } from "../../../packages/contract/src"
import { KNOWN_GATEWAY_TOOLS } from "./worker-tool-specs"

export type SessionTurnToolBuckets = { beforeMsg: any[][]; afterLastMsg: any[] }

export function parseExecCommandOutput(rawOut: string | undefined, hasOutput: boolean): { status: string; exitCode: number | null; durationMs?: number; aggregatedOutput: string } {
  if (!hasOutput || rawOut === undefined) {
    return { status: "interrupted", exitCode: null, aggregatedOutput: "" }
  }
  const wallMatch = /^Wall time:\s*([\d.]+)\s*seconds$/m.exec(rawOut)
  const durationMs = wallMatch && Number.isFinite(Number(wallMatch[1])) ? Math.round(Number(wallMatch[1]) * 1000) : undefined
  const exitMatch = /^Process exited with code (-?\d+)$/m.exec(rawOut)
  const exitCode = exitMatch ? Number(exitMatch[1]) : 0
  const marker = "\nOutput:\n"
  const outIdx = rawOut.indexOf(marker)
  const aggregatedOutput = outIdx >= 0 ? rawOut.slice(outIdx + marker.length) : rawOut
  return {
    status: exitCode === 0 ? "completed" : "failed",
    exitCode,
    ...(durationMs !== undefined ? { durationMs } : {}),
    aggregatedOutput,
  }
}

export function inferDynamicToolSuccess(rawOut: string | undefined): boolean {
  if (rawOut === undefined) return false
  const trimmed = rawOut.trim()
  if (!trimmed.startsWith("{")) return true
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.success === false || parsed.ok === false || parsed.confirmed === false) {
        if (typeof parsed.error === "string" && parsed.error.trim()) return false
      }
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        const keys = Object.keys(parsed)
        if (keys.every((k) => k === "error" || k === "code" || k === "message" || k === "status")) return false
      }
    }
  } catch { /* 非完整 JSON 按成功文本处理 */ }
  return true
}

/** 从 Codex 会话 .jsonl 中按 turn_id 与助手消息锚点还原被 thread/read 省略的工具调用条目。 */
export function parseSessionToolItemsByTurn(jsonlContent: string): Map<string, SessionTurnToolBuckets> {
  const lines = jsonlContent.split("\n")
  const parsedLines: any[] = []
  const outputsByCallId = new Map<string, string>()
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const obj = JSON.parse(trimmed)
      parsedLines.push(obj)
      if (obj?.type === "response_item") {
        const p = obj.payload
        if ((p?.type === "function_call_output" || p?.type === "custom_tool_call_output") && typeof p.call_id === "string" && p.call_id) {
          outputsByCallId.set(p.call_id, typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? ""))
        }
      }
    } catch { /* 跳过损坏行 */ }
  }

  type RawTurnAcc = { buckets: any[][]; assistantCount: number }
  const accByTurn = new Map<string, RawTurnAcc>()
  const getAcc = (tid: string): RawTurnAcc => {
    let acc = accByTurn.get(tid)
    if (!acc) { acc = { buckets: [[]], assistantCount: 0 }; accByTurn.set(tid, acc) }
    return acc
  }

  let currentTurnId: string | undefined
  for (const obj of parsedLines) {
    if (obj?.type === "event_msg" && obj.payload?.type === "task_started" && typeof obj.payload.turn_id === "string") {
      currentTurnId = obj.payload.turn_id
      continue
    }
    if (obj?.type === "turn_context" && typeof obj.payload?.turn_id === "string") {
      currentTurnId = obj.payload.turn_id
      continue
    }
    if (obj?.type !== "response_item") continue
    const p = obj.payload
    if (!p || typeof p !== "object") continue
    const tid: string | undefined = (typeof p.internal_chat_message_metadata_passthrough?.turn_id === "string" ? p.internal_chat_message_metadata_passthrough.turn_id : undefined) ?? currentTurnId
    if (!tid) continue
    const acc = getAcc(tid)

    if (p.type === "message" && p.role === "assistant") {
      const text = Array.isArray(p.content) ? p.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("").trim() : ""
      if (text) {
        acc.assistantCount++
        acc.buckets.push([])
      }
      continue
    }

    if (p.type !== "function_call" && p.type !== "custom_tool_call") continue
    const name = typeof p.name === "string" ? p.name : ""
    if (!name || name === "request_user_input" || name === "update_plan" || name === "apply_patch") continue
    const callId = typeof p.call_id === "string" && p.call_id ? p.call_id : (typeof p.id === "string" ? p.id : "")
    if (!callId) continue
    const rawArgs = p.arguments ?? p.input
    let parsedArgs: unknown = rawArgs
    if (typeof rawArgs === "string" && rawArgs.trim()) {
      try { parsedArgs = JSON.parse(rawArgs) } catch { /* 保留原串 */ }
    }
    const hasOut = outputsByCallId.has(callId)
    const rawOut = outputsByCallId.get(callId)
    const targetBucket = acc.buckets[acc.buckets.length - 1]!

    if (name === "exec_command" || name === "shell" || name === "shell_command") {
      const argObj = parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs) ? (parsedArgs as Record<string, unknown>) : null
      const cmd = typeof argObj?.cmd === "string"
        ? argObj.cmd
        : Array.isArray(argObj?.command)
          ? argObj.command.map(String).join(" ")
          : typeof argObj?.command === "string"
            ? argObj.command
            : (typeof rawArgs === "string" ? rawArgs : "")
      const workdir = typeof argObj?.workdir === "string" ? argObj.workdir : undefined
      const parsed = parseExecCommandOutput(rawOut, hasOut)
      targetBucket.push({
        id: callId,
        type: "commandExecution",
        command: cmd,
        ...(workdir ? { cwd: workdir } : {}),
        status: parsed.status,
        exitCode: parsed.exitCode,
        ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
        aggregatedOutput: parsed.aggregatedOutput,
      })
    } else if (KNOWN_GATEWAY_TOOLS.has(name)) {
      const success = inferDynamicToolSuccess(rawOut)
      targetBucket.push({
        id: callId,
        type: "dynamicToolCall",
        tool: name,
        arguments: parsedArgs,
        success,
        ...(hasOut && rawOut !== undefined ? { contentItems: [{ type: "inputText", text: rawOut }] } : {}),
      })
    } else if (name.startsWith("mcp__")) {
      const parts = name.slice(5).split("__")
      const server = parts[0] || "mcp"
      const tool = parts.slice(1).join("__") || name
      targetBucket.push({
        id: callId,
        type: "mcpToolCall",
        server,
        tool,
        status: hasOut ? "completed" : "interrupted",
        arguments: parsedArgs,
        ...(hasOut && rawOut !== undefined ? { result: rawOut } : {}),
      })
    }
  }

  const out = new Map<string, SessionTurnToolBuckets>()
  for (const [tid, acc] of accByTurn) {
    const beforeMsg = acc.buckets.slice(0, acc.assistantCount)
    const afterLastMsg = acc.buckets.slice(acc.assistantCount).flat()
    if (beforeMsg.some((b) => b.length > 0) || afterLastMsg.length > 0) {
      out.set(tid, { beforeMsg, afterLastMsg })
    }
  }
  return out
}

export function hydrateTurnItemsWithSessionTools(items: any[], buckets: SessionTurnToolBuckets): any[] {
  const existingIds = new Set(items.map((it) => it?.id).filter((x): x is string => typeof x === "string"))
  const filterNew = (list: any[]) => list.filter((it) => !existingIds.has(it.id))
  const before = buckets.beforeMsg.map(filterNew)
  const after = filterNew(buckets.afterLastMsg)
  if (!before.some((b) => b.length > 0) && after.length === 0) return items

  const out: any[] = []
  let agentIdx = 0
  let insertedTail = false
  const flushRemaining = () => {
    if (insertedTail) return
    insertedTail = true
    for (let i = agentIdx; i < before.length; i++) out.push(...before[i]!)
    out.push(...after)
  }

  for (const it of items) {
    if (it?.type === "agentMessage" && typeof it.text === "string" && it.text.trim()) {
      if (agentIdx < before.length) out.push(...before[agentIdx]!)
      agentIdx++
      out.push(it)
      continue
    }
    if (it?.type === "plan") {
      flushRemaining()
      out.push(it)
      continue
    }
    out.push(it)
  }
  flushRemaining()
  return out
}

/** 聚合多条回合遥测并保守传递 partial 标记（仅当 source !== "unknown" 且存在部分采样时为 true）。 */
export function aggregateTurnTelemetry(entries: ReadonlyArray<TurnTelemetry>): TurnTelemetry {
  if (entries.length === 0) {
    return {
      elapsedMs: null,
      activeMs: null,
      waitingMs: null,
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      cachedInputTokens: null,
      source: "unknown",
    }
  }
  const sumNullable = (vals: Array<number | null | undefined>): number | null => {
    const nums = vals.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    return nums.length > 0 ? nums.reduce((a, b) => a + b, 0) : null
  }
  const hasProvider = entries.some((e) => e.source === "provider_reported")
  const hasCodex = entries.some((e) => e.source === "codex_reported")
  const source: TurnTelemetry["source"] = hasProvider ? "provider_reported" : hasCodex ? "codex_reported" : "unknown"
  const partial = source !== "unknown" && (
    entries.some((e) => e.partial === true) ||
    entries.some((e) => e.source === "unknown")
  )
  const reasoningTokens = sumNullable(entries.map((e) => e.reasoningTokens))
  return {
    elapsedMs: sumNullable(entries.map((e) => e.elapsedMs)),
    activeMs: sumNullable(entries.map((e) => e.activeMs)),
    waitingMs: sumNullable(entries.map((e) => e.waitingMs)),
    inputTokens: source === "unknown" ? null : sumNullable(entries.map((e) => e.inputTokens)),
    outputTokens: source === "unknown" ? null : sumNullable(entries.map((e) => e.outputTokens)),
    totalTokens: source === "unknown" ? null : sumNullable(entries.map((e) => e.totalTokens)),
    cachedInputTokens: source === "unknown" ? null : sumNullable(entries.map((e) => e.cachedInputTokens)),
    ...(source !== "unknown" && reasoningTokens !== null ? { reasoningTokens } : {}),
    source,
    ...(partial ? { partial: true } : {}),
  }
}

export function markTelemetryPartial(telemetry: TurnTelemetry, hasGap: boolean): TurnTelemetry {
  if (!hasGap || telemetry.source === "unknown") return telemetry
  return { ...telemetry, partial: true }
}
