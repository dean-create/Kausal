import { BookmarkPlus, Layers, LoaderCircle, ShieldAlert, ShieldCheck } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type {
  Delivery,
  DynamicHarnessContextStage,
  DynamicHarnessSnapshot,
  MethodDraftScaffoldResult,
  MethodParameter,
  MethodScalar,
} from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { tidyPaths } from "../hygiene"
import { setDynamicHarness, useStore } from "../store"
import { visiblePendingValidators } from "./WorkflowHealth"

const CONTEXT_STAGE_LABEL: Record<DynamicHarnessContextStage, string> = {
  exploration_cleaning: "数据探索与清洗",
  modeling_diagnostics: "计量建模与诊断",
  writing_tabulation: "制表与报告撰写",
}

export type ParameterFormValues = Record<string, string | boolean>

/** 从配方参数定义初始化表单默认值。 */
export function initParameterFormValues(parameters: Record<string, MethodParameter>): ParameterFormValues {
  const initial: ParameterFormValues = {}
  for (const [key, spec] of Object.entries(parameters)) {
    if (spec.type === "boolean") {
      initial[key] = typeof spec.default === "boolean" ? spec.default : false
    } else {
      initial[key] = spec.default !== null && spec.default !== undefined ? String(spec.default) : ""
    }
  }
  return initial
}

/** 将键值表单值校验并转换为类型安全的 parameterOverrides 对象。 */
export function buildParameterOverrides(
  parameters: Record<string, MethodParameter>,
  values: ParameterFormValues,
): Record<string, MethodScalar> | undefined {
  const entries = Object.entries(parameters)
  if (entries.length === 0) return undefined
  const out: Record<string, MethodScalar> = {}
  for (const [key, spec] of entries) {
    const raw = values[key]
    if (spec.type === "boolean") {
      out[key] = Boolean(raw)
      continue
    }
    const text = typeof raw === "string" ? raw.trim() : raw === undefined ? "" : String(raw).trim()
    if (!text) {
      if (spec.required) throw new Error(`参数「${key}」不能为空。`)
      continue
    }
    if (spec.enum && spec.enum.length > 0) {
      const matched = spec.enum.find((item) => String(item) === text)
      if (matched === undefined) throw new Error(`参数「${key}」取值不在允许范围内。`)
      out[key] = matched
      continue
    }
    if (spec.type === "number" || spec.type === "integer") {
      const num = Number(text)
      if (!Number.isFinite(num)) throw new Error(`参数「${key}」须为有效数字。`)
      if (spec.type === "integer" && !Number.isInteger(num)) throw new Error(`参数「${key}」须为整数。`)
      if (typeof spec.minimum === "number" && num < spec.minimum) throw new Error(`参数「${key}」不能小于 ${spec.minimum}。`)
      if (typeof spec.maximum === "number" && num > spec.maximum) throw new Error(`参数「${key}」不能大于 ${spec.maximum}。`)
      out[key] = num
      continue
    }
    out[key] = text
  }
  return Object.keys(out).length > 0 ? out : undefined
}

const SIGNAL_LABELS: Record<string, string> = {
  "trait:staggered_treatment": "多期交错处理 · 自动附加 TWFE 负权重与异质性稳健估计量核验",
  "data_profile:staggered_treatment": "多期交错处理 · 自动附加 TWFE 负权重与异质性稳健估计量核验",
  "trait:few_clusters": "少聚类簇数 (G < 30) · 自动附加 Wild Cluster Bootstrap 核验",
  "data_profile:few_clusters": "少聚类簇数 (G < 30) · 自动附加 Wild Cluster Bootstrap 核验",
  "data_profile:few_clusters_or_panel": "面板少聚类特征 · 自动附加 Wild Cluster Bootstrap 核验",
  "trait:binary_dependent": "二元因变量 · 自动附加 AME 平均边际效应核验",
  "data_profile:binary_dependent": "二元因变量 · 自动附加 AME 平均边际效应核验",
  "trait:zero_inflated_dependent": "零膨胀 / 左截断非负因变量 · 自动附加 PPML 适用性核验",
  "data_profile:zero_inflated_dependent": "零膨胀 / 左截断非负因变量 · 自动附加 PPML 适用性核验",
  "data_profile:binary_or_zero_inflated_y": "二元或零膨胀因变量 · 自动附加边际效应 / PPML 适用性核验",
  "trait:collinear_pairs": "高共线特征 · 拟合前自动拦截并提示剔除基准项",
  "data_profile:collinearity": "高共线特征 · 拟合前自动拦截并提示剔除基准项",
  "data_profile:collinear_pairs": "高共线特征 · 拟合前自动拦截并提示剔除基准项",
}

