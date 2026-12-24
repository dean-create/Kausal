import { CheckCircle2, ChevronRight, Cpu, FlaskConical, Package, RefreshCw, Trash2, TriangleAlert } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import type {
  MethodPackageSelection,
  MethodPackageSummary,
  RuntimeEnvironmentView,
  RuntimePackageGroup,
} from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { setDynamicHarness, useStore } from "../store"
import { PythonRuntimeSection } from "./PythonRuntimePanel"

const PACKAGE_GROUPS: { id: RuntimePackageGroup; label: string }[] = [
  { id: "econometrics", label: "面板与因果推断" },
  { id: "data", label: "高性能数据底座" },
  { id: "document", label: "文档与表图引擎" },
]

export const DIAGNOSTIC_LABELS: Record<string, string> = {
  pretrend: "平行趋势检验",
  heterogeneity_robust_estimator: "异质性稳健估计量",
  bacon_decomposition: "Bacon 分解",
  first_stage_f: "第一阶段有效 F",
  weak_iv_robust_inference: "弱工具稳健推断",
  overid_test: "过度识别检验",
  density_test: "断点密度检验",
  bandwidth_sensitivity: "带宽敏感性",
  placebo_cutoff: "安慰剂断点",
  covariate_continuity: "协变量连续性",
  common_support: "共同支撑",
  balance: "协变量平衡性",
  sensitivity_to_unobservables: "不可观测敏感性",
  cluster_level_matches_assignment: "聚类层级匹配",
  wild_cluster_bootstrap_if_few_clusters: "少聚类野自助法",
  placebo: "安慰剂检验",
  within_info: "组内拟合信息",
  marginal_effect_scale: "边际效应尺度",
  zero_share_check: "零值占比检验",
  ame_or_ppml_check: "边际效应核查",
  ar2_serial_correlation_test: "AR(2) 序列相关检验",
  bootstrap_weight_and_reps: "自助法权重与次数",
  censoring_share_check: "删失比例核查",
  choice_filter_check: "选项过滤核查",
  cross_fitting_stability: "交叉拟合稳定性",
  delta_threshold_check: "敏感性 δ 阈值",
  donor_weights: "对照池权重分布",
  exclusion_restriction_strength: "排他性约束强度",
  exogeneity_wald_test: "外生性 Wald 检验",
  factor_selection: "潜在因子数选择",
  few_clusters: "少聚类数量核查",
  hansen_sargan_overid_test: "Hansen/Sargan 过度识别",
  heteroskedasticity_nid_se: "异方差 NID 标准误",
  impact_decomposition: "直接与溢出效应分解",
  imr_significance: "逆 Mills 比显著性",
  instrument_count_check: "工具变量数量核查",
  latent_vs_observed_scale: "潜变量与观测尺度区分",
  mediator_outcome_confounding: "中介-结果混杂核查",
  moran_i: "Moran's I 空间自相关",
  multi_quantile_profile: "多分位点稳健性",
  nuisance_r2: "辅助模型拟合度 R²",
  permutation_count: "置换抽样次数",
  placebo_inference: "安慰剂推断",
  pre_fit: "处理前拟合度",
  proportional_odds_awareness: "比例优势假设核查",
  r_max_sensitivity: "R_max 敏感性分析",
  ri_assignment_design: "随机分配机制核查",
  sequential_ignorability_sensitivity: "序贯可忽略敏感性",
  spatial_weights_sensitivity: "空间权重矩阵敏感性",
  threshold_existence_bootstrap: "门槛存在性自助检验",
  threshold_ordering_check: "截点单调性核查",
  trim_boundary_check: "门槛边界修剪核查",
  weight_concentration: "权重集中度核查",
}

export function formatDiagnosticLabel(key: string): string {
  return DIAGNOSTIC_LABELS[key] ?? key
}

export function formatPlatformBadge(platform: string, arch: string): string {
  const os =
    platform === "darwin"
      ? "macOS"
      : platform === "win32"
        ? "Windows"
        : platform === "linux"
          ? "Linux"
          : platform
  return arch ? `${os} · ${arch}` : os
}

