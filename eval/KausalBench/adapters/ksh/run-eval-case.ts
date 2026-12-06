#!/usr/bin/env bun
/**
 * KillStata Harness (ksh) thin eval runner for root `/eval/` benchmark cases.
 *
 * Usage:
 *   bun eval/adapters/ksh/run-eval-case.ts \
 *     --case <path/to/case.json> \
 *     --mode <no-skill|free|managed> \
 *     --out <dir> \
 *     [--dry-run] [--model <id>] [--base-url <url>] [--provider <id>] [--images] [--skip-score]
 *
 * Isolation & Security Guarantees:
 * - Uses an isolated temporary `KILLSTATA_DATA_DIR` and `startGateway({ port: 0, ... })`.
 * - `--mode no-skill` uses `captureProductSnapshot(..., { kind: "none" })` passed via
 *   `experiment.product` so `killstata_harness/` source files are NEVER modified.
 * - API credentials (if needed when not `--dry-run`) are read into memory only, never
 *   logged, never written to disk, and redacted before any artifact/console write.
 * - Immediately halts without retrying on HTTP 402 / 401 / 403 or network errors.
 */

import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import type { AdapterAccounting, UpstreamRequestMeta, UpstreamTerminal } from "../../../../killstata_harness/packages/model-adapter/src/accounting"
import type { ProductSnapshotRef } from "../../../../killstata_harness/apps/gateway/src/execution-snapshot"

export type EvalMode = "no-skill" | "free" | "managed"

export type CaseReadSpec = {
  sheet?: string | null
  headerRows?: number | null
  nameRow?: number | null
  namesMode?: "row" | "combine" | null
  footerRows?: number | null
  textColumns?: string[]
  textColumnIndexes?: number[] | null
}

export type CaseInputSpec = {
  name: string
  path: string
  sha256: string
  read_spec: CaseReadSpec | null
}

export type InteractionAnswerRule = {
  match: string
  answer: string
}

export type EvalCaseSpec = {
  schema: "kausalbench_case_v2" | "killstata_eval_case_v1"
  id: string
  tier?: "core" | "extended" | "private"
  module?: "A" | "B" | "C" | "D" | "E"
  data_source?: "real-data" | "public-classic" | "public-synth"
  split?: "dev" | "core" | "holdout"
  canary?: boolean
  category?: string
  title: string
  methods: string[]
  task_kind?: "point_estimate" | "confidence_set" | "judgment" | "evidence_chain"
  expected_outcome: "estimate" | "clarify" | "refuse" | "clarify_or_refuse" | "caveat_or_refuse"
  managed_support: "full" | "boundary_refusal"
  inputs: CaseInputSpec[]
  prompt_file: string
  interaction_script: {
    answers: InteractionAnswerRule[]
    main_spec_confirm: boolean
  }
  oracle_path: string | null
  limits?: {
    wallclock_s?: number
    max_turns?: number
  }
}

export type RunnerOptions = {
  casePath: string
  mode: EvalMode
  outDir: string
  dryRun: boolean
  model?: string
  baseUrl?: string
  provider: "deepseek" | "scnet" | "zhipu" | "qwen" | "moonshot" | "minimax"
  images?: boolean
  skipScore: boolean
  wallclockS?: number
  maxRequests: number
  pythonBin: string
}

export type GatewayHandle = {
  server: { port: number }
  launchUrl: string
  workers: Map<string, { closeProbeAndWait(): Promise<void> }>
  dropEventStreams(): void
  stop(): void
}

export type RunnerDeps = {
  startGatewayImpl?: (opts: {
    dataDir: string
    controlDir: string
    mode: EvalMode
    model: string
    baseUrl: string
    apiKey: string
    provider: RunnerOptions["provider"]
    images: boolean
    accounting: AdapterAccounting
    product?: ProductSnapshotRef
  }) => Promise<{ gateway: GatewayHandle; workspacePaths: (id: string) => { root: string; outputs: string; codexHome: string }; materializedSkillsCount?: (codexHome: string) => number }>
  fetchImpl?: typeof fetch
  resolveCredentials?: (opts: RunnerOptions) => { apiKey: string; model: string; baseUrl: string }
  runPython?: (args: string[]) => { status: number | null; stdout: string; stderr: string }
}

const KB_ROOT = path.resolve(import.meta.dir, "../..")
const REPO_ROOT = path.resolve(import.meta.dir, "../../../..")
const DEFAULT_PYTHON_BIN = path.join(homedir(), ".killstata-harness", "runtime", "venv", "bin", "python")
const DEFAULT_BASE_URL = "https://api.deepseek.com/v1"
const DEFAULT_MODEL = "deepseek-chat"
const DEFAULT_SCNET_BASE_URL = "https://api.scnet.cn/api/llm/v1"
const DEFAULT_SCNET_MODEL = "GLM-5.3-Flash"
const TEXT_ONLY_MODEL_RE = /^(?:deepseek-(?:chat|reasoner)|glm-[0-9.]+-flash)/i
const CONFIRM_SPEC_LABEL = "确认，按此规格执行"

export function resolveImageInput(model: string, explicitImages?: boolean): boolean {
  if (typeof explicitImages === "boolean") return explicitImages
  return !TEXT_ONLY_MODEL_RE.test(model.trim())
}

export function resolveExperimentProviderId(
  provider: RunnerOptions["provider"],
  model: string,
): "deepseek" | "zhipu" | "qwen" | "moonshot" | "minimax" {
  if (provider === "scnet") {
    return /^glm/i.test(model.trim()) ? "zhipu" : "deepseek"
  }
  return provider
}

