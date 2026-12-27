// Gateway 通知分类、脱敏、错误诊断与交互提问归一化（纯无状态辅助模块）。
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import type { DataQualityGateSummary, IdentificationCaveat, InteractionQuestion, NoticeMeta } from "../../../packages/contract/src"
import { caveatShortLabel } from "./identification-audit"
import { redact } from "./redact"
import { resolveProviderById } from "./settings"

const CAUSAL_OVERCLAIM_RE =
  /(?:显著促进|显著提升|显著提高|显著降低|显著抑制|验证了(?:研究)?假设|证实了.{0,8}因果|表明.{0,12}带来.{0,6}显著|支持.{0,8}因果效应|因果效应(?:成立|稳健|显著))/g
const SENTENCE_DELIM_RE = /[。！？!?；;\n]/
const PREFIX_NEG_RE = /(?:不|未|无|并非|未能|未见|没有|并未)\s*$/
const WINDOW_HEDGE_RE =
  /(?:并非|未能|未见|没有|并未|并不|不能|不可|不会|不敢|不易|不宜|不足|不是|并无|尚无|暂无|无法|无从|难以|难言|不显著|不支持|不成立|不代表|不等同|不等于|不具有|不具备|不构成|不存在|未通过|不通过|未验证|未证实|未支持|未带来|未发现|未显示|无证据|无充分|受限|谨慎|审慎|存疑|质疑|偏误|不足以|有待|尚难|不能认定|无法确认|仅作参考|非因果)/

function hasUnhedgedCausalClaim(text: string): boolean {
  CAUSAL_OVERCLAIM_RE.lastIndex = 0
  for (const m of text.matchAll(CAUSAL_OVERCLAIM_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    let winStart = start
    const minStart = Math.max(0, start - 24)
    while (winStart > minStart && !SENTENCE_DELIM_RE.test(text[winStart - 1]!)) winStart--
    let winEnd = end
    const maxEnd = Math.min(text.length, end + 28)
    while (winEnd < maxEnd && !SENTENCE_DELIM_RE.test(text[winEnd]!)) winEnd++
    const prefix = text.slice(winStart, start)
    const windowText = text.slice(winStart, winEnd)
    if (PREFIX_NEG_RE.test(prefix) || WINDOW_HEDGE_RE.test(windowText)) continue
    return true
  }
  return false
}

export function reconcileDeliveryProse(
  text: string | undefined,
  mainResult: { nobs?: number | null; terms?: Array<{ name: string; p?: number | null }> } | null,
  allNobs: number[] = [],
  identificationCaveats: IdentificationCaveat[] = [],
): string | null {
  if (!text) return null
  const highCaveats = identificationCaveats.filter((c) => c.severity === "high")
  if (!mainResult && highCaveats.length === 0) return null
  const issues: string[] = []
  if (mainResult) {
    const validNobs = new Set<number>(allNobs.filter((n) => Number.isFinite(n) && n > 0))
    if (typeof mainResult.nobs === "number" && Number.isFinite(mainResult.nobs) && mainResult.nobs > 0) {
      validNobs.add(mainResult.nobs)
    }
    if (validNobs.size > 0) {
      const nMatches = [...text.matchAll(/(?:样本量[为是：:\s]*|[Nn]\s*[=＝]\s*)(\d[\d,]*)/g)]
      const cited = nMatches.map((m) => Number(m[1]!.replaceAll(",", ""))).filter((n) => Number.isFinite(n) && n >= 10)
      if (cited.length > 0 && cited.every((n) => !validNobs.has(n))) {
        issues.push(`正文提及样本量 ${cited[0]} 与冻结结果样本量（${[...validNobs].join("/")}）不一致`)
      }
    }
    const terms = (mainResult.terms ?? []).filter((t) => !/^(?:intercept|const|_cons|\(intercept\))$/i.test(t.name))
    const pVals = terms.map((t) => t.p).filter((p): p is number => typeof p === "number" && Number.isFinite(p))
    if (pVals.length > 0 && pVals.every((p) => p >= 0.1)) {
      const positiveSig = /(?:显著促进|显著提升|显著提高|显著降低|显著抑制|显著正向|显著负向|在\s*(?:1|5|10)%\s*(?:的)?水平上显著)/g
      for (const m of text.matchAll(positiveSig)) {
        const prefix = text.slice(Math.max(0, (m.index ?? 0) - 8), m.index ?? 0)
        if (/(?:不|未|无|并非|未能|未见|没有|并未)\s*$/.test(prefix)) continue
        issues.push("冻结主结果核心项 p 值均 >= 0.10，但正文存在统计显著性表述，请以结果表与冻结 JSON 为准")
        break
      }
    }
  }
  if (highCaveats.length > 0 && hasUnhedgedCausalClaim(text)) {
    const labels = [...new Set(highCaveats.map(caveatShortLabel))].join("、")
    issues.push(`识别诊断未通过（${labels}），正文存在无保留因果表述，可复现不等于因果成立，请审慎解读`)
  }
  return issues.length > 0 ? `结果自动核对提示：${issues.join("；")}。` : null
}

export function dynamicToolErrorText(item: any): string {
  const firstText = Array.isArray(item?.contentItems) && typeof item.contentItems[0]?.text === "string"
    ? item.contentItems[0].text
    : typeof item?.result === "string"
      ? item.result
      : JSON.stringify(item?.contentItems ?? item?.result ?? "")
  let text = firstText
  try {
    const parsed = JSON.parse(firstText)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.error === "string" && parsed.error.trim()) {
      text = parsed.error
    }
  } catch {}
  return text.replace(/^固定预览失败，没有可确认记录。\s*/, "").trim() || firstText
}

