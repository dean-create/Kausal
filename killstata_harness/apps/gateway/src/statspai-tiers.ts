import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { paths } from "./config"

export type StatspaiTier = 0 | 1 | 2 | 3

export type StatspaiCatalogMethod = {
  id: string
  family: string
  familyLabel: string
  fn: string
  companions?: string[]
  label: string
  methodKind: string
  assumptions: string[]
  requiredDiagnostics: string[]
  admitted: boolean
  admissionTest?: string
  preferredImpl: string
  verifier: { impl: string; independent: boolean; note?: string } | null
  citation: string
  upstreamStatus: string
  tier: 1 | 2 | 3
  admittedVersion?: string | null
}

export type StatspaiCatalog = {
  schema: "kausal_statspai_catalog"
  version: number
  statspaiVersion: string
  registry: Record<string, { status: string; category: string }>
  methods: StatspaiCatalogMethod[]
  overlapPreferred?: Record<string, string>
  violationTemplates: Record<string, string>
}

export type StatspaiCallEntry = { name: string; line: number }
export type StatspaiDynamicEntry = { line: number; reason: string }

export type StatspaiClassification = {
  maxTier: StatspaiTier
  functions: string[]
  unverified: string[]
  helpers: string[]
}

const EXEMPT_CATEGORIES = new Set(["output", "utils", "workflow", "power", "dag"])
// 仅对明确核实为非估计只读辅助/空间权重构造器的未登记名称放行（fail-closed：其余未登记函数如 sp.causal / bayesian_synth 一律按第 3 档处理）
const EXEMPT_UNREGISTERED_HELPERS = new Set([
  "mpdta",
  "list_datasets",
  "load_dataset",
  "W",
  "queen_weights",
  "rook_weights",
  "knn_weights",
  "distance_weights",
  "kernel_weights",
  "block_weights",
])

let cachedCatalog: { path: string; mtimeMs: number; data: StatspaiCatalog } | null = null

export function loadStatspaiCatalog(catalogPath = path.join(paths.harnessRoot, "config", "statspai-catalog.json")): StatspaiCatalog | null {
  if (!existsSync(catalogPath)) return null
  try {
    const mtimeMs = statSync(catalogPath).mtimeMs
    if (cachedCatalog && cachedCatalog.path === catalogPath && cachedCatalog.mtimeMs === mtimeMs) {
      return cachedCatalog.data
    }
    const parsed = JSON.parse(readFileSync(catalogPath, "utf8")) as StatspaiCatalog
    if (parsed?.schema !== "kausal_statspai_catalog" || typeof parsed.registry !== "object" || !Array.isArray(parsed.methods)) {
      return null
    }
    cachedCatalog = { path: catalogPath, mtimeMs, data: parsed }
    return parsed
  } catch {
    return null
  }
}

export function classifyStatspaiCalls(
  calls: StatspaiCallEntry[],
  dynamic: StatspaiDynamicEntry[],
  catalog = loadStatspaiCatalog(),
): StatspaiClassification {
  let maxTier: StatspaiTier = 0
  const functions: string[] = []
  const seenFn = new Set<string>()
  const unverified: string[] = []
  const seenUnverified = new Set<string>()
  const helpers: string[] = []
  const seenHelper = new Set<string>()

  const bump = (t: StatspaiTier) => {
    if (t > maxTier) maxTier = t
  }
  const addFn = (name: string) => {
    if (!seenFn.has(name)) {
      seenFn.add(name)
      functions.push(name)
    }
  }
  const addUnverified = (name: string) => {
    if (!seenUnverified.has(name)) {
      seenUnverified.add(name)
      unverified.push(name)
    }
  }
  const addHelper = (name: string) => {
    if (!seenHelper.has(name)) {
      seenHelper.add(name)
      helpers.push(name)
    }
  }

  const methodTierByFn = new Map<string, 1 | 2 | 3>()
  if (catalog) {
    for (const m of catalog.methods) {
      methodTierByFn.set(m.fn, m.tier)
      for (const comp of m.companions ?? []) {
        methodTierByFn.set(comp, m.tier)
      }
    }
  }

  for (const call of calls) {
    const name = typeof call?.name === "string" ? call.name.trim() : ""
    if (!name) continue
    if (!catalog) {
      // 目录缺失时 fail-closed 按 3 档处理
      addFn(name)
      addUnverified(name)
      bump(3)
      continue
    }
    const overrideTier = methodTierByFn.get(name)
    if (overrideTier !== undefined) {
      addFn(name)
      bump(overrideTier)
      if (overrideTier === 3) addUnverified(name)
      continue
    }
    const reg = Object.hasOwn(catalog.registry, name) ? catalog.registry[name] : undefined
    if (!reg) {
      if (EXEMPT_UNREGISTERED_HELPERS.has(name)) {
        addHelper(name)
      } else {
        addFn(name)
        bump(3)
        addUnverified(name)
      }
      continue
    }
    if (EXEMPT_CATEGORIES.has(reg.category)) {
      addHelper(name)
      continue
    }
    addFn(name)
    if (reg.status === "certified") {
      bump(2)
    } else {
      bump(3)
      addUnverified(name)
    }
  }

  if (dynamic.length > 0) {
    bump(3)
    for (const d of dynamic) {
      const tag = typeof d?.reason === "string" && d.reason.trim() ? d.reason.trim() : "动态调用"
      addUnverified(tag)
    }
  }

  return { maxTier, functions, unverified, helpers }
}