export function cleanTemplateDescription(desc?: string): string {
  const text = (desc ?? "").trim()
  if (!text) return ""
  if (text === "ok" || text === "Probe summary") return ""
  if (/\[MASK\]|secret_key|access_token|api_key/i.test(text)) return ""
  return text
}

export function RuntimeMethodsSettings() {
  const workspaceId = useStore((s) => s.workspaceId)
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const demo = readOnlyDemo || isDemoReadOnly()

  const [env, setEnv] = useState<RuntimeEnvironmentView | null>(null)
  const [envLoading, setEnvLoading] = useState(false)
  const [envError, setEnvError] = useState<string | null>(null)

  const [packages, setPackages] = useState<MethodPackageSummary[]>([])
  const [selection, setSelection] = useState<MethodPackageSelection | null>(null)
  const [savingPackageId, setSavingPackageId] = useState<string | null>(null)
  const [clearingAll, setClearingAll] = useState(false)
  const [recipeError, setRecipeError] = useState<string | null>(null)
  const [methodQuery, setMethodQuery] = useState("")
  const [expandedFamilies, setExpandedFamilies] = useState<Record<string, boolean>>({})
  const [envOpen, setEnvOpen] = useState(false)
  const [methodsOpen, setMethodsOpen] = useState(false)
  const [templatesOpen, setTemplatesOpen] = useState(false)

  const fetchEnvironment = useCallback(
    async (signal?: AbortSignal) => {
      if (demo) return
      setEnvLoading(true)
      setEnvError(null)
      try {
        const res = await api.runtimeEnvironment(workspaceId, signal)
        if (!signal?.aborted) setEnv(res)
      } catch (e) {
        if (!signal?.aborted) {
          setEnvError(e instanceof Error ? e.message : "环境检测失败")
        }
      } finally {
        if (!signal?.aborted) setEnvLoading(false)
      }
    },
    [workspaceId, demo],
  )

  useEffect(() => {
    if (demo) return
    const controller = new AbortController()
    void fetchEnvironment(controller.signal)

    void api
      .methodPackages(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setPackages(list)
      })
      .catch(() => {
        if (!controller.signal.aborted) setPackages([])
      })

    if (workspaceId) {
      void api
        .methodSelection(workspaceId, controller.signal)
        .then((sel) => {
          if (!controller.signal.aborted) setSelection(sel)
        })
        .catch(() => {
          if (!controller.signal.aborted) setSelection(null)
        })
    } else {
      setSelection(null)
    }

    return () => controller.abort()
  }, [workspaceId, demo, fetchEnvironment])

  const groupedCore = useMemo(() => {
    const map: Record<RuntimePackageGroup, { name: string; version: string }[]> = {
      econometrics: [],
      data: [],
      document: [],
    }
    for (const pkg of env?.corePackages ?? []) {
      map[pkg.group]?.push({ name: pkg.name, version: pkg.version })
    }
    return map
  }, [env])

  const enabledById = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of selection?.packages ?? []) {
      map.set(item.packageId, item.contentHash)
    }
    return map
  }, [selection])

  const refreshDynamicHarness = (wsId: string) => {
    void api.dynamicHarness(wsId).then((dh) => setDynamicHarness(dh, wsId)).catch(() => {})
  }

  const handleToggleRecipe = async (pkg: MethodPackageSummary) => {
    if (!workspaceId || !selection || savingPackageId || clearingAll || demo) return
    const validIds = new Set(packages.map((item) => item.packageId))
    const baseSelection = selection.packages.filter((p) => validIds.has(p.packageId))
    const isEnabled = enabledById.get(pkg.packageId) === pkg.contentHash
    const nextPackages = isEnabled
      ? baseSelection.filter((p) => p.packageId !== pkg.packageId)
      : [
          ...baseSelection.filter((p) => p.packageId !== pkg.packageId),
          { packageId: pkg.packageId, contentHash: pkg.contentHash },
        ]
    setSavingPackageId(pkg.packageId)
    setRecipeError(null)
    try {
      const updated = await api.selectMethodVersions(workspaceId, {
        expectedRevision: selection.revision,
        packages: nextPackages,
      })
      setSelection(updated)
      refreshDynamicHarness(workspaceId)
    } catch (e) {
      setRecipeError(e instanceof Error ? e.message : "更新分析模板失败")
    } finally {
      setSavingPackageId(null)
    }
  }

  const handleDeletePackage = async (pkg: MethodPackageSummary) => {
    if (savingPackageId || clearingAll || demo) return
    setSavingPackageId(pkg.packageId)
    setRecipeError(null)
    try {
      await api.deleteMethodPackage(pkg.packageId)
      const remaining = packages.filter((item) => item.packageId !== pkg.packageId)
      setPackages(remaining)
      if (workspaceId && selection) {
        const remainingIds = new Set(remaining.map((item) => item.packageId))
        const cleaned = selection.packages.filter((p) => remainingIds.has(p.packageId))
        if (cleaned.length !== selection.packages.length) {
          const updated = await api.selectMethodVersions(workspaceId, {
            expectedRevision: selection.revision,
            packages: cleaned,
          })
          setSelection(updated)
        }
        refreshDynamicHarness(workspaceId)
      }
    } catch (e) {
      setRecipeError(e instanceof Error ? e.message : "删除分析模板失败")
    } finally {
      setSavingPackageId(null)
    }
  }

  const handleClearAllPackages = async () => {
    if (savingPackageId || clearingAll || demo || packages.length === 0) return
    setClearingAll(true)
    setRecipeError(null)
    try {
      for (const pkg of packages) {
        await api.deleteMethodPackage(pkg.packageId)
      }
      setPackages([])
      if (workspaceId && selection && selection.packages.length > 0) {
        const updated = await api.selectMethodVersions(workspaceId, {
          expectedRevision: selection.revision,
          packages: [],
        })
        setSelection(updated)
      }
      if (workspaceId) refreshDynamicHarness(workspaceId)
    } catch (e) {
      setRecipeError(e instanceof Error ? e.message : "清空分析模板失败")
    } finally {
      setClearingAll(false)
    }
  }

  if (demo) {
    return (
      <div className="min-w-0 flex-1 space-y-4 px-6 pb-6 max-sm:px-4">
        <h2 className="text-[15px] font-semibold text-ink">方法与环境</h2>
        <p className="rounded-2xl border border-line bg-sunk/40 px-4 py-3 text-xs text-mute">
          演示模式仅供查看，退出后可检测本地计算环境与管理分析模板。
        </p>
      </div>
    )
  }

  const envSummary = !env && envLoading
    ? "正在检测本地运行时…"
    : env
      ? `Python ${env.pythonVersion ?? "未检测到"} · ${env.corePackages.length} 个核心库 · ${env.pythonReady ? "就绪" : "未就绪"}${env.workspacePydeps.length > 0 ? ` · ${env.workspacePydeps.length} 个扩展包` : ""}`
      : "未检测到本地运行时"
  const totalMethods = env?.methodCatalog?.length ?? 0

  return (
    <div className="min-w-0 flex-1 space-y-3 px-6 pb-6 max-sm:px-4">
      <section aria-label="可复现计算环境" className="overflow-hidden rounded-2xl border border-line bg-card/70">
        <button
          type="button"
          aria-expanded={envOpen}
          onClick={() => setEnvOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-hover/50"
        >
          <span className="flex min-w-0 items-center gap-2">
            <ChevronRight size={14} aria-hidden className={`shrink-0 text-mute transition-transform ${envOpen ? "rotate-90" : ""}`} />
            <Cpu size={15} aria-hidden className="shrink-0 text-soft" />
            <span className="text-[14px] font-semibold text-ink">可复现计算环境</span>
          </span>
          <span className="min-w-0 truncate text-xs text-mute">{envSummary}</span>
        </button>

        {envOpen ? (
          <div className="space-y-3.5 border-t border-line/80 px-4 py-3.5">
            <PythonRuntimeSection onChanged={() => void fetchEnvironment()} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {env ? (
                  <>
                    <span className="font-mono text-[13px] font-medium text-ink">
                      Python {env.pythonVersion ?? "未检测到"}
                    </span>
                    {env.pythonReady ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-ok/30 bg-ok-soft px-2 py-0.5 text-[11.5px] font-medium text-ok">
                        <CheckCircle2 size={11} aria-hidden />
                        <span>就绪</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full border border-warn/30 bg-warn-soft px-2 py-0.5 text-[11.5px] font-medium text-warn">
                        <TriangleAlert size={11} aria-hidden />
                        <span>未就绪</span>
                      </span>
                    )}
                  </>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                {env ? (
                  <span className="num rounded-full border border-line bg-sunk px-2.5 py-0.5 text-[11.5px] font-medium text-soft">
                    {formatPlatformBadge(env.platform, env.arch)}
                  </span>
                ) : null}
                <button
                  type="button"
                  disabled={envLoading}
                  onClick={() => void fetchEnvironment()}
                  className="inline-flex h-7.5 items-center gap-1.5 rounded-xl border border-line bg-card px-2.5 text-xs font-medium text-soft transition-colors hover:border-line-strong hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RefreshCw size={12} aria-hidden className={envLoading ? "animate-spin" : ""} />
                  <span>{envLoading ? "检测中…" : "重新检测"}</span>
                </button>
              </div>
            </div>

            {envError ? (
              <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
                {envError}
              </p>
            ) : null}

            {!env && envLoading ? (
              <p className="text-xs text-mute">正在检测本地运行时…</p>
            ) : env ? (
              <>
                <div className="space-y-3 rounded-xl border border-line bg-sunk/35 p-3.5">
                  {PACKAGE_GROUPS.map((group) => {
                    const list = groupedCore[group.id]
                    if (!list.length) return null
                    return (
                      <div key={group.id} className="space-y-1.5">
                        <p className="text-xs font-medium text-soft">{group.label}</p>
                        <div className="flex flex-wrap gap-1.5">
                          {list.map((pkg) => (
                            <span
                              key={pkg.name}
                              className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-0.5 font-mono text-[11.5px] text-ink"
                            >
                              <span>{pkg.name}</span>
                              <span className="text-mute">v{pkg.version}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    )
                  })}
                </div>

                <div className="space-y-2 rounded-xl border border-line bg-card/50 px-3.5 py-2.5">
                  <div className="flex items-center gap-1.5">
                    <Package size={13} aria-hidden className="text-soft" />
                    <h3 className="text-xs font-semibold text-ink">当前项目受控扩展包</h3>
                  </div>
                  {env.workspacePydeps.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {env.workspacePydeps.map((dep) => (
                        <span
                          key={dep.name}
                          className="inline-flex items-center gap-1 rounded-lg border border-line bg-sunk px-2 py-0.5 font-mono text-[11.5px] text-ink"
                        >
                          <span>{dep.name}</span>
                          <span className="text-mute">v{dep.version}</span>
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-mute">未安装额外扩展包</p>
                  )}
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </section>

      <section aria-label="方法库" className="overflow-hidden rounded-2xl border border-line bg-card/70">
        <button
          type="button"
          aria-expanded={methodsOpen}
          onClick={() => setMethodsOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-hover/50"
        >
          <span className="flex min-w-0 items-center gap-2">
            <ChevronRight size={14} aria-hidden className={`shrink-0 text-mute transition-transform ${methodsOpen ? "rotate-90" : ""}`} />
            <FlaskConical size={15} aria-hidden className="shrink-0 text-soft" />
            <span className="text-[14px] font-semibold text-ink">方法库</span>
          </span>
          <span className="num shrink-0 text-xs text-mute">{totalMethods} 个方法</span>
        </button>

        {methodsOpen ? (
          <div className="space-y-3 border-t border-line/80 px-4 py-3.5">
            <div className="flex justify-end">
              <input
                type="search"
                aria-label="搜索方法"
                placeholder="搜索方法…"
                value={methodQuery}
                onChange={(e) => setMethodQuery(e.target.value)}
                className="w-full max-w-xs rounded-lg border border-line bg-card px-2.5 py-1.5 text-xs text-ink outline-none focus:border-accent"
              />
            </div>

            {env?.methodCatalog?.length ? (() => {
              const MAX_SEARCH_RESULTS = 80
              const q = methodQuery.trim().toLowerCase()
              const matched = q
                ? env.methodCatalog.filter((item) =>
                    [item.label, item.familyLabel ?? "", item.fn ?? "", item.id, ...(item.assumptions ?? [])]
                      .join(" ")
                      .toLowerCase()
                      .includes(q),
                  )
                : env.methodCatalog
              const truncated = Boolean(q) && matched.length > MAX_SEARCH_RESULTS
              const filtered = truncated ? matched.slice(0, MAX_SEARCH_RESULTS) : matched
              const familyGroups = new Map<string, typeof filtered>()
              for (const item of filtered) {
                const groupLabel = item.family ? (item.familyLabel || item.family) : "内置方法"
                const arr = familyGroups.get(groupLabel) ?? []
                arr.push(item)
                familyGroups.set(groupLabel, arr)
              }
              const tierDot = (tier?: 1 | 2 | 3) =>
                tier === 1
                  ? { cls: "bg-ok", text: "已在本机完成跨实现复现核验" }
                  : tier === 2
                    ? { cls: "bg-mute", text: "开源库作者已与 Stata/R 对数，Kausal 尚未复现" }
                    : { cls: "bg-warn", text: "暂无与 Stata/R 的对数记录，使用时需逐次确认" }

              const renderFamilyItem = (item: (typeof filtered)[number]) => {
                const dot = tierDot(item.tier ?? (item.family ? undefined : 1))
                return (
                  <details key={item.id} className="group px-3.5 py-2.5">
                    <summary className="flex cursor-pointer list-none items-center gap-2 text-[13px] font-medium text-ink">
                      <span
                        role="img"
                        aria-label={dot.text}
                        title={dot.text}
                        className={`inline-block h-2 w-2 shrink-0 rounded-full ${dot.cls}`}
                      />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    </summary>
                    <div className="mt-2 space-y-2 pl-4 text-xs text-soft">
                      {item.assumptions?.length ? (
                        <div className="space-y-1">
                          <p className="font-medium text-ink">识别假设</p>
                          <ul className="list-disc space-y-0.5 pl-4 text-mute">
                            {item.assumptions.map((a, idx) => (
                              <li key={idx}>{a}</li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                      {item.required.length ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-ink">必做诊断</span>
                          {item.required.map((diag) => (
                            <span
                              key={`req-${diag}`}
                              className="inline-flex items-center rounded-lg bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-accent"
                            >
                              {formatDiagnosticLabel(diag)}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {item.recommended.length ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-ink">建议诊断</span>
                          {item.recommended.map((diag) => (
                            <span
                              key={`rec-${diag}`}
                              className="inline-flex items-center rounded-lg border border-line bg-sunk px-2 py-0.5 text-[11.5px] text-soft"
                            >
                              {formatDiagnosticLabel(diag)}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {item.source ? (
                        <p className="text-[11.5px] leading-relaxed text-mute">{item.source}</p>
                      ) : null}
                    </div>
                  </details>
                )
              }

              if (familyGroups.size === 0) {
                return <p className="text-xs text-mute">没有匹配的方法。</p>
              }

              return (
                <div className="space-y-2">
                  {[...familyGroups.entries()].map(([groupLabel, items]) => {
                    const isOpen = Boolean(q) || !!expandedFamilies[groupLabel]
                    return (
                      <div key={groupLabel} className="overflow-hidden rounded-xl border border-line bg-card/70">
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() =>
                            setExpandedFamilies((prev) => ({ ...prev, [groupLabel]: !prev[groupLabel] }))
                          }
                          className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-ink transition-colors hover:bg-hover/50"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <ChevronRight
                              size={13}
                              aria-hidden
                              className={`shrink-0 text-mute transition-transform ${isOpen ? "rotate-90" : ""}`}
                            />
                            <span className="truncate">{groupLabel}</span>
                          </span>
                          <span className="num shrink-0 text-[11px] text-mute">{items.length}</span>
                        </button>
                        {isOpen ? (
                          <div className="divide-y divide-line/70 border-t border-line/70">
                            {items.map(renderFamilyItem)}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                  {truncated ? (
                    <p className="text-xs text-mute">仅显示前 80 项，请继续输入缩小范围</p>
                  ) : null}
                </div>
              )
            })() : null}
          </div>
        ) : null}
      </section>

      <section aria-label="分析流程模板" className="overflow-hidden rounded-2xl border border-line bg-card/70">
        <button
          type="button"
          aria-expanded={templatesOpen}
          onClick={() => setTemplatesOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-hover/50"
        >
          <span className="flex min-w-0 items-center gap-2">
            <ChevronRight size={14} aria-hidden className={`shrink-0 text-mute transition-transform ${templatesOpen ? "rotate-90" : ""}`} />
            <Package size={15} aria-hidden className="shrink-0 text-soft" />
            <span className="text-[14px] font-semibold text-ink">分析流程模板</span>
          </span>
          <span className="num shrink-0 text-xs text-mute">{packages.length} 个</span>
        </button>

        {templatesOpen ? (
          <div className="space-y-2.5 border-t border-line/80 px-4 py-3.5">
            {packages.length > 0 ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={clearingAll || savingPackageId !== null}
                  onClick={() => void handleClearAllPackages()}
                  className="text-xs font-medium text-mute transition-colors hover:text-danger disabled:opacity-40"
                >
                  {clearingAll ? "清空中…" : "清空全部"}
                </button>
              </div>
            ) : null}
            {recipeError ? (
              <p role="alert" className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
                {recipeError}
              </p>
            ) : null}
            {packages.length === 0 ? (
              <p className="rounded-xl border border-line/80 bg-sunk/30 px-3.5 py-2.5 text-xs text-mute">
                暂无已保存的分析模板
              </p>
            ) : (
              <div className="divide-y divide-line/70 overflow-hidden rounded-xl border border-line bg-card/60">
                {packages.map((pkg) => {
                  const checked = enabledById.get(pkg.packageId) === pkg.contentHash
                  const canToggle = Boolean(workspaceId && selection)
                  const busy = savingPackageId === pkg.packageId || clearingAll
                  const desc = cleanTemplateDescription(pkg.description)
                  return (
                    <div
                      key={pkg.packageId}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-hover/40"
                    >
                      <label className={`flex min-w-0 flex-1 items-center gap-3 ${canToggle ? "cursor-pointer" : ""}`}>
                        {canToggle ? (
                          <input
                            type="checkbox"
                            aria-label={`启用模板 ${pkg.name}`}
                            checked={checked}
                            disabled={busy}
                            onChange={() => void handleToggleRecipe(pkg)}
                            className="size-4 shrink-0 accent-accent"
                          />
                        ) : null}
                        <div className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-ink">{pkg.name}</span>
                          {desc ? <p className="mt-0.5 truncate text-xs text-mute">{desc}</p> : null}
                        </div>
                      </label>
                      <button
                        type="button"
                        aria-label={`删除模板 ${pkg.name}`}
                        disabled={busy}
                        onClick={() => void handleDeletePackage(pkg)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs text-mute transition-colors hover:bg-danger-soft hover:text-danger disabled:opacity-40"
                      >
                        <Trash2 size={13} aria-hidden />
                        <span>删除</span>
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        ) : null}
      </section>
    </div>
  )
}