export function formatPreviewFailureError(error: unknown): string {
  const base = error instanceof Error ? error.message : String(error ?? "固定预览失败，没有可确认记录。")
  const cleanText = (v: unknown, max = 240) => typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max) : ""
  const previewError = error && typeof error === "object" && "previewError" in error ? (error as { previewError?: Record<string, unknown> }).previewError : undefined
  if (previewError && typeof previewError === "object" && !Array.isArray(previewError)) {
    const msg = cleanText(previewError.message, 320)
    const field = cleanText(previewError.field, 40)
    const stepIndex = typeof previewError.stepIndex === "number" && Number.isSafeInteger(previewError.stepIndex) && previewError.stepIndex >= 0
      ? previewError.stepIndex
      : null
    const params = previewError.parameters && typeof previewError.parameters === "object" && !Array.isArray(previewError.parameters)
      ? (previewError.parameters as Record<string, unknown>)
      : null
    const stepKind = params ? cleanText(params.kind, 32) : ""
    const where = stepIndex !== null ? `（步骤 #${stepIndex + 1}${stepKind ? ` ${stepKind}` : ""}）` : ""
    const mergeHint = field === "merge" || stepKind === "merge"
      ? "（若多表连续 merge 存在同名非键列如「省份」「年份」，第 2 次及后续 merge 须显式传入不同 suffixes 如 [\"\", \"_2\"] 避免 *_right 重名冲突；若键存在重复值请先用 deduplicate 去重或调整 relationship）"
      : ""
    if (msg) return redact(`${base} 预览阻断原因${where}：${msg}${mergeHint}`)
  }
  const gate = error && typeof error === "object" && "qualityGate" in error ? (error as { qualityGate?: DataQualityGateSummary }).qualityGate : undefined
  if (!gate || !Array.isArray(gate.blockers) || !gate.blockers.length) return redact(base)
  const cleanCol = (v: unknown) => typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 64) : ""
  const colList = (raw: unknown) => Array.isArray(raw) ? raw.map(cleanCol).filter(Boolean).slice(0, 8) : []
  const extras: string[] = []
  const colCheck = Array.isArray(gate.checks) ? gate.checks.find(c => c?.code === "model_columns_valid" && c?.status === "blocked") : undefined
  if (colCheck?.details && typeof colCheck.details === "object") {
    const details = colCheck.details as Record<string, unknown>
    const missing = colList(details.missingColumns)
    const invalidNum = colList(details.invalidNumericColumns)
    const invalidOther = colList(details.invalidOtherColumns)
    if (missing.length) extras.push(`缺失列：${missing.join("、")}（注意 winsor/unit/coerce_numeric/pad_code 为原地覆写，不生成新列名）`)
    if (invalidNum.length) extras.push(`非数值/非有限/全缺失列：${invalidNum.join("、")}`)
    if (invalidOther.length) extras.push(`无效分组/聚类列：${invalidOther.join("、")}`)
  }
  const blockerText = gate.blockers.map(b => String(b)).filter(Boolean).slice(0, 4).join("；")
  const detailText = extras.length ? `；${extras.join("；")}` : ""
  return redact(`${base} 质量门禁阻断：${blockerText}${detailText}`)
}