/** 仅用 StatsPAI violation 条目的 `test` 字段匹配中文模板；`kind` 不得命中，未知 `test` 不进入 notes。 */
export function translateStatspaiViolations(
  violations: unknown,
  templates = loadStatspaiCatalog()?.violationTemplates ?? {},
): string[] {
  if (!Array.isArray(violations) || !templates || typeof templates !== "object") return []
  const notes: string[] = []
  const seen = new Set<string>()
  for (const item of violations) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const testKey = (item as Record<string, unknown>).test
    if (typeof testKey !== "string" || !testKey.trim()) continue
    if (!Object.hasOwn(templates, testKey)) continue
    const msg = templates[testKey]
    if (typeof msg === "string" && msg.trim() && !seen.has(msg)) {
      seen.add(msg)
      notes.push(msg)
    }
  }
  return notes
}

export const STATSPAI_CATEGORY_LABELS: Record<string, string> = {
  agent: "智能体辅助",
  assimilation: "数据同化",
  bartik: "份额移动工具变量（Bartik）",
  bayes: "贝叶斯计量",
  causal: "因果推断",
  causal_discovery: "因果发现",
  causal_llm: "大模型因果",
  causal_rl: "因果强化学习",
  causal_text: "文本因果推断",
  censoring: "删失与样本选择",
  conformal_causal: "共形因果推断",
  dag: "有向无环图（DAG）",
  decomposition: "分解分析（Oaxaca 等）",
  diagnostics: "模型诊断与检验",
  epi: "流行病学因果",
  experimental: "实验设计与分析",
  fairness: "算法公平性",
  forest: "因果森林与异质性",
  frontier: "随机前沿与效率（SFA/DEA）",
  gformula: "G-公式与动态处理",
  inference: "统计推断与标准误",
  interference: "溢出与网络干扰",
  longitudinal: "纵向数据与生存",
  mediation: "因果中介分析",
  mendelian: "孟德尔随机化",
  missing: "缺失数据处理",
  multivariate: "多元统计分析",
  network: "网络计量",
  neural_causal: "神经因果模型",
  nonparametric: "非参数与半参数",
  ope: "离线策略评估（OPE）",
  other: "其他方法",
  output: "表格与结果输出",
  panel: "面板数据模型",
  plots: "统计绘图",
  postestimation: "估计后检验与边际效应",
  power: "功效与样本量",
  regression: "线性与广义回归",
  robustness: "稳健性与敏感性",
  smart: "智能方法推荐",
  spatial: "空间计量",
  structural: "结构计量模型",
  surrogate: "代理指标",
  survey: "抽样调查加权",
  survival: "生存与持续期分析",
  synth: "合成控制",
  target_trial: "目标试验模拟",
  timeseries: "时间序列与宏观",
  transport: "外部有效性迁移",
  utils: "数据与辅助工具",
  validation: "交叉验证与核验",
  workflow: "研究工作流",
}

export type StatspaiAgentCardFailureMode = {
  symptom?: string
  remedy?: string
  exception?: string
  alternative?: string
}