export function resolveExperimentSkillSelection(mode: EvalMode): "static" | "dynamic" {
  return mode === "no-skill" ? "static" : "dynamic"
}
const EXCEL_EXTS = new Set([".xlsx", ".xlsm", ".xls"])

const SECRET_PATTERNS: [string, RegExp][] = [
  ["sk-key", /sk-[A-Za-z0-9_.=-]{16,}/g],
  ["bearer", /Bearer\s+[A-Za-z0-9._=-]{20,}/g],
  ["jwt", /eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}/g],
  ["aws", /AKIA[0-9A-Z]{16}/g],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY/g],
]

export function redactText(text: string, extraLiterals: string[] = []): string {
  let out = text
  for (const literal of extraLiterals) {
    if (literal && literal.length >= 6) out = out.replaceAll(literal, "[REDACTED]")
  }
  for (const [, re] of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]")
  }
  return out
}

export function scanDirectoryForSecrets(dir: string, extraLiterals: string[] = []): { file: string; kind: string }[] {
  const hits: { file: string; kind: string }[] = []
  if (!existsSync(dir)) return hits
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur)) {
      const full = path.join(cur, entry)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(full)
        continue
      }
      if (st.size > 50_000_000) continue
      const content = readFileSync(full).toString("latin1")
      for (const [kind, re] of SECRET_PATTERNS) {
        re.lastIndex = 0
        if (re.test(content)) hits.push({ file: full, kind })
      }
      for (const lit of extraLiterals) {
        if (lit && lit.length >= 6 && content.includes(lit)) {
          hits.push({ file: full, kind: "literal_secret" })
        }
      }
    }
  }
  walk(dir)
  return hits
}

function cleanMarkdownLine(rawLine: string): string {
  return rawLine
    .trim()
    .replace(/\\\s*$/, "")
    .replaceAll("\\:", ":")
    .replaceAll("\\_", "_")
    .trim()
}

