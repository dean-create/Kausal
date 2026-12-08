// 仅验证和读取固定公开演示目录；不导入研究状态、浏览器设置或凭据。
import { DEMO_ID, DEMO_ROOT, type DemoManifest, type DemoRecording } from "./demo-format"

const MAX_MANIFEST = 64 * 1024, MAX_RECORDING = 8 * 1024 * 1024, MAX_FILE = 4 * 1024 * 1024, MAX_TOTAL = 24 * 1024 * 1024
type Obj = Record<string, any>
const obj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v)
const text = (v: unknown, max = 1000): v is string => typeof v === "string" && v.length <= max
const nonempty = (v: unknown, max = 1000): v is string => text(v, max) && v.length > 0
const uint = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const strings = (v: unknown, max = 256): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => text(x))
const nullableNumber = (v: unknown) => v === null || finite(v)
const nullableText = (v: unknown) => v === null || text(v)
function need(ok: unknown, reason: string): asserts ok { if (!ok) throw new Error(`演示素材无效：${reason}`) }

function safePath(value: unknown): value is string {
  return nonempty(value, 240) && !/[\\%?#:\x00-\x1f\x7f-\x9f]/.test(value) && value.split("/").every((part) => !!part && part !== "." && part !== ".." && part.trim() === part)
}
function filePath(value: unknown): value is string {
  return safePath(value) && (value === "README.md" || value === "outputs/package.zip" || /^(inputs|outputs)\/.+\.(csv|json|md|py)$/.test(value))
}

/** 纯验证函数，也供发行构建预检公开资产。 */
export function validateDemoManifest(value: unknown): DemoManifest {
  need(obj(value) && value.schema === "killstata_demo_manifest" && value.version === 1 && value.id === DEMO_ID, "清单格式或版本不支持")
  const r = value.recording
  need(obj(r) && r.path === "recording.json" && sha(r.sha256) && uint(r.bytes) && r.bytes > 0 && r.bytes <= MAX_RECORDING, "录制清单或体积不合法")
  need(Array.isArray(value.files) && value.files.length > 0 && value.files.length <= 64, "公开文件数量不合法")
  const seen = new Set<string>(); let total = r.bytes
  for (const f of value.files) {
    need(obj(f) && filePath(f.path) && sha(f.sha256) && uint(f.bytes) && f.bytes <= MAX_FILE && ["input", "output", "code"].includes(f.role), "公开文件清单不合法")
    need(f.rows === undefined || uint(f.rows), "公开文件行数不合法")
    need(!seen.has(f.path), "公开文件路径重复"); seen.add(f.path); total += f.bytes
  }
  need(total <= MAX_TOTAL, "公开素材总体积过大")
  return value as DemoManifest
}

/** 不接受素材自行提供地址；调用者只能选清单中声明的公开路径。 */
export function demoFileURL(manifest: DemoManifest, path: string): string {
  need(filePath(path) && manifest.files.some((f) => f.path === path), "文件未在公开清单中声明")
  return `${DEMO_ROOT}/${path.split("/").map(encodeURIComponent).join("/")}`
}

function item(value: unknown) {
  need(obj(value) && nonempty(value.id, 200) && nonempty(value.type, 80), "条目缺少身份或类型")
  const i = value
  need(["userMessage", "agentMessage", "reasoning", "commandExecution", "plan", "dynamicToolCall", "mcpToolCall", "contextCompaction", "fileChange"].includes(i.type), "条目类型不支持")
  if (i.type === "userMessage") need(Array.isArray(i.content) && i.content.every((p: unknown) => obj(p) && text(p.text, MAX_RECORDING)), "用户消息内容不合法")
  if (["agentMessage", "plan"].includes(i.type)) need(i.text == null || text(i.text, MAX_RECORDING), "回答或方案内容不合法")
  if (i.type === "reasoning") for (const parts of [i.content, i.summary]) need(parts == null || Array.isArray(parts) && parts.every((p: unknown) => text(p, MAX_RECORDING) || obj(p) && text(p.text, MAX_RECORDING)), "过程内容不合法")
  if (i.type === "commandExecution") {
    need(text(i.command, MAX_RECORDING) && (i.aggregatedOutput == null || text(i.aggregatedOutput, MAX_RECORDING)), "命令条目不合法")
    need(i.cwd == null || text(i.cwd), "命令目录不合法")
    need(i.exitCode == null || finite(i.exitCode), "命令退出状态不合法")
  }
  if (i.type === "fileChange") need(i.changes == null || Array.isArray(i.changes) && i.changes.every((p: unknown) => obj(p) && text(p.path)), "文件变更条目不合法")
  if (i.type === "dynamicToolCall") need(nonempty(i.tool, 100), "工具条目不合法")
  if (i.type === "mcpToolCall") need(nonempty(i.tool, 100), "外部工具条目不合法")
}

function result(value: unknown, thread: string) {
  need(obj(value) && nonempty(value.id) && value.threadId === thread && nonempty(value.turnId) && safePath(value.path) && finite(value.modifiedAt), "结果身份不合法")
  const s = value.summary
  need(obj(s) && [s.label, s.dependent, s.library, s.modelClass, s.spec, s.vcovType].every(nullableText) && (s.nobs === null || uint(s.nobs)), "结果摘要不合法")
  need(strings(s.fixedEffects) && obj(s.clusters) && strings(s.clusters.variables) && obj(s.clusters.counts) && Object.values(s.clusters.counts).every((v) => v === null || uint(v)), "结果聚类或固定效应不合法")
  need(uint(s.termCount) && Array.isArray(s.terms) && s.terms.length <= 1000 && s.terms.every((t: unknown) => obj(t) && nonempty(t.name) && [t.estimate, t.stdError, t.p].every(nullableNumber)), "结果系数不合法")
}

function interaction(value: unknown, thread: string) {
  need(obj(value) && nonempty(value.id) && value.threadId === thread && nonempty(value.turnId), "录制交互身份不合法")
  need(["question", "command", "fileChange", "permissions"].includes(value.kind), "录制交互类型不支持")
  if (value.kind !== "question") {
    need(value.reason == null || typeof value.reason === "string", "录制交互说明不合法")
    if (value.kind === "command") need(text(value.command, MAX_RECORDING) && typeof value.network === "boolean", "审批内容不合法")
    return
  }
  need(Array.isArray(value.questions) && value.questions.length > 0 && value.questions.length <= 20, "录制问题不合法")
  for (const q of value.questions) {
    need(obj(q) && nonempty(q.id) && text(q.header) && text(q.question, 8000) && Array.isArray(q.options) && q.options.length <= 20 && q.options.every((o: unknown) => obj(o) && nonempty(o.label) && text(o.description, 8000)), "录制问题选项不合法")
    if (q.card !== undefined) need(obj(q.card) && text(q.card.title) && Array.isArray(q.card.rows) && q.card.rows.every((r: unknown) => obj(r) && text(r.label) && text(r.value, 8000)), "录制规格卡不合法")
  }
}

function delivery(value: unknown, thread: string) {
  need(obj(value) && nonempty(value.id) && value.threadId === thread && text(value.title) && text(value.summary, 16000) && finite(value.createdAt), "交付身份不合法")
  need(Array.isArray(value.files) && value.files.length <= 64 && value.files.every((f: unknown) => obj(f) && safePath(f.path) && uint(f.size) && sha(f.sha256) && ["result", "code"].includes(f.role)), "交付文件不合法")
  const r = value.reproduction
  need(obj(r) && ["reproduced", "mismatch", "failed", "not_comparable", "not_requested"].includes(r.status) && text(r.reason, 16000) && text(r.note, 16000) && Array.isArray(r.files) && r.files.every((f: unknown) => obj(f) && safePath(f.path) && ["match", "mismatch", "missing", "unchecked"].includes(f.result)), "复现说明不合法")
}

function event(value: unknown, thread: string) {
  need(obj(value) && uint(value.seq) && nonempty(value.type), "事件缺少序号或类型")
  const e = value
  if (e.threadId !== undefined) need(e.threadId === thread, "事件属于其他研究")
  switch (e.type) {
    case "turn.started": case "turn.completed": case "delivery.missing": case "turn.halted": need(e.threadId === thread && nonempty(e.turnId), "研究事件身份不合法"); break
    case "item.started": case "item.completed": need(e.threadId === thread && nonempty(e.turnId), "条目事件身份不合法"); item(e.item); break
    case "item.delta": need(e.threadId === thread && nonempty(e.turnId) && nonempty(e.itemId) && ["text", "reasoning", "output", "plan"].includes(e.kind) && text(e.delta, MAX_RECORDING), "增量内容不合法"); break
    case "result.saved": result(e.result, thread); break
    case "interaction.requested": interaction(e.interaction, thread); break
    case "interaction.resolved": need(e.threadId === thread && nonempty(e.interactionId), "交互结束身份不合法"); break
    case "delivery.created": delivery(e.delivery, thread); break
    case "notice": need(["warning", "error"].includes(e.level) && text(e.message, 16000), "提示内容不合法"); break
    case "plan.updated": need(e.threadId === thread && nonempty(e.turnId) && Array.isArray(e.plan) && e.plan.length <= 100 && e.plan.every((p: unknown) => obj(p) && text(p.step, 8000) && ["pending", "inProgress", "completed"].includes(p.status)), "计划内容不合法"); break
    case "decision.recorded": need(obj(e.decision) && e.threadId === thread && e.decision.threadId === thread && nonempty(e.decision.id) && finite(e.decision.at), "决定身份不合法"); break
    case "thread.usage": need(e.threadId === thread, "用量身份不合法"); break
    case "worker.status": need(["starting", "ready", "exited"].includes(e.status), "进程状态不合法"); break
    case "files.changed": case "resync": break
    default: throw new Error("演示素材无效：事件类型不支持")
  }
}

/** 校验UI消费的关键结构；这是静态播放素材，不判断研究结论。 */
export function validateDemoRecording(value: unknown): DemoRecording {
  need(obj(value) && value.schema === "killstata_demo_recording" && value.version === 1 && value.rpc === undefined, "录制格式或版本不支持")
  const m = value.meta
  need(obj(m) && m.id === DEMO_ID && m.source === "scripted-offline" && nonempty(m.title) && text(m.note, 16000) && nonempty(m.thread, 200), "录制来源或身份不合法")
  need(obj(m.toolchain) && nonempty(m.toolchain.codexVersion) && nonempty(m.toolchain.pythonVersion) && sha(m.toolchain.engineDigest), "录制环境版本不合法")
  const f = m.facts
  need(obj(f) && [f.leftRows, f.rightRows, f.matchedRows, f.entityCount].every(uint) && f.entityCount > 0 && f.matchedRows <= Math.min(f.leftRows, f.rightRows) && finite(f.feCoefficient), "录制数据事实不合法")
  need(Array.isArray(f.years) && f.years.length === 2 && f.years.every(uint) && f.years[0]! <= f.years[1]!, "录制年份不合法")
  need(Array.isArray(value.events) && value.events.length > 0 && value.events.length <= 20_000, "录制事件数量不合法")
  let previous = -1
  for (const row of value.events) {
    need(obj(row) && finite(row.t) && row.t >= 0 && row.t >= previous && row.t <= 3_600_000, "录制时间不合法")
    previous = row.t; event(row.ev, m.thread)
  }
  return value as DemoRecording
}

async function readAsset(url: string, limit: number, signal: AbortSignal | undefined, fetcher: typeof fetch): Promise<Uint8Array> {
  signal?.throwIfAborted()
  const response = await fetcher(url, { signal, redirect: "error", cache: "default", credentials: "same-origin" })
  if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); throw new Error("演示素材无效：公开文件缺失或不可读") }
  const declared = response.headers.get("content-length")
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) { await response.body.cancel().catch(() => {}); throw new Error("演示素材无效：公开文件体积过大") }
  const reader = response.body.getReader(), parts: Uint8Array[] = []; let size = 0
  try {
    while (true) {
      signal?.throwIfAborted()
      const next = await reader.read(); if (next.done) break
      size += next.value.byteLength; need(size <= limit, "公开文件体积过大"); parts.push(next.value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  const bytes = new Uint8Array(size); let offset = 0
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength }
  return bytes
}
function json(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) } catch { throw new Error("演示素材无效：文件不是合法JSON") }
}
async function checkBytes(bytes: Uint8Array, expected: { bytes: number; sha256: string }) {
  need(bytes.byteLength === expected.bytes, "公开文件字节数不符")
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))].map((b) => b.toString(16).padStart(2, "0")).join("")
  need(hash === expected.sha256, "公开文件SHA校验失败")
}

export async function fetchAndVerifyDemoFile(manifest: DemoManifest, path: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const url = demoFileURL(manifest, path)
  const entry = manifest.files.find((f) => f.path === path)
  need(entry, "文件未在公开清单中声明")
  const bytes = await readAsset(url, entry.bytes, signal, fetcher)
  await checkBytes(bytes, entry)
  signal?.throwIfAborted()
  return bytes
}

export async function loadDemo(signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<{ manifest: DemoManifest; recording: DemoRecording }> {
  const manifest = validateDemoManifest(json(await readAsset(`${DEMO_ROOT}/manifest.json`, MAX_MANIFEST, signal, fetcher)))
  const bytes = await readAsset(`${DEMO_ROOT}/recording.json`, manifest.recording.bytes, signal, fetcher)
  await checkBytes(bytes, manifest.recording)
  const recording = validateDemoRecording(json(bytes))
  signal?.throwIfAborted()
  return { manifest, recording }
}