export type StatspaiAgentCardSignature = {
  name?: string
  description?: string
  parameters?: {
    required?: string[]
    properties?: Record<string, { default?: unknown; type?: string; description?: string }>
  }
}

export type StatspaiAgentCardReturns = {
  class?: string
  description?: string
  fields?: Record<string, string>
}

export type StatspaiAgentCard = {
  name: string
  category?: string
  description?: string
  example?: string
  assumptions?: string[]
  failure_modes?: Array<string | StatspaiAgentCardFailureMode>
  limitations?: string[]
  reference?: string
  returns?: StatspaiAgentCardReturns | string
  signature?: StatspaiAgentCardSignature | string
  validation_status?: string
  alternatives?: string[]
}

export type UnifiedMethodEntry = {
  id: string
  fn: string
  label: string
  family: string
  familyLabel: string
  category: string
  tier: 1 | 2 | 3
  validationStatus: string
  signature: string
  description: string
  example: string
  assumptions: string[]
  requiredDiagnostics: string[]
  failureModes: string[]
  preferredImpl: string
  companions: string[]
  citation: string
  returnSummary?: string
  returnFields?: string[]
  limitations?: string[]
}

let cachedAgentCards: { path: string; mtimeMs: number; data: StatspaiAgentCard[] } | null = null

export function resolveStatspaiAgentCardsPath(pythonPath = paths.python): string | null {
  if (!pythonPath) return null
  const binDir = path.dirname(pythonPath)
  const venvRoot = path.dirname(binDir)
  // Windows: <venv>/Lib/site-packages/statspai/schemas/agent_cards.json
  const winCandidate = path.join(venvRoot, "Lib", "site-packages", "statspai", "schemas", "agent_cards.json")
  if (existsSync(winCandidate)) return winCandidate
  // POSIX: <venv>/lib/python*/site-packages/statspai/schemas/agent_cards.json
  const libDir = path.join(venvRoot, "lib")
  if (existsSync(libDir)) {
    try {
      const pyDirs = readdirSync(libDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith("python"))
        .map((d) => d.name)
        .sort()
        .reverse()
      for (const pyDir of pyDirs) {
        const candidate = path.join(libDir, pyDir, "site-packages", "statspai", "schemas", "agent_cards.json")
        if (existsSync(candidate)) return candidate
      }
    } catch {
      return null
    }
  }
  return null
}

export function loadStatspaiAgentCards(pythonPath = paths.python): StatspaiAgentCard[] {
  const cardsPath = resolveStatspaiAgentCardsPath(pythonPath)
  if (!cardsPath) return []
  try {
    const mtimeMs = statSync(cardsPath).mtimeMs
    if (cachedAgentCards && cachedAgentCards.path === cardsPath && cachedAgentCards.mtimeMs === mtimeMs) {
      return cachedAgentCards.data
    }
    const rawText = readFileSync(cardsPath, "utf8")
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      // Python json.dumps 可能写出非严格 RFC 8259 的 Infinity / -Infinity / NaN 数值字面量
      const sanitized = rawText.replace(/(?<=[:,\[\s])(-?Infinity|NaN)(?=[,\s\]}])/g, "null")
      parsed = JSON.parse(sanitized)
    }
    const rawList: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { cards?: unknown[] }).cards)
        ? (parsed as { cards: unknown[] }).cards
        : []
    const cards = rawList.filter(
      (item): item is StatspaiAgentCard =>
        !!item && typeof item === "object" && !Array.isArray(item) && typeof (item as { name?: unknown }).name === "string" && (item as { name: string }).name.trim().length > 0,
    )
    cachedAgentCards = { path: cardsPath, mtimeMs, data: cards }
    return cards
  } catch {
    return []
  }
}

const PRIORITY_OPTIONAL_PARAMS = new Set([
  "cluster", "clusters", "clustervars", "vce", "cov_type", "vcov",
  "absorb", "fe", "fixed_effects", "effects",
  "n_boot", "n_reps", "reps", "boot",
  "seed", "random_state",
  "ref_p", "ref_period", "base_period",
  "method", "estimator", "model",
  "covariates", "controls", "xformla",
  "robust", "weights", "weight", "alpha",
])