/**
 * Codex 的提示是写给开发者的英文：给用户看之前改写成中文，开发期警告不推给用户。返回 null 表示不显示。
 * 只改写已知句式；未知内容原样保留并加前缀，不吞掉信息。
 */
export function isUnsupportedImageError(message: string): boolean {
  return (
    /does not support (?:image|images|vision|multimodal)/i.test(message) ||
    /(?:image(?:s|_url)?|input_image|vision|multimodal)(?:\s+(?:input|blocks?|content|attachments?))?[^\n]{0,30}(?:is |are )?(?:not supported|unsupported|only supported by certain models)/i.test(message) ||
    /unsupported[^\n]{0,40}(?:image|vision|multimodal|input_image|image_url)/i.test(message) ||
    /only supports?\s+text/i.test(message) ||
    /unknown variant [`'"]?(?:image|image_url|input_image)[`'"]?/i.test(message) ||
    /invalid content (?:block )?type[^\n]{0,20}(?:image|image_url|input_image)/i.test(message) ||
    /untagged enum ChatCompletionRequest(?:User)?(?:Message)?Content/i.test(message) ||
    /当前模型不支持图片输入|不支持(?:图片|视觉|多模态)/.test(message)
  )
}

function shortProviderLabel(providerId?: string): string | undefined {
  if (!providerId) return undefined
  const prov = resolveProviderById(providerId)
  const raw = prov?.name ?? providerId
  const paren = /[（(]([^）)]+)[）)]/.exec(raw)?.[1]?.trim()
  return paren || raw
}

/** 剥离 Codex 包装前缀、本地回环适配层 URL、request_id 与裸 JSON 外壳。 */
export function stripInternalAdapterNoise(raw: string): string {
  let s = String(raw ?? "").trim()
  s = s.replace(/^unexpected status\s+\d{3}(?:\s+[A-Za-z -]+)?:\s*/i, "")
  s = s.replace(/,?\s*url:\s*https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/[^\s,)]+/gi, "").trim()
  s = s.replace(/\s*for url \(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+[^)]*\)/gi, "").trim()
  s = s.replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/[^\s,)]*)?/gi, "").trim()
  const jsonStart = s.indexOf("{")
  if (jsonStart >= 0) {
    const candidate = s.slice(jsonStart)
    try {
      const parsed = JSON.parse(candidate) as Record<string, any>
      const errObj = parsed && typeof parsed.error === "object" && parsed.error !== null ? parsed.error : parsed
      const extracted = typeof errObj?.message === "string" && errObj.message.trim()
        ? errObj.message.trim()
        : typeof errObj?.code === "string" && errObj.code.trim()
          ? errObj.code.trim()
          : ""
      if (extracted) s = extracted
    } catch { /* 非完整 JSON 时保留清理后的文本 */ }
  }
  s = s.replace(/\s*\(request_id:\s*[^)]+\)/gi, "").trim()
  return redact(s)
}

function sanitizeQuestionText(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback
  return Buffer.from(value.replace(/\0/g, ""), "utf8").toString("utf8")
}