const PRE_SPEC_SUPPRESSED_SIGNALS = new Set([
  "trait:binary_dependent",
  "data_profile:binary_dependent",
  "trait:zero_inflated_dependent",
  "data_profile:zero_inflated_dependent",
  "data_profile:binary_or_zero_inflated_y",
  "trait:collinear_pairs",
  "data_profile:collinearity",
  "data_profile:collinear_pairs",
])

const INTERNAL_SIGNAL_PREFIX_RE = /^(?:data_profile|trait|spec|delivery|workflowStage|contextStage):/i

/** 将后端触发信号映射为自然中文短标签，去重并隐藏未确认主规格前的过激模型假设告警，绝不裸露内部码。 */
export function formatHarnessSignals(
  rawSignals: readonly string[] | undefined,
  contextStage?: DynamicHarnessContextStage,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const preSpec = contextStage === "exploration_cleaning"
  for (const sig of rawSignals ?? []) {
    if (preSpec && PRE_SPEC_SUPPRESSED_SIGNALS.has(sig)) continue
    const mapped = SIGNAL_LABELS[sig] ?? (INTERNAL_SIGNAL_PREFIX_RE.test(sig) ? "" : tidyPaths(sig))
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped)
      out.push(mapped)
    }
  }
  return out
}

const METHOD_SKILL_LABELS: Record<string, string> = {
  did: "双重差分（DID）",
  "panel-fe": "面板固定效应",
  iv: "工具变量（IV）",
  rdd: "断点回归（RDD）",
  "psm-ipw": "倾向得分匹配 / IPW",
  ols: "截面回归（OLS）",
  "cross-section-ols": "截面回归（OLS）",
  "binary-count": "二元与计数模型",
}