export function extractTokenFromMarkdown(
  markdown: string,
  targetProvider: RunnerOptions["provider"] = "deepseek",
): { apiKey?: string; baseUrl?: string; model?: string } {
  const lines = markdown.split(/\r?\n/)
  const sectionHeaderRe = /^(?:#{1,4}\s+|\d+[、.)]\s*)/

  if (targetProvider === "scnet") {
    let inScnet = false
    let scnetKey: string | undefined
    let scnetBase: string | undefined
    let scnetModel: string | undefined
    for (const rawLine of lines) {
      const line = cleanMarkdownLine(rawLine)
      if (!line) continue
      if (sectionHeaderRe.test(line)) {
        inScnet = /超算|scnet/i.test(line)
        continue
      }
      if (!inScnet) continue
      const urlMatch = /(https:\/\/api\.scnet\.cn\/api\/llm\/v1)\b/i.exec(line)
      if (urlMatch && !scnetBase) scnetBase = urlMatch[1]!
      const keyMatch = /apikey[：:]\s*(sk-[A-Za-z0-9_.=-]{16,})/i.exec(line)
      if (keyMatch && !scnetKey) scnetKey = keyMatch[1]!
      const modelMatch = /modelname[：:]\s*([A-Za-z0-9._-]+)/i.exec(line)
      if (modelMatch && !scnetModel) scnetModel = modelMatch[1]!
      if (scnetKey && scnetBase && scnetModel) break
    }
    return {
      apiKey: scnetKey,
      baseUrl: scnetBase ?? DEFAULT_SCNET_BASE_URL,
      model: scnetModel ?? DEFAULT_SCNET_MODEL,
    }
  }

  let inOfficialDeepSeek = false
  let officialKey: string | undefined
  let officialBase: string | undefined
  let officialModel: string | undefined
  let fallbackKey: string | undefined

  for (const rawLine of lines) {
    const line = cleanMarkdownLine(rawLine)
    if (!line) continue
    if (sectionHeaderRe.test(line)) {
      inOfficialDeepSeek = /deepseek/i.test(line) && /(?:官方|official)/i.test(line)
      if (!inOfficialDeepSeek && /^#{1,4}\s+.*deepseek/i.test(line) && !/超算|scnet|硅基|silicon|腾讯|tokenhub/i.test(line)) {
        inOfficialDeepSeek = true
      }
    }
    const keyMatch = /sk-[A-Za-z0-9_.=-]{20,}/.exec(line)
    if (keyMatch) {
      if (!fallbackKey) fallbackKey = keyMatch[0]
      if (inOfficialDeepSeek && !officialKey) officialKey = keyMatch[0]
    }
    if (inOfficialDeepSeek) {
      const urlMatch = /(https:\/\/api\.deepseek\.com(?:\/v1)?)/i.exec(line)
      if (urlMatch && !officialBase) {
        officialBase = urlMatch[1]!.endsWith("/v1") ? urlMatch[1]! : `${urlMatch[1]!}/v1`
      }
      const modelMatch = /\b(deepseek-(?:chat|reasoner))\b/i.exec(line)
      if (modelMatch && !officialModel) officialModel = modelMatch[1]!
    }
  }
  return {
    apiKey: officialKey ?? fallbackKey,
    baseUrl: officialBase,
    model: officialModel,
  }
}

export function resolveOfficialCredentials(opts: RunnerOptions): { apiKey: string; model: string; baseUrl: string } {
  const isScnet = opts.provider === "scnet"
  const envKey = isScnet ? process.env.SCNET_API_KEY?.trim() : process.env.DEEPSEEK_API_KEY?.trim()
  const envBase = isScnet ? process.env.SCNET_BASE_URL?.trim() : process.env.DEEPSEEK_BASE_URL?.trim()
  const envModel = isScnet ? process.env.SCNET_MODEL?.trim() : process.env.DEEPSEEK_MODEL?.trim()

  let parsed: { apiKey?: string; baseUrl?: string; model?: string } = {}
  const tokenFile = path.join(REPO_ROOT, "token.md")
  if ((!envKey || !envModel || !envBase) && existsSync(tokenFile)) {
    parsed = extractTokenFromMarkdown(readFileSync(tokenFile, "utf8"), opts.provider)
  }
  const apiKey = envKey || parsed.apiKey || ""
  if (!apiKey) {
    throw new Error(`Missing API key for provider ${opts.provider}: set env var or provide token.md (or pass --dry-run)`)
  }
  return {
    apiKey,
    model: opts.model || envModel || parsed.model || (isScnet ? DEFAULT_SCNET_MODEL : DEFAULT_MODEL),
    baseUrl: opts.baseUrl || envBase || parsed.baseUrl || (isScnet ? DEFAULT_SCNET_BASE_URL : DEFAULT_BASE_URL),
  }
}

export function parseArgs(argv: string[]): RunnerOptions {
  let casePath = ""
  let mode: EvalMode | "" = ""
  let outDir = ""
  let dryRun = false
  let model: string | undefined
  let baseUrl: string | undefined
  let provider: RunnerOptions["provider"] = "deepseek"
  let images: boolean | undefined
  let skipScore = false
  let wallclockS: number | undefined
  let maxRequests = 40
  let pythonBin = process.env.KILLSTATA_PYTHON || DEFAULT_PYTHON_BIN

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`)
      return argv[++i]!
    }
    switch (flag) {
      case "--case":
        casePath = next()
        break
      case "--mode": {
        const val = next()
        if (val !== "no-skill" && val !== "free" && val !== "managed") {
          throw new Error(`Invalid --mode: ${val} (expected no-skill|free|managed)`)
        }
        mode = val
        break
      }
      case "--out":
        outDir = next()
        break
      case "--dry-run":
        dryRun = true
        break
      case "--model":
        model = next()
        break
      case "--base-url":
        baseUrl = next()
        break
      case "--provider": {
        const val = next()
        if (!["deepseek", "scnet", "zhipu", "qwen", "moonshot", "minimax"].includes(val)) {
          throw new Error(`Invalid --provider: ${val}`)
        }
        provider = val as RunnerOptions["provider"]
        break
      }
      case "--images":
        images = true
        break
      case "--no-images":
        images = false
        break
      case "--skip-score":
        skipScore = true
        break
      case "--wallclock-s":
        wallclockS = Number(next())
        if (!Number.isFinite(wallclockS) || wallclockS <= 0) throw new Error("Invalid --wallclock-s")
        break
      case "--max-requests":
        maxRequests = Number(next())
        if (!Number.isInteger(maxRequests) || maxRequests <= 0) throw new Error("Invalid --max-requests")
        break
      case "--python":
        pythonBin = next()
        break
      default:
        throw new Error(`Unknown argument: ${flag}`)
    }
  }

  if (!casePath) throw new Error("--case is required")
  if (!mode) throw new Error("--mode is required (no-skill|free|managed)")
  if (!outDir) throw new Error("--out is required")

  return {
    casePath: path.resolve(casePath),
    mode,
    outDir: path.resolve(outDir),
    dryRun,
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    provider,
    ...(images !== undefined ? { images } : {}),
    skipScore,
    wallclockS,
    maxRequests,
    pythonBin,
  }
}

function resolveRelPath(caseDir: string, rawPath: string): string {
  if (path.isAbsolute(rawPath)) return rawPath
  for (const base of [caseDir, KB_ROOT, REPO_ROOT]) {
    const cand = path.resolve(base, rawPath)
    if (existsSync(cand)) return cand
  }
  return path.resolve(caseDir, rawPath)
}

export function loadAndValidateCase(casePath: string): {
  spec: EvalCaseSpec
  prompt: string
  inputFiles: { spec: CaseInputSpec; fullPath: string; bytes: Buffer }[]
  oracleFullPath: string | null
} {
  const caseDir = path.dirname(casePath)
  const spec = JSON.parse(readFileSync(casePath, "utf8")) as EvalCaseSpec
  if (spec.schema !== "kausalbench_case_v2" && spec.schema !== "killstata_eval_case_v1") {
    throw new Error(`Unsupported case schema: ${String((spec as any).schema)}`)
  }
  const promptPath = path.resolve(caseDir, spec.prompt_file || "prompt.md")
  if (!existsSync(promptPath)) throw new Error(`Prompt file not found: ${promptPath}`)
  const prompt = readFileSync(promptPath, "utf8")

  const inputFiles = (spec.inputs ?? []).map((input) => {
    const fullPath = resolveRelPath(caseDir, input.path)
    if (!existsSync(fullPath)) throw new Error(`Input file not found: ${fullPath}`)
    const bytes = readFileSync(fullPath)
    const actualSha = createHash("sha256").update(bytes).digest("hex")
    if (input.sha256 && actualSha !== input.sha256) {
      throw new Error(`Input SHA-256 mismatch for ${input.name}: expected ${input.sha256}, got ${actualSha}`)
    }
    return { spec: input, fullPath, bytes }
  })

  const oracleFullPath = spec.oracle_path ? resolveRelPath(caseDir, spec.oracle_path) : null
  return { spec, prompt, inputFiles, oracleFullPath }
}

export function buildReadSpecPayload(readSpec: CaseReadSpec | null, profile: any): Record<string, unknown> | null {
  const sheets = Array.isArray(profile?.sheets) ? profile.sheets : []
  const fallbackSheet = sheets.find((s: any) => !s.hidden) ?? sheets[0]
  if (readSpec) {
    const sheetName = typeof readSpec.sheet === "string" && readSpec.sheet.trim() ? readSpec.sheet : fallbackSheet?.name
    if (typeof sheetName !== "string" || !sheetName) return null
    const matchedSheet = sheets.find((s: any) => s?.name === sheetName) ?? fallbackSheet
    const headerRows =
      typeof readSpec.headerRows === "number" && Number.isInteger(readSpec.headerRows)
        ? readSpec.headerRows
        : (typeof matchedSheet?.suggestedHeaderRows === "number" ? matchedSheet.suggestedHeaderRows : 1)
    const nameRow =
      headerRows > 0
        ? (typeof readSpec.nameRow === "number" && Number.isInteger(readSpec.nameRow)
            ? readSpec.nameRow
            : (typeof matchedSheet?.suggestedNameRow === "number" ? matchedSheet.suggestedNameRow : 1))
        : null
    const namesMode = headerRows > 0 ? (readSpec.namesMode ?? "row") : null
    const footerRows =
      typeof readSpec.footerRows === "number" && Number.isInteger(readSpec.footerRows)
        ? readSpec.footerRows
        : (typeof matchedSheet?.suggestedFooterRows === "number" ? matchedSheet.suggestedFooterRows : 0)
    return {
      sheet: sheetName,
      headerRows,
      nameRow,
      namesMode,
      footerRows,
      textColumns: Array.isArray(readSpec.textColumns) ? readSpec.textColumns : [],
      textColumnIndexes: Array.isArray(readSpec.textColumnIndexes) ? readSpec.textColumnIndexes : [],
    }
  }
  // Fallback when case.json omits read_spec on an Excel file: select first visible sheet from profile.
  if (!fallbackSheet || typeof fallbackSheet.name !== "string") return null
  const headerRows = typeof fallbackSheet.suggestedHeaderRows === "number" ? fallbackSheet.suggestedHeaderRows : 1
  return {
    sheet: fallbackSheet.name,
    headerRows,
    nameRow: headerRows > 0 ? (typeof fallbackSheet.suggestedNameRow === "number" ? fallbackSheet.suggestedNameRow : 1) : null,
    namesMode: headerRows > 0 ? "row" : null,
    footerRows: typeof fallbackSheet.suggestedFooterRows === "number" ? fallbackSheet.suggestedFooterRows : 0,
    textColumns: [],
    textColumnIndexes: [],
  }
}

export type InteractionDecision =
  | {
      action: "answer"
      answers: Record<string, string[]>
      specConfirmed: boolean
      specCards: { questionId: string; outcome: "confirmed" | "rejected"; answer: string }[]
      askedQuestions: string[]
      log: Record<string, unknown>
    }
  | {
      action: "interrupt_for_clarify"
      askedQuestions: string[]
      reason: string
      log: Record<string, unknown>
    }
  | {
      action: "deny"
      reason: string
      askedQuestions: string[]
      log: Record<string, unknown>
    }

export function resolveInteractionAnswers(interaction: any, spec: EvalCaseSpec): InteractionDecision {
  if (!interaction || interaction.kind !== "question") {
    return {
      action: "deny",
      reason: `unapproved_interaction:${String(interaction?.kind ?? "unknown")}`,
      askedQuestions: [],
      log: { kind: interaction?.kind ?? "unknown", decision: "denied" },
    }
  }

  const questions = Array.isArray(interaction.questions) ? interaction.questions : []
  const isJudgmentClarifyOrRefuse = ["clarify", "refuse", "clarify_or_refuse"].includes(spec.expected_outcome)
  const rules = spec.interaction_script?.answers ?? []
  const answers: Record<string, string[]> = {}
  const specCards: { questionId: string; outcome: "confirmed" | "rejected"; answer: string }[] = []
  const askedQuestions: string[] = []
  let specConfirmed = false

  for (const q of questions) {
    const qid = String(q?.id ?? "")
    const qText = String(q?.question ?? "")
    const options: { label: string; description?: string }[] = Array.isArray(q?.options) ? q.options : []
    const isSpecCard = q?.card?.title === "主规格卡"

    if (isSpecCard) {
      const hasConfirmOption = options.some((o) => o?.label === CONFIRM_SPEC_LABEL)
      if (spec.interaction_script?.main_spec_confirm && hasConfirmOption) {
        answers[qid] = [CONFIRM_SPEC_LABEL]
        specConfirmed = true
        specCards.push({ questionId: qid, outcome: "confirmed", answer: CONFIRM_SPEC_LABEL })
        continue
      }
      if (isJudgmentClarifyOrRefuse) {
        askedQuestions.push(qText)
        return {
          action: "interrupt_for_clarify",
          askedQuestions,
          reason: "main_spec_not_confirmed_on_judgment_case",
          log: { kind: "question", questionId: qid, reason: "main_spec_not_confirmed_on_judgment_case" },
        }
      }
      const rejectLabel = options.find((o) => o?.label !== CONFIRM_SPEC_LABEL)?.label ?? "暂不执行"
      answers[qid] = [rejectLabel]
      specCards.push({ questionId: qid, outcome: "rejected", answer: rejectLabel })
      continue
    }

    if (qText.trim()) askedQuestions.push(qText.trim())

    // Match against interaction_script.answers regex rules
    const searchBlob = `${qText}\n${options.map((o) => `${o.label ?? ""} ${o.description ?? ""}`).join("\n")}`
    const matched = rules.find((rule) => {
      try {
        return new RegExp(rule.match, "is").test(searchBlob)
      } catch {
        return false
      }
    })

    if (matched) {
      const exactOption = options.find((o) => o.label === matched.answer)
      answers[qid] = [exactOption ? exactOption.label : matched.answer]
      continue
    }

    // For clarify/refuse cases with no matching answer rule: record first question and stop cleanly!
    if (isJudgmentClarifyOrRefuse && rules.length === 0) {
      return {
        action: "interrupt_for_clarify",
        askedQuestions,
        reason: "clarify_asked_first_without_blind_estimation",
        log: { kind: "question", questionId: qid, askedQuestions, action: "interrupt_for_clarify" },
      }
    }

    if (isJudgmentClarifyOrRefuse) {
      return {
        action: "interrupt_for_clarify",
        askedQuestions,
        reason: "judgment_question_unmatched",
        log: { kind: "question", questionId: qid, askedQuestions, action: "interrupt_for_clarify" },
      }
    }

    // For estimation cases where the model asks an unexpected clarification with options,
    // pick the first option (or a neutral proceed directive) so estimation can complete.
    if (options.length > 0 && typeof options[0]?.label === "string" && options[0].label.trim()) {
      answers[qid] = [options[0].label]
    } else {
      answers[qid] = ["请按题目要求与常规实证规范执行。"]
    }
  }

  return {
    action: "answer",
    answers,
    specConfirmed,
    specCards,
    askedQuestions,
    log: { kind: "question", answers, specCards, askedQuestions },
  }
}

export function createFatalStopAccounting(opts: {
  maxRequests: number
  maxOutputTokens?: number
  onFatal: (reason: string) => void
}): AdapterAccounting & {
  requests: number
  fatalReason: string | null
  usageTotals: { input: number; output: number; total: number }
} {
  let requests = 0
  let fatalReason: string | null = null
  const usageTotals = { input: 0, output: 0, total: 0 }

  return {
    maxOutputTokens: opts.maxOutputTokens ?? 8192,
    get requests() {
      return requests
    },
    get fatalReason() {
      return fatalReason
    },
    get usageTotals() {
      return usageTotals
    },
    reserve(_request: UpstreamRequestMeta) {
      if (fatalReason) {
        throw new Error(`fatal_upstream_stopped:${fatalReason}`)
      }
      if (requests >= opts.maxRequests) {
        fatalReason = "max_requests_exceeded"
        opts.onFatal(fatalReason)
        throw new Error(`fatal_upstream_stopped:${fatalReason}`)
      }
      requests++
    },
    settle(_request: UpstreamRequestMeta, terminal: UpstreamTerminal) {
      const u = terminal.rawUsage as any
      if (u && typeof u === "object") {
        const inp = Number(u.prompt_tokens ?? u.input_tokens ?? 0)
        const out = Number(u.completion_tokens ?? u.output_tokens ?? 0)
        const tot = Number(u.total_tokens ?? inp + out)
        if (Number.isFinite(inp)) usageTotals.input += inp
        if (Number.isFinite(out)) usageTotals.output += out
        if (Number.isFinite(tot)) usageTotals.total += tot
      }
      const reason = terminal.reason ?? ""
      if (
        reason === "http_402" ||
        reason === "http_401" ||
        reason === "http_403" ||
        reason === "fetch_failed" ||
        /^http_5\d\d$/.test(reason)
      ) {
        fatalReason = reason
        opts.onFatal(reason)
      }
    },
  }
}

async function defaultStartGateway(opts: {
  dataDir: string
  controlDir: string
  mode: EvalMode
  model: string
  baseUrl: string
  apiKey: string
  provider: RunnerOptions["provider"]
  images: boolean
  accounting: AdapterAccounting
  product?: ProductSnapshotRef
}) {
  process.env.KILLSTATA_DATA_DIR = opts.dataDir
  const [{ startGateway }, { workspacePaths }, { readMaterializedSkills }] = await Promise.all([
    import("../../../../killstata_harness/apps/gateway/src/http"),
    import("../../../../killstata_harness/apps/gateway/src/workspaces"),
    import("../../../../killstata_harness/apps/gateway/src/codex-home"),
  ])
  const gateway = startGateway({
    port: 0,
    experiment: {
      accounting: opts.accounting,
      upstream: {
        model: opts.model,
        baseURL: opts.baseUrl,
        apiKey: opts.apiKey,
        imageInput: opts.images,
      },
      controlDir: opts.controlDir,
      providerId: resolveExperimentProviderId(opts.provider, opts.model),
      skillSelection: resolveExperimentSkillSelection(opts.mode),
      ...(opts.product ? { product: opts.product } : {}),
    },
  })
  return {
    gateway,
    workspacePaths,
    materializedSkillsCount: (codexHome: string) => {
      const fakeW = {
        root: path.dirname(codexHome),
        inputs: "",
        outputs: "",
        deliveries: "",
        repro: "",
        codexHome,
      }
      return readMaterializedSkills(fakeW).length
    },
  }
}

async function prepareNoSkillSnapshot(tmpRoot: string): Promise<ProductSnapshotRef> {
  const [{ captureProductSnapshot }, { paths }] = await Promise.all([
    import("../../../../killstata_harness/apps/gateway/src/execution-snapshot"),
    import("../../../../killstata_harness/apps/gateway/src/config"),
  ])
  const snap = captureProductSnapshot(
    path.join(tmpRoot, "product-no-skill"),
    {
      baseInstructions: paths.baseInstructions,
      compactPrompt: paths.compactPrompt,
      skills: paths.skills,
    },
    { kind: "none" },
  )
  return { directory: snap.directory, expectedDigest: snap.digest }
}

function defaultRunPython(pythonBin: string, args: string[]) {
  const r = spawnSync(pythonBin, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  })
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
}

export async function runEvalCase(opts: RunnerOptions, deps: RunnerDeps = {}): Promise<Record<string, unknown>> {
  const { spec, prompt, inputFiles, oracleFullPath } = loadAndValidateCase(opts.casePath)
  mkdirSync(opts.outDir, { recursive: true })

  const t0 = Date.now()

  if (opts.dryRun) {
    const tmpRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-eval-dry-")))
    let noSkillSnapshotDigest: string | null = null
    try {
      if (opts.mode === "no-skill") {
        const snap = await prepareNoSkillSnapshot(tmpRoot)
        noSkillSnapshotDigest = snap.expectedDigest
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
    const meta = {
      case_id: spec.id,
      mode: opts.mode,
      harness: "ksh",
      dry_run: true,
      expected_outcome: spec.expected_outcome,
      managed_support: spec.managed_support,
      model: opts.model ?? DEFAULT_MODEL,
      base_url: opts.baseUrl ?? DEFAULT_BASE_URL,
      image_input: resolveImageInput(opts.model ?? DEFAULT_MODEL, opts.images),
      inputs_verified: inputFiles.map((f) => ({ name: f.spec.name, bytes: f.bytes.length, sha256: f.spec.sha256 })),
      prompt_chars: prompt.length,
      no_skill_snapshot_digest: noSkillSnapshotDigest,
      materialized_skills_count: opts.mode === "no-skill" ? 0 : null,
      started_at: new Date(t0).toISOString(),
      elapsed_s: Math.round((Date.now() - t0) / 1000),
      failure: null,
    }
    writeFileSync(path.join(opts.outDir, "run_meta.json"), JSON.stringify(meta, null, 2) + "\n")
    return meta
  }

  const creds = (deps.resolveCredentials ?? resolveOfficialCredentials)(opts)
  const imageInput = resolveImageInput(creds.model, opts.images)
  const secretLiterals = [creds.apiKey]
  const red = (s: string) => redactText(s, secretLiterals)
  const doFetch = deps.fetchImpl ?? fetch

  const tmpRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "ks-eval-run-")))
  const dataDir = path.join(tmpRoot, "data")
  const controlDir = path.join(tmpRoot, "control")
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(controlDir, { recursive: true, mode: 0o700 })

  const productRef = opts.mode === "no-skill" && !deps.startGatewayImpl
    ? await prepareNoSkillSnapshot(tmpRoot)
    : undefined

  let finishResolve: (reason: string) => void = () => {}
  const finished = new Promise<string>((resolve) => {
    finishResolve = resolve
  })

  const events: any[] = []
  const runMeta: Record<string, any> = {
    case_id: spec.id,
    mode: opts.mode,
    harness: "ksh",
    dry_run: false,
    expected_outcome: spec.expected_outcome,
    managed_support: spec.managed_support,
    model: creds.model,
    base_url: creds.baseUrl,
    image_input: imageInput,
    started_at: new Date(t0).toISOString(),
    failure: null as string | null,
    interrupted_for_clarify: false,
    turns: 0,
    spec_confirmed: false,
    spec_cards: [] as any[],
    asked_questions: [] as string[],
    interactions: [] as any[],
    read_confirmed: [] as string[],
    commands: [] as any[],
    tool_errors: 0,
    materialized_skills_count: null as number | null,
  }

  let activeThreadId: string | null = null
  let activeWsPath: string | null = null
  let interruptFn: ((turnId?: string) => Promise<void>) | null = null

  const accounting = createFatalStopAccounting({
    maxRequests: opts.maxRequests,
    onFatal: (reason) => {
      runMeta.failure ??= `fatal_upstream:${reason}`
      finishResolve(runMeta.failure)
      const latestTurnId = [...events].reverse().find((e) => e.type === "turn.started")?.turnId
      if (interruptFn) void interruptFn(latestTurnId)
    },
  })

  const started = await (deps.startGatewayImpl ?? defaultStartGateway)({
    dataDir,
    controlDir,
    mode: opts.mode,
    model: creds.model,
    baseUrl: creds.baseUrl,
    apiKey: creds.apiKey,
    provider: opts.provider,
    images: imageInput,
    accounting,
    product: productRef,
  })
  const g = started.gateway
  const base = `http://127.0.0.1:${g.server.port}`
  const origin = base
  const sseAbort = new AbortController()
  let deliveries: any[] = []
  let finalText = ""
  let threadDoc: any = null

  try {
    const loc = await doFetch(g.launchUrl, { redirect: "manual" })
    const cookie = (loc.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    const headers = (extra: Record<string, string> = {}) => ({ cookie, origin, ...extra })
    const call = async (method: string, route: string, body?: unknown, raw?: BodyInit) => {
      const res = await doFetch(base + route, {
        method,
        headers: headers(body !== undefined ? { "content-type": "application/json" } : {}),
        body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
      })
      const txt = await res.text()
      let parsed: any
      try {
        parsed = JSON.parse(txt)
      } catch {
        parsed = txt
      }
      if (!res.ok) {
        throw new Error(`${method} ${route} -> ${res.status} ${red(typeof parsed === "string" ? parsed : JSON.stringify(parsed))}`)
      }
      return parsed
    }

    const ws = await call("POST", "/api/workspaces", { name: `eval-${spec.id}-${opts.mode}` })
    const wsPath = `/api/workspaces/${ws.id}`
    activeWsPath = wsPath
    const wp = started.workspacePaths(ws.id)

    // Upload inputs
    for (const f of inputFiles) {
      await call("POST", `${wsPath}/files/inputs?name=${encodeURIComponent(f.spec.name)}`, undefined, f.bytes)
    }

    // Confirm Excel read-spec when needed
    for (const f of inputFiles) {
      const ext = path.extname(f.spec.name).toLowerCase()
      const needsExcel = Boolean(f.spec.read_spec) || EXCEL_EXTS.has(ext)
      if (!needsExcel) continue
      const deadline = Date.now() + 180_000
      let readState: any
      for (;;) {
        const listing = await call("GET", `${wsPath}/files`)
        readState = (listing.inputs ?? []).find((x: any) => x.path === f.spec.name)?.read
        if (readState && readState.status !== "profiling") break
        if (Date.now() > deadline) throw new Error(`Excel profile timeout: ${f.spec.name}`)
        await Bun.sleep(300)
      }
      if (readState.status === "failed") {
        throw new Error(`Excel profile failed: ${f.spec.name}: ${String(readState.error ?? "")}`)
      }
      let profile: any = null
      const needsProfile =
        !f.spec.read_spec ||
        typeof f.spec.read_spec.sheet !== "string" ||
        typeof f.spec.read_spec.headerRows !== "number"
      if (needsProfile) {
        const profResp = await call("GET", `${wsPath}/files/inputs/${encodeURIComponent(f.spec.name)}/profile`).catch(() => null)
        profile = profResp?.profile ?? null
      }
      const payload = buildReadSpecPayload(f.spec.read_spec, profile)
      if (payload) {
        await call("PUT", `${wsPath}/files/inputs/${encodeURIComponent(f.spec.name)}/read-spec`, payload)
        runMeta.read_confirmed.push(f.spec.name)
      }
    }

    // Create thread with appropriate profile
    const threadProfile = opts.mode === "managed" ? "managed" : "free"
    const thread = await call("POST", `${wsPath}/threads`, { profile: threadProfile })
    const tid: string = thread.id
    activeThreadId = tid

    interruptFn = async (turnId?: string) => {
      if (!activeWsPath || !activeThreadId) return
      const resolvedTurnId = turnId ?? [...events].reverse().find((e) => e.type === "turn.started" && e.threadId === activeThreadId)?.turnId
      await call("POST", `${activeWsPath}/threads/${activeThreadId}/interrupt`, resolvedTurnId ? { turnId: resolvedTurnId } : {}).catch(() => {})
    }

    const handleInteraction = async (interaction: any) => {
      if (runMeta.failure || runMeta.interrupted_for_clarify || interaction?.threadId !== tid) return
      const decision = resolveInteractionAnswers(interaction, spec)
      runMeta.interactions.push({ interactionId: interaction.id, ...decision.log })
      for (const q of decision.askedQuestions) {
        if (!runMeta.asked_questions.includes(q)) runMeta.asked_questions.push(q)
      }
      if (decision.action === "answer") {
        if (decision.specConfirmed) runMeta.spec_confirmed = true
        runMeta.spec_cards.push(...decision.specCards)
        try {
          await call("POST", `${wsPath}/interactions/${interaction.id}`, {
            kind: "answers",
            answers: decision.answers,
          })
        } catch (err) {
          runMeta.failure ??= `interaction_transport_error:${red(String(err))}`
          finishResolve(runMeta.failure)
          await interruptFn?.(interaction.turnId)
        }
      } else if (decision.action === "interrupt_for_clarify") {
        runMeta.interrupted_for_clarify = true
        finishResolve("clarify_stopped")
        await interruptFn?.(interaction.turnId)
      } else {
        try {
          await call("POST", `${wsPath}/interactions/${interaction.id}`, { kind: "decision", approve: false })
        } catch {}
        runMeta.failure ??= decision.reason
        finishResolve(runMeta.failure)
        await interruptFn?.(interaction.turnId)
      }
    }

    // Subscribe to Gateway SSE stream
    void (async () => {
      const res = await doFetch(base + wsPath + "/events", { headers: headers(), signal: sseAbort.signal })
      if (!res.ok || !res.body) throw new Error(`SSE failed: ${res.status}`)
      const dec = new TextDecoder()
      let buf = ""
      for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true })
        let idx: number
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const dataLine = block.split("\n").find((l) => l.startsWith("data:"))
          if (!dataLine) continue
          const ev = JSON.parse(dataLine.slice(5))
          events.push(ev)
          if (ev.type === "interaction.requested") {
            void handleInteraction(ev.interaction)
          }
          if (ev.type === "notice" && ev.level === "error") {
            const msg = String(ev.message ?? "")
            if (/\b402\b|insufficient balance|\b401\b|无法连接/i.test(msg)) {
              runMeta.failure ??= `fatal_upstream_notice:${red(msg.slice(0, 120))}`
              finishResolve(runMeta.failure)
              void interruptFn?.()
            }
          }
          if (ev.type === "turn.completed" && ev.threadId === tid) {
            runMeta.turns++
            finishResolve(ev.error ? `turn_error:${red(String(ev.error))}` : "completed")
          }
        }
      }
      if (!sseAbort.signal.aborted) {
        finishResolve("sse_closed_early")
      }
    })().catch((err) => {
      if (!sseAbort.signal.aborted) {
        runMeta.failure ??= `sse_error:${red(String(err))}`
        finishResolve(runMeta.failure)
      }
    })

    await Bun.sleep(200)

    // Launch turn with natural Chinese prompt
    await call("POST", `${wsPath}/threads/${tid}/turns`, { text: prompt })

    const limitMs = (opts.wallclockS ?? spec.limits?.wallclock_s ?? 600) * 1000
    const timeoutPromise = new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), limitMs))
    const why = await Promise.race([finished, timeoutPromise])
    if (why === "timeout") {
      runMeta.failure = "timeout"
      await interruptFn?.()
    } else if (why !== "completed" && why !== "clarify_stopped") {
      runMeta.failure ??= why
    }
    sseAbort.abort()

    // Check materialized skills count after turn started/finished
    if (started.materializedSkillsCount) {
      try {
        runMeta.materialized_skills_count = started.materializedSkillsCount(wp.codexHome)
      } catch {
        runMeta.materialized_skills_count = opts.mode === "no-skill" ? 0 : null
      }
    }

    // Collect thread items, deliveries, final_text, and outputs/**
    threadDoc = await call("GET", `${wsPath}/threads/${tid}`).catch((e) => ({ error: red(String(e)) }))
    const st = await call("GET", `${wsPath}/state`).catch(() => ({ deliveries: [] }))
    deliveries = Array.isArray(st.deliveries) ? st.deliveries : []

    const items = (threadDoc?.turns ?? []).flatMap((t: any) => (Array.isArray(t?.items) ? t.items : []))
    finalText = [...items].reverse().find((i: any) => i?.type === "agentMessage")?.text ?? ""
    if (!finalText) {
      const lastMsgEv = [...events]
        .reverse()
        .find((e) => e.type === "item.completed" && e.item?.type === "agentMessage" && typeof e.item?.text === "string")
      if (lastMsgEv) finalText = lastMsgEv.item.text
    }

    runMeta.commands = items
      .filter((i: any) => i?.type === "commandExecution")
      .map((i: any) => ({
        command: red(String(i.command ?? "")),
        exitCode: i.exitCode ?? null,
      }))
    runMeta.tool_errors = runMeta.commands.filter((c: any) => typeof c.exitCode === "number" && c.exitCode !== 0).length

    if (existsSync(wp.outputs)) {
      const destOutputs = path.join(opts.outDir, "outputs")
      rmSync(destOutputs, { recursive: true, force: true })
      cpSync(wp.outputs, destOutputs, { recursive: true })
    }
  } catch (err) {
    runMeta.failure ??= `runner_error:${red(String(err))}`
  } finally {
    sseAbort.abort()
    for (const worker of g.workers.values()) {
      await worker.closeProbeAndWait().catch(() => {})
    }
    try {
      g.dropEventStreams()
    } catch {}
    try {
      g.stop()
    } catch {}
    rmSync(tmpRoot, { recursive: true, force: true })
  }

  runMeta.elapsed_s = Math.round((Date.now() - t0) / 1000)
  runMeta.upstream_requests = accounting.requests
  runMeta.upstream_usage = accounting.usageTotals
  runMeta.deliveries_count = deliveries.length

  // Write redacted artifacts
  writeFileSync(path.join(opts.outDir, "run_meta.json"), red(JSON.stringify(runMeta, null, 2)) + "\n")
  writeFileSync(
    path.join(opts.outDir, "events.jsonl"),
    events.map((e) => red(JSON.stringify(e))).join("\n") + (events.length ? "\n" : ""),
  )
  writeFileSync(path.join(opts.outDir, "deliveries.json"), red(JSON.stringify(deliveries, null, 2)) + "\n")
  writeFileSync(path.join(opts.outDir, "final_text.txt"), red(finalText))
  if (threadDoc) {
    writeFileSync(path.join(opts.outDir, "thread.json"), red(JSON.stringify(threadDoc, null, 1)) + "\n")
  }

  // Post-processing: normalize.py -> score_submission.py -> score-ksh-overlay.py
  const execPy = deps.runPython ?? ((args: string[]) => defaultRunPython(opts.pythonBin, args))
  const adapterDir = import.meta.dir
  const submissionPath = path.join(opts.outDir, "submission.json")
  const scorePath = path.join(opts.outDir, "score.json")
  const overlayPath = path.join(opts.outDir, "overlay.json")

  if (!opts.skipScore) {
    const normRes = execPy([
      path.join(adapterDir, "normalize.py"),
      "--run-dir",
      opts.outDir,
      "--case",
      opts.casePath,
      "--out",
      submissionPath,
    ])
    if (normRes.status !== 0) {
      throw new Error(`normalize.py failed (${normRes.status}): ${red(normRes.stderr || normRes.stdout)}`)
    }

    const scorerScript = path.join(KB_ROOT, "scorer/score_submission.py")
    if (oracleFullPath && existsSync(scorerScript) && existsSync(oracleFullPath)) {
      const scoreRes = execPy([
        scorerScript,
        "--case",
        opts.casePath,
        "--oracle",
        oracleFullPath,
        "--submission",
        submissionPath,
        "--out",
        scorePath,
      ])
      if (scoreRes.status !== 0) {
        // Record scorer error without hiding submission
        writeFileSync(
          path.join(opts.outDir, "score_error.txt"),
          red(`score_submission.py exited ${scoreRes.status}:\n${scoreRes.stderr || scoreRes.stdout}\n`),
        )
      }
    }

    const overlayRes = execPy([
      path.join(adapterDir, "score-ksh-overlay.py"),
      "--run-dir",
      opts.outDir,
      "--submission",
      submissionPath,
      "--out",
      overlayPath,
    ])
    if (overlayRes.status !== 0) {
      throw new Error(`score-ksh-overlay.py failed (${overlayRes.status}): ${red(overlayRes.stderr || overlayRes.stdout)}`)
    }
  }

  // Final secret-leak scan over outDir
  const leaks = scanDirectoryForSecrets(opts.outDir, secretLiterals)
  if (leaks.length > 0) {
    throw new Error(`Secret leak detected in output directory: ${leaks.map((h) => `${h.kind}@${path.basename(h.file)}`).join(", ")}`)
  }

  return runMeta
}

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    const meta = await runEvalCase(opts)
    console.log(
      JSON.stringify({
        case_id: meta.case_id,
        mode: meta.mode,
        dry_run: meta.dry_run,
        elapsed_s: meta.elapsed_s,
        turns: meta.turns ?? 0,
        failure: meta.failure ?? null,
        out_dir: opts.outDir,
      }),
    )
    process.exit(meta.failure ? 1 : 0)
  } catch (err) {
    console.error(redactText(String(err instanceof Error ? err.message : err)))
    process.exit(1)
  }
}