export function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return null
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "string") return sanitizeQuestionText(value)
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, depth + 1))
  if (typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      const cleanKey = sanitizeQuestionText(k)
      if (cleanKey === "__proto__" || cleanKey === "constructor" || cleanKey === "prototype") continue
      Object.defineProperty(out, cleanKey, { value: sanitizeJsonValue(v, depth + 1), enumerable: true, writable: true, configurable: true })
    }
    return out
  }
  return null
}

/** 归一化模型发来的 requestUserInput 问题列表，确保 100% 满足 answer-receipts 强校验，杜绝“能渲染却永不通过提交”的死锁。 */
export function normalizeUserInputQuestions(rawQuestions: unknown): InteractionQuestion[] {
  if (!Array.isArray(rawQuestions)) return []
  const usedIds = new Set<string>()
  const out: InteractionQuestion[] = []
  for (const item of rawQuestions) {
    if (out.length >= 64) break
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const q = item as Record<string, unknown>
    const idx = out.length + 1
    const rawId = sanitizeQuestionText(q.id)
    let id = rawId.trim() ? rawId : `q${idx}`
    if (usedIds.has(id)) {
      let suffix = 2
      while (usedIds.has(`${id}_${suffix}`)) suffix++
      id = `${id}_${suffix}`
    }
    usedIds.add(id)
    const rawHeader = sanitizeQuestionText(q.header)
    const header = rawHeader.trim() ? rawHeader : `问题 ${idx}`
    const rawQuestion = sanitizeQuestionText(q.question)
    const question = rawQuestion.trim() ? rawQuestion : header
    const rawOpts = Array.isArray(q.options) ? q.options : []
    const options: { label: string; description: string }[] = []
    const recSuffixRe = /\s*(?:（推荐）|\(推荐\)|\(Recommended\))\s*$/i
    let seenRecommended = false
    for (const opt of rawOpts) {
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) continue
      const o = opt as Record<string, unknown>
      let rawLabel = sanitizeQuestionText(o.label)
      if (!rawLabel.trim()) continue
      if (recSuffixRe.test(rawLabel)) {
        if (seenRecommended) {
          rawLabel = rawLabel.replace(recSuffixRe, "").trim()
          if (!rawLabel) continue
        } else {
          seenRecommended = true
        }
      }
      const description = sanitizeQuestionText(o.description)
      options.push({ label: rawLabel, description })
    }
    const isOther = options.length === 0 ? true : !!q.isOther
    const card = q.card && typeof q.card === "object" && !Array.isArray(q.card)
      ? (sanitizeJsonValue(q.card) as InteractionQuestion["card"])
      : undefined
    out.push({ id, header, question, isOther, options, ...(card ? { card } : {}) })
  }
  return out
}