export function DynamicHarnessCard({
  workspaceId,
  threadId,
  deliveries,
  snapshot: snapshotProp,
  hideValidators = false,
}: {
  workspaceId?: string
  threadId?: string
  deliveries: Delivery[]
  snapshot?: DynamicHarnessSnapshot | null
  hideValidators?: boolean
}) {
  const demo = isDemoReadOnly()
  const storeSnapshot = useStore((s) => s?.dynamicHarness)
  const storeWorkspaceId = useStore((s) => s?.workspaceId)
  const storeThreadId = useStore((s) => s?.threadId)
  const matchingStoreSnapshot =
    (!workspaceId ||
      ((!storeWorkspaceId || storeWorkspaceId === workspaceId) &&
        (!storeSnapshot?.workspaceId || storeSnapshot.workspaceId === workspaceId))) &&
    (threadId
      ? (!storeThreadId || storeThreadId === threadId) && (!storeSnapshot?.threadId || storeSnapshot.threadId === threadId)
      : !storeThreadId && !storeSnapshot?.threadId)
      ? storeSnapshot
      : null
  const [fetched, setFetched] = useState<{ snapshot: DynamicHarnessSnapshot; shadowedStoreRef?: DynamicHarnessSnapshot | null } | null>(null)
  const snapshot =
    snapshotProp !== undefined
      ? snapshotProp
      : fetched && fetched.shadowedStoreRef !== undefined && fetched.shadowedStoreRef === matchingStoreSnapshot
        ? fetched.snapshot
        : matchingStoreSnapshot ?? fetched?.snapshot ?? null

  // 配方固化复用状态
  const estimationDeliveries = deliveries.filter((d) => d.ledger?.estimation === true && (!threadId || d.threadId === threadId))
  const [recipeOpen, setRecipeOpen] = useState(false)
  const [selectedDeliveryId, setSelectedDeliveryId] = useState("")
  const [includeCleaning, setIncludeCleaning] = useState(true)
  const [includeMultiColumnSpecs, setIncludeMultiColumnSpecs] = useState(true)
  const [scaffolding, setScaffolding] = useState(false)
  const [scaffoldResult, setScaffoldResult] = useState<MethodDraftScaffoldResult>()
  const [savedVersion, setSavedVersion] = useState<{ draftSha256: string; packageId: string; contentHash: string }>()
  const [savingRecipe, setSavingRecipe] = useState(false)
  const [paramValues, setParamValues] = useState<ParameterFormValues>({})
  const [recipeMsg, setRecipeMsg] = useState<string>()
  const [recipeErr, setRecipeErr] = useState<string>()
  const scopeKey = `${workspaceId ?? ""}::${threadId ?? ""}`
  const scopeRef = useRef(scopeKey)
  scopeRef.current = scopeKey
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const [prevScope, setPrevScope] = useState(scopeKey)

  if (prevScope !== scopeKey) {
    setPrevScope(scopeKey)
    setFetched(null)
    setScaffolding(false)
    setScaffoldResult(undefined)
    setSavedVersion(undefined)
    setSavingRecipe(false)
    setRecipeMsg(undefined)
    setRecipeErr(undefined)
    setParamValues({})
  }

  useEffect(() => {
    if (snapshotProp !== undefined || matchingStoreSnapshot || !workspaceId || demo) return
    const ctrl = new AbortController()
    api.dynamicHarness(workspaceId, threadId, undefined, ctrl.signal)
      .then((s) => {
        if (!ctrl.signal.aborted) setFetched({ snapshot: s, shadowedStoreRef: undefined })
      })
      .catch(() => {})
    return () => ctrl.abort()
  }, [snapshotProp, matchingStoreSnapshot, workspaceId, threadId, demo])

  useEffect(() => {
    if (!estimationDeliveries.some((d) => d.id === selectedDeliveryId)) {
      const next = estimationDeliveries[0]?.id ?? ""
      if (selectedDeliveryId !== next) setSelectedDeliveryId(next)
    }
  }, [estimationDeliveries, selectedDeliveryId])

  if (!snapshot) return null

  const validators = hideValidators ? [] : visiblePendingValidators(snapshot.pendingValidators ?? [])
  const signals = formatHarnessSignals(snapshot.triggeredSignals, snapshot.contextStage)
  const matchedMethods = Array.from(
    new Set((snapshot.skills ?? []).map((s) => METHOD_SKILL_LABELS[s]).filter((v): v is string => Boolean(v))),
  )
  if (
    snapshotProp === undefined
    && (!threadId || hideValidators)
    && matchedMethods.length === 0
    && signals.length === 0
    && validators.length === 0
    && snapshot.activeRecipes.length === 0
    && estimationDeliveries.length === 0
  ) {
    return null
  }

  const runScaffold = async () => {
    if (!workspaceId || !selectedDeliveryId) return
    const reqScope = scopeKey
    setScaffolding(true)
    setSavedVersion(undefined)
    setRecipeErr(undefined)
    setRecipeMsg(undefined)
    try {
      const res = await api.scaffoldMethodDraft(workspaceId, {
        deliveryId: selectedDeliveryId,
        includeCleaning,
        includeMultiColumnSpecs,
      })
      if (!mountedRef.current || scopeRef.current !== reqScope) return
      setScaffoldResult(res)
      setParamValues(initParameterFormValues(res.draft.parameters))
      setRecipeMsg("已生成分析模板草稿，请核对后保存。")
    } catch (e) {
      if (mountedRef.current && scopeRef.current === reqScope) {
        setRecipeErr(tidyPaths(String((e as Error)?.message ?? e)))
      }
    } finally {
      if (mountedRef.current && scopeRef.current === reqScope) setScaffolding(false)
    }
  }

  const saveAndApplyRecipe = async () => {
    if (!workspaceId || !scaffoldResult) return
    const reqScope = scopeKey
    setSavingRecipe(true)
    setRecipeErr(undefined)
    setRecipeMsg(undefined)
    try {
      const parameterOverrides = buildParameterOverrides(scaffoldResult.draft.parameters, paramValues)
      let saved = savedVersion && savedVersion.draftSha256 === scaffoldResult.sha256 ? savedVersion : undefined
      if (!saved) {
        const created = await api.saveMethodVersion(workspaceId, {
          draftPath: scaffoldResult.draftPath,
          expectedDraftSHA256: scaffoldResult.sha256,
          packageId: null,
          expectedRevision: 0,
          expectedContentHash: null,
        })
        if (!mountedRef.current || scopeRef.current !== reqScope) return
        saved = { draftSha256: scaffoldResult.sha256, packageId: created.packageId, contentHash: created.contentHash }
        setSavedVersion(saved)
      }
      const currentSel = await api.methodSelection(workspaceId)
      if (!mountedRef.current || scopeRef.current !== reqScope) return
      const nextPackages = [
        ...currentSel.packages.filter((p) => p.packageId !== saved.packageId),
        { packageId: saved.packageId, contentHash: saved.contentHash },
      ]
      await api.selectMethodVersions(workspaceId, {
        expectedRevision: currentSel.revision,
        packages: nextPackages,
        ...(parameterOverrides ? { parameterOverrides } : {}),
      })
      if (!mountedRef.current || scopeRef.current !== reqScope) return
      const refreshed = await api.dynamicHarness(workspaceId, threadId)
      if (!mountedRef.current || scopeRef.current !== reqScope) return
      setDynamicHarness(refreshed, workspaceId)
      setFetched({ snapshot: refreshed, shadowedStoreRef: matchingStoreSnapshot })
      setRecipeMsg("分析模板已保存并应用到当前项目。")
    } catch (e) {
      if (mountedRef.current && scopeRef.current === reqScope) {
        setRecipeErr(tidyPaths(String((e as Error)?.message ?? e)))
      }
    } finally {
      if (mountedRef.current && scopeRef.current === reqScope) setSavingRecipe(false)
    }
  }

  return (
    <section
      data-testid="dynamic-harness-card"
      aria-label="自动方法校验"
      className="min-w-0 space-y-2.5 rounded-xl border border-line bg-card p-3 text-xs shadow-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck size={14} className="text-accent" aria-hidden />
          <h3 className="text-[13px] font-semibold text-ink">自动方法校验</h3>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] font-medium text-soft">
            {CONTEXT_STAGE_LABEL[snapshot.contextStage] ?? snapshot.contextStage}
          </span>
        </div>
      </div>

      {matchedMethods.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {matchedMethods.map((label) => (
            <span key={label} className="rounded-full border border-accent/30 bg-accent-soft px-2 py-px text-[11px] font-medium text-accent">
              {label}
            </span>
          ))}
        </div>
      ) : null}

      {signals.length === 0 && validators.length === 0 ? (
        <p className="text-[11.5px] text-mute">按数据结构自动匹配必做检验与稳健性校验</p>
      ) : null}

      {signals.length > 0 ? (
        <div className="space-y-1 rounded-lg border border-warn/35 bg-warn-soft/50 p-2.5">
          <p className="flex items-center gap-1 font-medium text-warn">
            <ShieldAlert size={12} aria-hidden />
            <span>自动识别的数据特征检验</span>
          </p>
          <ul className="space-y-1 text-[11.5px] text-ink">
            {signals.map((label) => (
              <li key={label} className="break-words">
                · {label}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {validators.length > 0 ? (
        <div className="space-y-1">
          <p className="font-medium text-soft">待核对检验项（{validators.length}）</p>
          <ul className="space-y-1">
            {validators.map((v) => (
              <li key={v.id} className="rounded border border-line bg-sunk/50 px-2 py-1 text-[11.5px] text-soft">
                <span className="font-medium text-ink">{tidyPaths(v.label)}</span>
                {v.detail ? <span className="ml-1.5">{tidyPaths(v.detail)}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {snapshot.activeRecipes.length > 0 ? (
        <div className="space-y-1 rounded-lg border border-line bg-sunk/50 p-2">
          <span className="flex items-center gap-1 font-medium text-ink">
            <Layers size={12} className="text-accent" aria-hidden />
            <span>已启用分析模板（{snapshot.activeRecipes.length}）</span>
          </span>
          <ul className="space-y-1">
            {snapshot.activeRecipes.map((r) => (
              <li key={r.packageId} className="rounded border border-line bg-card px-2 py-1 text-[11px]">
                <span className="font-medium text-ink">{tidyPaths(r.name)}</span>
                {r.parameterOverrides && Object.keys(r.parameterOverrides).length > 0 ? (
                  <span className="ml-1.5 font-mono text-mute">
                    {Object.entries(r.parameterOverrides).map(([k, v]) => `${k}=${String(v)}`).join(", ")}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {!demo && workspaceId && estimationDeliveries.length > 0 ? (
        <div className="border-t border-line pt-2">
          <button
            type="button"
            aria-expanded={recipeOpen}
            onClick={() => setRecipeOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2.5 py-1 font-medium text-ink hover:bg-hover"
          >
            <BookmarkPlus size={12} aria-hidden />
            <span>保存为分析模板</span>
          </button>
          {recipeOpen ? (
            <div className="mt-2 space-y-2 rounded-lg border border-line bg-sunk/60 p-2.5">
              <p className="text-[11px] text-mute">将本次交付的数据清洗步骤与回归表列设定存为模板，供其他项目参考复用。</p>
              <label className="block space-y-1">
                <span className="text-soft">选择来源交付</span>
                <select
                  aria-label="模板来源交付"
                  value={selectedDeliveryId}
                  onChange={(e) => setSelectedDeliveryId(e.target.value)}
                  className="w-full rounded border border-line bg-card px-2 py-1 text-ink"
                >
                  {estimationDeliveries.map((d) => (
                    <option key={d.id} value={d.id}>{d.title}</option>
                  ))}
                </select>
              </label>
              <div className="flex flex-wrap gap-3">
                <label className="flex items-center gap-1.5 text-soft">
                  <input type="checkbox" checked={includeCleaning} onChange={(e) => setIncludeCleaning(e.target.checked)} />
                  <span>包含清洗合并步骤</span>
                </label>
                <label className="flex items-center gap-1.5 text-soft">
                  <input type="checkbox" checked={includeMultiColumnSpecs} onChange={(e) => setIncludeMultiColumnSpecs(e.target.checked)} />
                  <span>包含多列回归设定</span>
                </label>
              </div>
              <button
                type="button"
                disabled={scaffolding || !selectedDeliveryId}
                onClick={() => void runScaffold()}
                className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2.5 py-1 font-medium text-ink hover:bg-hover disabled:opacity-50"
              >
                {scaffolding ? <LoaderCircle size={12} className="spin" aria-hidden /> : null}
                <span>{scaffolding ? "正在生成模板…" : "生成模板草稿"}</span>
              </button>
              {scaffoldResult ? (
                <div className="space-y-2 rounded-md border border-line bg-card p-2">
                  <p className="font-medium text-ink">{tidyPaths(scaffoldResult.draft.name)}</p>
                  {scaffoldResult.cleaningWorkflow ? (
                    <p className="text-[11px] text-soft">
                      清洗步骤：{scaffoldResult.cleaningWorkflow.steps.length} 步 · 合并 {scaffoldResult.cleaningWorkflow.merges.length} 次
                    </p>
                  ) : null}
                  {scaffoldResult.multiColumnSpecs ? (
                    <p className="text-[11px] text-soft">
                      多列设定：{scaffoldResult.multiColumnSpecs.columns.length} 列
                    </p>
                  ) : null}
                  {Object.keys(scaffoldResult.draft.parameters).length > 0 ? (
                    <div className="space-y-1.5" role="group" aria-label="模板参数设置">
                      <p className="text-[11px] font-medium text-soft">可调参数</p>
                      {Object.entries(scaffoldResult.draft.parameters).map(([paramKey, spec]) => {
                        const val = paramValues[paramKey]
                        if (spec.type === "boolean") {
                          return (
                            <label key={paramKey} className="flex items-center justify-between gap-2 rounded border border-line/80 bg-sunk/60 px-2 py-1 text-[11.5px]">
                              <span className="truncate font-mono text-ink">{paramKey}</span>
                              <input
                                type="checkbox"
                                aria-label={`参数 ${paramKey}`}
                                checked={Boolean(val)}
                                onChange={(e) => setParamValues((prev) => ({ ...prev, [paramKey]: e.target.checked }))}
                              />
                            </label>
                          )
                        }
                        if (spec.enum && spec.enum.length > 0) {
                          return (
                            <label key={paramKey} className="block space-y-0.5">
                              <span className="font-mono text-[11px] text-soft">
                                {paramKey}{spec.required ? " *" : ""}
                              </span>
                              <select
                                aria-label={`参数 ${paramKey}`}
                                value={typeof val === "string" ? val : ""}
                                onChange={(e) => setParamValues((prev) => ({ ...prev, [paramKey]: e.target.value }))}
                                className="w-full rounded border border-line bg-sunk px-2 py-1 font-mono text-[11.5px] text-ink outline-none focus:border-accent"
                              >
                                {!spec.required ? <option value="">（默认）</option> : null}
                                {spec.enum.map((opt) => (
                                  <option key={String(opt)} value={String(opt)}>{String(opt)}</option>
                                ))}
                              </select>
                            </label>
                          )
                        }
                        const isNumeric = spec.type === "number" || spec.type === "integer"
                        return (
                          <label key={paramKey} className="block space-y-0.5">
                            <span className="font-mono text-[11px] text-soft">
                              {paramKey}{spec.required ? " *" : ""}
                            </span>
                            <input
                              type={isNumeric ? "number" : "text"}
                              step={spec.type === "integer" ? "1" : isNumeric ? "any" : undefined}
                              min={isNumeric && typeof spec.minimum === "number" ? spec.minimum : undefined}
                              max={isNumeric && typeof spec.maximum === "number" ? spec.maximum : undefined}
                              aria-label={`参数 ${paramKey}`}
                              placeholder={spec.default !== null && spec.default !== undefined ? String(spec.default) : ""}
                              value={typeof val === "string" ? val : ""}
                              onChange={(e) => setParamValues((prev) => ({ ...prev, [paramKey]: e.target.value }))}
                              className="w-full rounded border border-line bg-sunk px-2 py-1 font-mono text-[11.5px] text-ink outline-none focus:border-accent"
                            />
                          </label>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="text-[11px] text-mute">当前模板无可调参数。</p>
                  )}
                  <button
                    type="button"
                    disabled={savingRecipe}
                    onClick={() => void saveAndApplyRecipe()}
                    className="w-full rounded-md bg-accent px-2.5 py-1.5 font-medium text-accent-ink hover:opacity-90 disabled:opacity-50"
                  >
                    {savingRecipe ? "保存中…" : "保存并启用模板"}
                  </button>
                </div>
              ) : null}
              {recipeErr ? <p role="alert" className="text-danger">{recipeErr}</p> : null}
              {recipeMsg ? <p role="status" className="text-ok">{recipeMsg}</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