export function formatCardSignature(fn: string, sig: StatspaiAgentCard["signature"]): string {
  if (typeof sig === "string") return sig.trim()
  if (!sig || typeof sig !== "object") return `${fn}(...)`
  const params = sig.parameters
  if (!params || typeof params !== "object") return `${fn}(...)`
  const required = Array.isArray(params.required) ? params.required.filter((x): x is string => typeof x === "string") : []
  const props = params.properties && typeof params.properties === "object" ? params.properties : {}
  const requiredSet = new Set(required)
  const parts: string[] = []
  for (const name of required) {
    parts.push(name)
  }
  const optionalKeys = Object.keys(props).filter((k) => !requiredSet.has(k))
  const maxOptional = 18
  let selectedKeys: string[]
  if (optionalKeys.length <= maxOptional) {
    selectedKeys = optionalKeys
  } else {
    const keep = new Set<string>()
    for (const key of optionalKeys) {
      if (PRIORITY_OPTIONAL_PARAMS.has(key) && keep.size < maxOptional) keep.add(key)
    }
    for (const key of optionalKeys) {
      if (keep.size >= maxOptional) break
      keep.add(key)
    }
    selectedKeys = optionalKeys.filter((k) => keep.has(k))
  }
  for (const key of selectedKeys) {
    const def = props[key]?.default
    parts.push(def !== undefined ? `${key}=${JSON.stringify(def)}` : `${key}=...`)
  }
  if (optionalKeys.length > selectedKeys.length) {
    parts.push(`... (+${optionalKeys.length - selectedKeys.length} params)`)
  }
  return `${fn}(${parts.join(", ")})`
}

function formatCardReturns(raw: StatspaiAgentCard["returns"]): { returnSummary?: string; returnFields?: string[] } {
  if (!raw) return {}
  if (typeof raw === "string") {
    const clean = raw.replace(/\s+/g, " ").trim()
    return clean ? { returnSummary: clean.slice(0, 260) } : {}
  }
  if (typeof raw !== "object" || Array.isArray(raw)) return {}
  const cls = typeof raw.class === "string" ? raw.class.trim() : ""
  const desc = typeof raw.description === "string" ? raw.description.replace(/\s+/g, " ").trim() : ""
  const summaryRaw = cls && desc && !desc.toLowerCase().startsWith(cls.toLowerCase()) ? `${cls}: ${desc}` : (desc || cls)
  const fieldsObj = raw.fields && typeof raw.fields === "object" && !Array.isArray(raw.fields) ? raw.fields : null
  const fields: string[] = []
  if (fieldsObj) {
    for (const [k, v] of Object.entries(fieldsObj)) {
      if (!k || k.startsWith("_")) continue
      const typeLabel = typeof v === "string" && v.trim() && v.trim() !== "Any" ? ` (${v.trim().slice(0, 32)})` : ""
      fields.push(`${k}${typeLabel}`)
      if (fields.length >= 16) break
    }
  }
  return {
    ...(summaryRaw ? { returnSummary: summaryRaw.slice(0, 260) } : {}),
    ...(fields.length ? { returnFields: fields } : {}),
  }
}

function formatCardLimitations(raw: StatspaiAgentCard["limitations"]): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()).slice(0, 8)
}

function formatFailureModes(raw: StatspaiAgentCard["failure_modes"]): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim())
    } else if (item && typeof item === "object") {
      const symptom = typeof item.symptom === "string" ? item.symptom.trim() : ""
      const remedy = typeof item.remedy === "string" ? item.remedy.trim() : ""
      if (symptom && remedy) out.push(`${symptom} -> ${remedy}`)
      else if (symptom) out.push(symptom)
      else if (remedy) out.push(remedy)
    }
  }
  return out
}

function shortDescriptionLabel(fn: string, description: string): string {
  const clean = description.replace(/\s+/g, " ").trim()
  if (!clean) return fn
  const first = clean.split(/(?<=[.!?。！？])\s+/)[0] ?? clean
  const clipped = first.length > 72 ? `${first.slice(0, 69)}...` : first
  return `${fn} — ${clipped}`
}