export function classifyNotice(
  message: string | undefined,
  final: boolean,
  binding?: { provider?: string; model?: string },
): { message: string; meta: NoticeMeta } | null {
  const m = String(message ?? "").trim()
  const providerId = binding?.provider
  const providerName = shortProviderLabel(providerId)
  const modelId = binding?.model
  const baseMeta = {
    ...(providerId ? { providerId } : {}),
    ...(providerName ? { providerName } : {}),
    ...(modelId ? { model: modelId } : {}),
  }
  if (!m) {
    if (!final) return null
    return { message: "运行出错", meta: { ...baseMeta, category: "general", title: "运行出错", retryable: true } }
  }
  if (/^Under-development features enabled/i.test(m)) return null
  const re = /^Reconnecting\.{3}\s*(\d+)\/(\d+)/i.exec(m)
  if (re) {
    const text = `模型服务暂时没有响应，正在自动重试（${re[1]}/${re[2]}）`
    return { message: text, meta: { ...baseMeta, category: "upstream_server_error", title: text, retryable: false } }
  }
  if (/content[_\s-]?filter|已拦截或拒绝本次响应/i.test(m)) {
    const title = providerName ? `${providerName} 安全策略拦截了本次响应` : "模型服务拦截了本次响应"
    const detail = "本次输出触发了上游内容安全策略或模型拒答，已停止自动重试。请调整表述或切换其他模型后再试。"
    return { message: `${title}。${detail}`, meta: { ...baseMeta, category: "general", title, detail, retryable: false } }
  }
  if (/\b402\b|payment required|insufficient[_\s-]?(?:balance|quota)|account[\s_-]?suspen(?:ded|sion|d)|billing|arrears|overdue|out of credits|余额不足|额度不足|欠费|账号(?:已)?(?:暂停|停用)/i.test(m)) {
    const isSuspended = /account[\s_-]?suspen(?:ded|sion|d)|账号(?:已)?(?:暂停|停用)/i.test(m)
    const title = providerName
      ? (isSuspended ? `${providerName} 账号已暂停或额度不足` : `${providerName} 账户余额不足`)
      : (isSuspended ? "模型账号已暂停或额度不足" : "模型账户余额不足")
    const detail = "当前模型服务账号受限或额度已用尽，请前往服务商控制台检查状态，或切换其他可用模型。"
    return { message: `${title}。${detail}`, meta: { ...baseMeta, category: "insufficient_balance", title, detail, retryable: false } }
  }
  if (/\b401\b|\b403\b|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication|forbidden|permission[_\s-]?denied/i.test(m)) {
    const title = providerName ? `${providerName} 密钥无效或无权限` : "模型密钥无效或已过期（401）"
    const detail = "请在模型设置里检查并更新密钥，或切换其他已配置的模型。"
    return { message: "模型密钥无效或已过期（401），请在模型设置里更新。", meta: { ...baseMeta, category: "auth_failed", title, detail, retryable: false } }
  }
  if (/rate limit|\b429\b|too many requests/i.test(m)) {
    const title = providerName ? `${providerName} 请求限流` : "模型服务限流"
    const detail = "自动重试后仍然失败。请稍后点“重试”，或切换其他模型。"
    return { message: "模型服务限流，自动重试后仍然失败。请稍后再试。", meta: { ...baseMeta, category: "rate_limited", title, detail, retryable: true } }
  }
  if (/context window|context length|maximum context|context limit|input (?:is )?too long|prompt is too long/i.test(m)) {
    const text = "对话超出了模型的上下文长度。可以新建研究，或让模型先压缩较早的内容。"
    return { message: text, meta: { ...baseMeta, category: "context_overflow", title: "超出模型上下文长度", detail: "可以新建研究，或让模型先压缩较早的内容。", retryable: false } }
  }
  if (isUnsupportedImageError(m)) {
    const text = "当前模型不支持图片理解（非多模态模型）。请切换到支持视觉的模型后点“重试”，或点消息下方的“换个设定重做”仅发送文字。"
    return { message: text, meta: { ...baseMeta, category: "unsupported_image", title: "当前模型不支持图片输入", detail: "请切换到支持视觉的模型后点“重试”，或点消息下方的“换个设定重做”仅发送文字。", retryable: true } }
  }
  if (/\b404\b|model[_\s-]?not[_\s-]?found|does not exist|unknown model/i.test(m)) {
    const title = modelId ? `模型 ${modelId} 不可用` : "当前模型不可用"
    const detail = "模型服务未找到该模型，请切换其他模型或在模型设置中刷新模型列表。"
    return { message: `${title}。${detail}`, meta: { ...baseMeta, category: "model_unavailable", title, detail, retryable: false } }
  }
  if (/模型服务返回\s*400\b|\bstatus\s+400\b|\b400\s+bad request\b|invalid[_\s-]?request[_\s-]?error/i.test(m)) {
    const title = providerName ? `${providerName} 拒绝了本次请求参数（400）` : "模型服务拒绝了本次请求参数（400）"
    const detail = "当前上下文消息或工具参数可能与该模型不兼容。可点“重试”、切换其他模型，或新建研究后再试。"
    return { message: `${title}。${detail}`, meta: { ...baseMeta, category: "invalid_request", title, detail, retryable: true } }
  }
  if (/无法连接模型服务|upstream_unreachable|enotfound|econnrefused|enetunreach|ehostunreach|etimedout|socket hang up|tls|certificate|proxy|unable to connect|fetch failed/i.test(m)) {
    const title = "无法连接模型服务（网络或代理异常）"
    const detail = "本机数据与已有结果安全保留。请检查网络连接或代理设置，联网恢复后点“重试”或切换本地模型。"
    return { message: `${title}。${detail}`, meta: { ...baseMeta, category: "network_unreachable", title, detail, retryable: true } }
  }
  if (/high demand|temporary errors|stream disconnected|error sending request|internal server error|status 5\d\d|\b50[0234]\b/i.test(m)) {
    const title = providerName ? `${providerName} 服务暂时不可用` : "模型服务暂时不可用"
    const detail = "自动重试后仍然失败。可以稍后点“重试”，或切换其他模型。"
    return { message: "模型服务出错，自动重试后仍然失败。可以稍后点“重试”，或在模型设置里测试连接。", meta: { ...baseMeta, category: "upstream_server_error", title, detail, retryable: true } }
  }
  const cleaned = stripInternalAdapterNoise(m)
  if (/[\u4e00-\u9fff]/.test(cleaned)) {
    return { message: cleaned, meta: { ...baseMeta, category: "general", title: cleaned, retryable: final } }
  }
  const fallback = redact(`模型服务报错：${cleaned}`)
  return { message: fallback, meta: { ...baseMeta, category: "general", title: fallback, retryable: final } }
}

export function humanizeNotice(message: string | undefined, final: boolean): string | null {
  return classifyNotice(message, final)?.message ?? null
}

export const SAMPLE_DROP_APPROVE_LABEL = "确认大比例删样并继续交付"
export const STATSPAI_APPROVE_LABEL = "确认并继续交付"
export const MAX_DELIVERY_CONFIRM_REFUSALS_PER_TURN = 2
export const DELIVERY_REFUSAL_STOP_DIRECTIVE =
  "用户已明确拒绝本次交付确认，严禁重复调用 research_deliver 或 research_spec 重试；请立即向用户说明原因与替代选项并结束本回合。"

export function formatDeliveryConfirmRefusal(kind: "sample_drop" | "statspai_unverified", circuitTripped = false): string {
  const subject = kind === "sample_drop"
    ? "超过 30% 的大比例删样"
    : "使用暂无与 Stata/R 对数记录的方法"
  if (circuitTripped) {
    return `交付被拒绝（熔断拦截）：本回合内用户已明确拒绝确认${subject}达 ${MAX_DELIVERY_CONFIRM_REFUSALS_PER_TURN} 次，系统已停止重复弹窗。${DELIVERY_REFUSAL_STOP_DIRECTIVE}`
  }
  return `交付被拒绝：用户未确认${subject}。${DELIVERY_REFUSAL_STOP_DIRECTIVE}`
}

export function buildSampleDropConfirmQuestion(drop: { startRows: number; finalRows: number; dropRatio: number }): InteractionQuestion {
  const pct = Math.round(drop.dropRatio * 10000) / 100
  return {
    id: "sample_drop_confirm",
    header: "确认大比例删样",
    question: `当前样本清洗/筛选后从 ${drop.startRows} 行降至 ${drop.finalRows} 行（流失 ${pct}%，超过 30% 阈值）。请确认是否接受该样本删减并继续正式交付？`,
    isOther: false,
    options: [
      { label: SAMPLE_DROP_APPROVE_LABEL, description: "确认已知悉样本流失比例并放行交付" },
      { label: "拒绝，取消该操作", description: "不同意大比例删样，拒绝本次交付" },
    ],
    card: {
      title: "大比例删样确认",
      rows: [
        { label: "原始样本行数", value: String(drop.startRows) },
        { label: "保留样本行数", value: String(drop.finalRows) },
        { label: "流失比例", value: `${pct}%` },
      ],
    },
  }
}