export function loadUnifiedMethodCatalog(options?: {
  catalog?: StatspaiCatalog | null
  cards?: StatspaiAgentCard[]
}): UnifiedMethodEntry[] {
  const catalog = options?.catalog !== undefined ? options.catalog : loadStatspaiCatalog()
  const cards = options?.cards !== undefined ? options.cards : loadStatspaiAgentCards()
  const overlapPreferred = catalog?.overlapPreferred ?? {}

  const cardByFn = new Map<string, StatspaiAgentCard>()
  for (const card of cards) {
    const fn = card.name.trim()
    if (fn && !cardByFn.has(fn)) cardByFn.set(fn, card)
  }

  const overrideByFn = new Map<string, StatspaiCatalogMethod>()
  for (const m of catalog?.methods ?? []) {
    overrideByFn.set(m.fn, m)
  }

  const out: UnifiedMethodEntry[] = []
  const seenFn = new Set<string>()

  // 1. 先输出 27 项 Kausal Tier 1 中文覆盖（合并对应 agent_card 的 signature/description/example/failureModes）
  for (const m of catalog?.methods ?? []) {
    const card = cardByFn.get(m.fn)
    seenFn.add(m.fn)
    const category = card?.category || m.family || "other"
    const preferredImpl = Object.hasOwn(overlapPreferred, m.fn)
      ? overlapPreferred[m.fn]!
      : m.preferredImpl || `statspai.${m.fn}`
    const ret = formatCardReturns(card?.returns)
    const limitations = formatCardLimitations(card?.limitations)
    out.push({
      id: m.id,
      fn: m.fn,
      label: m.label,
      family: m.family,
      familyLabel: m.familyLabel,
      category,
      tier: m.tier,
      validationStatus: m.upstreamStatus || card?.validation_status || "unknown",
      signature: card ? formatCardSignature(m.fn, card.signature) : `${m.fn}(...)`,
      description: typeof card?.description === "string" ? card.description.trim() : "",
      example: typeof card?.example === "string" ? card.example.trim() : "",
      assumptions: Array.isArray(m.assumptions) && m.assumptions.length > 0
        ? m.assumptions
        : Array.isArray(card?.assumptions)
          ? card.assumptions.filter((x): x is string => typeof x === "string")
          : [],
      requiredDiagnostics: Array.isArray(m.requiredDiagnostics) ? m.requiredDiagnostics : [],
      failureModes: formatFailureModes(card?.failure_modes),
      preferredImpl,
      companions: Array.isArray(m.companions) ? m.companions : [],
      citation: m.citation || (typeof card?.reference === "string" ? card.reference.trim() : ""),
      ...ret,
      ...(limitations.length ? { limitations } : {}),
    })
  }

  // 2. 再输出其余全部 agent_cards 条目
  for (const card of cards) {
    const fn = card.name.trim()
    if (!fn || seenFn.has(fn)) continue
    seenFn.add(fn)
    const category = typeof card.category === "string" && card.category.trim() ? card.category.trim() : "other"
    const familyLabel = STATSPAI_CATEGORY_LABELS[category] ?? category
    const regStatus = catalog && Object.hasOwn(catalog.registry, fn) ? catalog.registry[fn]!.status : undefined
    const validationStatus = regStatus || (typeof card.validation_status === "string" && card.validation_status.trim() ? card.validation_status.trim() : "unknown")
    const tier: 2 | 3 = validationStatus === "certified" ? 2 : 3
    const description = typeof card.description === "string" ? card.description.trim() : ""
    const preferredImpl = Object.hasOwn(overlapPreferred, fn) ? overlapPreferred[fn]! : `statspai.${fn}`
    const ret = formatCardReturns(card.returns)
    const limitations = formatCardLimitations(card.limitations)
    out.push({
      id: `statspai_${fn}`,
      fn,
      label: shortDescriptionLabel(fn, description),
      family: category,
      familyLabel,
      category,
      tier,
      validationStatus,
      signature: formatCardSignature(fn, card.signature),
      description,
      example: typeof card.example === "string" ? card.example.trim() : "",
      assumptions: Array.isArray(card.assumptions) ? card.assumptions.filter((x): x is string => typeof x === "string") : [],
      requiredDiagnostics: [],
      failureModes: formatFailureModes(card.failure_modes),
      preferredImpl,
      companions: [],
      citation: typeof card.reference === "string" ? card.reference.trim() : "",
      ...ret,
      ...(limitations.length ? { limitations } : {}),
    })
  }

  return out
}