export function buildStatspaiUnverifiedConfirmQuestion(unverified: string[]): InteractionQuestion {
  const fnList = unverified.join("、") || "动态调用"
  return {
    id: "statspai_unverified_confirm",
    header: "确认使用暂无对数记录的方法",
    question: `本次结果用到了暂无与 Stata/R 对数记录的方法：${fnList}。结果会标为需人工复核，是否继续交付？`,
    isOther: false,
    options: [
      { label: STATSPAI_APPROVE_LABEL, description: "知悉该方法暂无 Stata/R 对数记录并放行交付" },
      { label: "取消交付", description: "拒绝使用暂无对数记录的方法，取消本次交付" },
    ],
  }
}

/** 校验 Gateway 自有封闭选项确认卡（isOther: false 且含非空 options）的回答必须命中给定选项，防止自由文本被静默误判为拒绝。 */
export function validateClosedToolCardAnswers(
  interaction: { questions: InteractionQuestion[] },
  answers: Record<string, string[]>,
): string | null {
  for (const q of interaction.questions) {
    if (q.isOther !== false || q.options.length === 0) continue
    const allowed = new Set(q.options.map((o) => o.label.trim()).filter(Boolean))
    if (allowed.size === 0) continue
    const vals = Object.hasOwn(answers, q.id) ? answers[q.id]! : []
    if (vals.length !== 1 || !allowed.has(vals[0]!.trim())) {
      return `确认项「${q.header || q.id}」不支持自定义文本或空选，请从给定选项中选择一项（可选：${[...allowed].join(" / ")}）。`
    }
  }
  return null
}

/** 对 inputs/ 及 .ks-meta/*.read.json 生成轻量指纹（不跟随符号链接），用于用户改动输入时自动重置单回合拒绝断路器。 */
export function inputsFingerprint(inputsDir: string): string {
  if (!existsSync(inputsDir)) return ""
  const hash = createHash("sha256")
  const feedFile = (prefix: string, name: string, full: string) => {
    try {
      const st = lstatSync(full, { bigint: true })
      if (!st.isFile() || st.isSymbolicLink()) return
      hash.update(`${prefix}:${name}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}\n`)
      if (st.size <= 65_536n) hash.update(readFileSync(full))
    } catch {}
  }
  try {
    for (const name of readdirSync(inputsDir).sort()) {
      if (name.startsWith(".")) continue
      feedFile("in", name, path.join(inputsDir, name))
    }
  } catch {}
  const metaDir = path.join(inputsDir, ".ks-meta")
  try {
    if (existsSync(metaDir) && !lstatSync(metaDir).isSymbolicLink()) {
      for (const name of readdirSync(metaDir).sort()) {
        if (!name.endsWith(".read.json")) continue
        feedFile("read", name, path.join(metaDir, name))
      }
    }
  } catch {}
  return hash.digest("hex").slice(0, 16)
}

/** 单回合交付确认重复拒绝断路器：按 (threadId, turnScope, ackKey) 计数，跨回合或改主规格/输入自动重置。 */
export class DeliveryConfirmRefusalGuard {
  private counts = new Map<string, Map<string, number>>()
  constructor(private readonly maxRefusals = MAX_DELIVERY_CONFIRM_REFUSALS_PER_TURN) {}
  private composite(scope: string, ackKey: string) { return `${scope}|${ackKey}` }
  count(threadId: string, scope: string, ackKey: string): number {
    return this.counts.get(threadId)?.get(this.composite(scope, ackKey)) ?? 0
  }
  isTripped(threadId: string, scope: string, ackKey: string): boolean {
    return this.count(threadId, scope, ackKey) >= this.maxRefusals
  }
  recordRefusal(threadId: string, scope: string, ackKey: string): number {
    let bucket = this.counts.get(threadId)
    if (!bucket) {
      bucket = new Map()
      this.counts.set(threadId, bucket)
    }
    const key = this.composite(scope, ackKey)
    const next = (bucket.get(key) ?? 0) + 1
    bucket.set(key, next)
    return next
  }
  clearKey(threadId: string, scope: string, ackKey: string) {
    const bucket = this.counts.get(threadId)
    if (!bucket) return
    bucket.delete(this.composite(scope, ackKey))
    if (bucket.size === 0) this.counts.delete(threadId)
  }
  clearThread(threadId: string) { this.counts.delete(threadId) }
  clearAll() { this.counts.clear() }
}

export const MAX_SPEC_REFUSALS_PER_TURN = 2
export const SPEC_REFUSAL_STOP_DIRECTIVE =
  "用户已多次拒绝当前主规格，请勿继续循环调用 research_spec，立即向用户说明识别/数据风险并结束本回合。"

export type SpecRefusalTripReason = "no_feedback" | "same_spec"

export function formatSpecRefusalCircuitMessage(reason: SpecRefusalTripReason): string {
  const cause = reason === "no_feedback"
    ? `本回合内用户已连续 ${MAX_SPEC_REFUSALS_PER_TURN} 次拒绝主规格且未提供修改意见`
    : `本回合内同一主规格已被用户拒绝 ${MAX_SPEC_REFUSALS_PER_TURN} 次`
  return `主规格提交被拦截（熔断保护）：${cause}。${SPEC_REFUSAL_STOP_DIRECTIVE}`
}

/** 计算主规格对象的规范化确定性指纹，用于识别同回合内重复提交的完全相同规格。 */
export function specFingerprint(spec: unknown): string {
  const canonicalize = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v
    if (Array.isArray(v)) return v.map(canonicalize)
    const obj = v as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(obj).sort()) {
      if (obj[k] !== undefined) out[k] = canonicalize(obj[k])
    }
    return out
  }
  return createHash("sha256").update(JSON.stringify(canonicalize(spec))).digest("hex").slice(0, 16)
}

type SpecRefusalBucket = {
  scope: string
  noFeedbackStreak: number
  byFingerprint: Map<string, number>
}

/** 单回合主规格连续拒签断路器：连续 2 次无意见拒签或同一规格指纹重复拒签 2 次后拦截第 3 次；新回合/清理/新意见+改新规格自动重置。 */
export class SpecRefusalGuard {
  private states = new Map<string, SpecRefusalBucket>()
  constructor(private readonly maxRefusals = MAX_SPEC_REFUSALS_PER_TURN) {}

  private bucketFor(threadId: string, scope: string): SpecRefusalBucket | undefined {
    const existing = this.states.get(threadId)
    if (!existing || existing.scope !== scope) return undefined
    return existing
  }

  checkTripped(threadId: string, scope: string, specFp: string): SpecRefusalTripReason | null {
    const bucket = this.bucketFor(threadId, scope)
    if (!bucket) return null
    if (bucket.noFeedbackStreak >= this.maxRefusals) return "no_feedback"
    if ((bucket.byFingerprint.get(specFp) ?? 0) >= this.maxRefusals) return "same_spec"
    return null
  }

  recordRefusal(
    threadId: string,
    scope: string,
    specFp: string,
    hasFeedback: boolean,
  ): { noFeedbackStreak: number; sameSpecCount: number; tripped: SpecRefusalTripReason | null } {
    let bucket = this.bucketFor(threadId, scope)
    if (!bucket) {
      bucket = { scope, noFeedbackStreak: 0, byFingerprint: new Map() }
      this.states.set(threadId, bucket)
    }
    bucket.noFeedbackStreak = hasFeedback ? 0 : bucket.noFeedbackStreak + 1
    const sameSpecCount = (bucket.byFingerprint.get(specFp) ?? 0) + 1
    bucket.byFingerprint.set(specFp, sameSpecCount)
    const tripped: SpecRefusalTripReason | null =
      bucket.noFeedbackStreak >= this.maxRefusals
        ? "no_feedback"
        : sameSpecCount >= this.maxRefusals
          ? "same_spec"
          : null
    return { noFeedbackStreak: bucket.noFeedbackStreak, sameSpecCount, tripped }
  }

  clearThread(threadId: string) { this.states.delete(threadId) }
  clearAll() { this.states.clear() }
}
