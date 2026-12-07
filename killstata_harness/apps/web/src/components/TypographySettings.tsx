import katex from "katex"
import { useMemo } from "react"
import type { ReportPreset } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { setPrefs, tr, useLang, usePrefs, type JournalPrefs, type JournalUncertainty } from "../prefs"

export const JOURNAL_PRESET_OPTIONS: readonly {
  id: ReportPreset
  label: string
  enLabel: string
  tag: string
  lang: "zh" | "en"
  serif: boolean
}[] = [
  { id: "default", label: "默认排版", enLabel: "Default", tag: "标准", lang: "zh", serif: false },
  { id: "ej_zh", label: "《经济研究》", enLabel: "Economic Research", tag: "中文顶刊", lang: "zh", serif: true },
  { id: "glsj_zh", label: "《管理世界》", enLabel: "Management World", tag: "中文顶刊", lang: "zh", serif: true },
  { id: "aer", label: "AER", enLabel: "AER", tag: "Top 5", lang: "en", serif: true },
  { id: "qje", label: "QJE", enLabel: "QJE", tag: "Top 5", lang: "en", serif: true },
  { id: "jpe", label: "JPE", enLabel: "JPE", tag: "Top 5", lang: "en", serif: true },
]

const UNCERTAINTY_OPTIONS: readonly { id: JournalUncertainty; zh: string; en: string }[] = [
  { id: "se", zh: "标准误 (SE)", en: "Std. Error (SE)" },
  { id: "t", zh: "t 统计量", en: "t-statistic" },
  { id: "ci", zh: "95% 置信区间", en: "95% CI" },
]

const PRECISION_OPTIONS = [2, 3, 4] as const

const TWFE_EQUATION = String.raw`Y_{it} = \alpha + \beta \,\text{Treat}_{it} + \gamma X'_{it} + \mu_i + \lambda_t + \varepsilon_{it}`

type CoefSample = {
  beta: number
  se: number
  t: number
  ciLow: number
  ciHigh: number
  stars: "" | "*" | "**" | "***"
}

const PREVIEW_ROWS: readonly {
  key: string
  zhLabel: string
  enLabel: string
  cols: readonly [CoefSample, CoefSample, CoefSample]
}[] = [
  {
    key: "treat",
    zhLabel: "数字基础设施 (Treat)",
    enLabel: "Digital Infrastructure (Treat)",
    cols: [
      { beta: 0.1424, se: 0.0311, t: 4.5788, ciLow: 0.0814, ciHigh: 0.2034, stars: "***" },
      { beta: 0.1183, se: 0.0282, t: 4.1950, ciLow: 0.0630, ciHigh: 0.1736, stars: "***" },
      { beta: 0.1092, se: 0.0361, t: 3.0249, ciLow: 0.0384, ciHigh: 0.1800, stars: "**" },
    ],
  },
  {
    key: "size",
    zhLabel: "企业规模 (lnSize)",
    enLabel: "Firm Size (lnSize)",
    cols: [
      { beta: 0.0846, se: 0.0194, t: 4.3608, ciLow: 0.0466, ciHigh: 0.1226, stars: "***" },
      { beta: 0.0621, se: 0.0258, t: 2.4070, ciLow: 0.0115, ciHigh: 0.1127, stars: "**" },
      { beta: 0.0518, se: 0.0291, t: 1.7801, ciLow: -0.0052, ciHigh: 0.1088, stars: "*" },
    ],
  },
]

const R2_VALUES = [0.2146, 0.6832, 0.7124] as const

export function formatCoef(beta: number, stars: string, precision: number, showStars: boolean): string {
  return `${beta.toFixed(precision)}${showStars ? stars : ""}`
}

export function formatUncertainty(sample: CoefSample, uncertainty: JournalUncertainty, precision: number): string {
  if (uncertainty === "se") return `(${sample.se.toFixed(precision)})`
  if (uncertainty === "t") return `(${sample.t.toFixed(precision)})`
  return `[${sample.ciLow.toFixed(precision)}, ${sample.ciHigh.toFixed(precision)}]`
}

function getPreviewCopy(preset: ReportPreset, uncertainty: JournalUncertainty, stars: boolean) {
  const isEn = preset === "aer" || preset === "qje" || preset === "jpe"
  const serifZh = preset === "ej_zh" || preset === "glsj_zh"
  const serifEn = isEn

  if (isEn) {
    const statDesc =
      uncertainty === "se"
        ? "Robust standard errors clustered at the firm level are reported in parentheses."
        : uncertainty === "t"
          ? "Cluster-robust t-statistics at the firm level are reported in parentheses."
          : "95% confidence intervals based on firm-clustered standard errors are reported in brackets."
    const starDesc = stars ? " *** p < 0.01, ** p < 0.05, * p < 0.1." : ""
    const subheader =
      preset === "qje"
        ? "Panel A: Baseline Two-Way Fixed Effects Estimates"
        : preset === "jpe"
          ? "Dependent Variable: Log Total Factor Productivity (lnTFP)"
          : "Dependent Variable: Firm Productivity (lnTFP)"
    return {
      isEn: true,
      serifClass: serifEn ? 'font-["Times_New_Roman","STIX_Two_Text",Georgia,serif]' : "",
      title: "Table 1 — Digital Infrastructure and Firm Productivity",
      subheader,
      cols: ["(1)", "(2)", "(3)"] as const,
      controlsLabel: "Controls",
      controlsVals: ["No", "Yes", "Yes"] as const,
      feLabel: "Firm & Year FE",
      feVals: ["No", "Yes", "Yes"] as const,
      obsLabel: "Observations",
      obsVals: ["12,480", "12,480", "12,480"] as const,
      r2Label: preset === "aer" ? "R²" : "R-squared",
      notePrefix: preset === "jpe" ? "Note.—" : "Notes: ",
      noteBody: `${statDesc}${starDesc}`,
    }
  }

  const statDescZh =
    uncertainty === "se"
      ? "括号内为企业层面聚类稳健标准误"
      : uncertainty === "t"
        ? "括号内为企业层面聚类稳健 t 统计量"
        : "方括号内为企业层面聚类稳健 95% 置信区间"
  const starDescZh =
    stars
      ? preset === "glsj_zh"
        ? "；***、**、* 分别表示在 1%、5%、10% 的水平上显著。"
        : "，***、**、* 分别表示在 1%、5%、10% 水平下显著。"
      : "。"

  return {
    isEn: false,
    serifClass: serifZh ? 'font-["Songti_SC","STSong","Noto_Serif_CJK_SC","SimSun",Georgia,serif]' : "",
    title: "表 1  数字基础设施与企业全要素生产率",
    subheader: preset === "glsj_zh" ? "被解释变量：企业全要素生产率（TFP）" : preset === "ej_zh" ? "基准回归结果" : "",
    cols: ["(1)", "(2)", "(3)"] as const,
    controlsLabel: "控制变量",
    controlsVals: ["未控制", "控制", "控制"] as const,
    feLabel: "个体/年份固定效应",
    feVals: ["否", "是", "是"] as const,
    obsLabel: "观测值",
    obsVals: ["12,480", "12,480", "12,480"] as const,
    r2Label: "R²",
    notePrefix: "注：",
    noteBody: `${statDescZh}${starDescZh}`,
  }
}

export function TypographySettings() {
  const lang = useLang()
  const journal = usePrefs((p) => p.journal)

  const patchJournal = (patch: Partial<JournalPrefs>) => {
    const next = { ...journal, ...patch }
    setPrefs({ journal: next })
    if (!isDemoReadOnly()) void api.saveTypography(next).catch(() => {})
  }

  const copy = useMemo(
    () => getPreviewCopy(journal.preset, journal.uncertainty, journal.stars),
    [journal.preset, journal.uncertainty, journal.stars],
  )

  const equationHtml = useMemo(
    () => katex.renderToString(TWFE_EQUATION, { displayMode: true, throwOnError: false }),
    [],
  )

  return (
    <div className="min-w-0 flex-1 space-y-5 px-6 pb-6 max-sm:px-4">
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-ink">{tr(lang, "期刊排版", "Journal Typography")}</h2>
      </div>

      <section
        aria-label={tr(lang, "排版偏好设置", "Typography preferences")}
        className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card"
      >
        <div className="space-y-2.5 px-4 py-3.5">
          <p className="text-[13.5px] font-medium text-ink">{tr(lang, "默认期刊体例", "Default journal style")}</p>
          <div
            role="radiogroup"
            aria-label={tr(lang, "默认期刊体例", "Default journal style")}
            className="grid grid-cols-3 gap-2 max-sm:grid-cols-2"
          >
            {JOURNAL_PRESET_OPTIONS.map((opt) => {
              const active = journal.preset === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => patchJournal({ preset: opt.id })}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors max-sm:flex-col max-sm:items-start max-sm:gap-0.5 ${
                    active
                      ? "border-accent bg-accent-soft font-semibold text-accent"
                      : "border-line bg-sunk/50 text-soft hover:border-line-strong hover:bg-hover hover:text-ink"
                  }`}
                >
                  <span className="truncate max-sm:w-full">{opt.label}</span>
                  <span className={`shrink-0 text-[10px] ${active ? "text-accent/80" : "text-mute"}`}>{opt.tag}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <p className="text-[13.5px] font-medium text-ink">{tr(lang, "括号统计量", "Parenthetical statistic")}</p>
          <div
            role="radiogroup"
            aria-label={tr(lang, "括号统计量", "Parenthetical statistic")}
            className="inline-flex rounded-lg border border-line bg-sunk p-0.5"
          >
            {UNCERTAINTY_OPTIONS.map((opt) => {
              const active = journal.uncertainty === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => patchJournal({ uncertainty: opt.id })}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    active ? "bg-card text-ink shadow-xs" : "text-soft hover:text-ink"
                  }`}
                >
                  {tr(lang, opt.zh, opt.en)}
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <p className="text-[13.5px] font-medium text-ink">{tr(lang, "小数位数", "Decimal places")}</p>
          <div
            role="radiogroup"
            aria-label={tr(lang, "小数位数", "Decimal places")}
            className="inline-flex rounded-lg border border-line bg-sunk p-0.5"
          >
            {PRECISION_OPTIONS.map((n) => {
              const active = journal.precision === n
              return (
                <button
                  key={n}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => patchJournal({ precision: n })}
                  className={`num min-w-[2.5rem] rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    active ? "bg-card text-ink shadow-xs" : "text-soft hover:text-ink"
                  }`}
                >
                  {n} {tr(lang, "位", "dp")}
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 px-4 py-3.5">
          <div className="flex items-center gap-2">
            <p className="text-[13.5px] font-medium text-ink">{tr(lang, "显著性星号", "Significance stars")}</p>
            <span className="rounded bg-sunk px-1.5 py-0.5 font-mono text-[11px] text-mute">* / ** / ***</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={journal.stars}
            aria-label={tr(lang, "显著性星号", "Significance stars")}
            onClick={() => patchJournal({ stars: !journal.stars })}
            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
              journal.stars ? "border-accent bg-accent" : "border-line-strong bg-sunk"
            }`}
          >
            <span
              aria-hidden
              className={`inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform ${
                journal.stars ? "translate-x-4" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>
      </section>

      <section
        aria-label={tr(lang, "排版预览", "Typography preview")}
        data-preview-preset={journal.preset}
        className="space-y-3 rounded-xl border border-line bg-card p-4"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[11px] font-semibold tracking-wider text-mute">{tr(lang, "排版预览", "Preview")}</h3>
          <span className="rounded-md border border-line bg-sunk px-2 py-0.5 text-[11px] text-soft">
            {JOURNAL_PRESET_OPTIONS.find((o) => o.id === journal.preset)?.label}
          </span>
        </div>

        <div className={`space-y-2 text-ink ${copy.serifClass}`}>
          <div className={copy.isEn ? "text-center" : "text-left"}>
            <p className="text-[13.5px] font-semibold tracking-tight text-ink">{copy.title}</p>
            {copy.subheader ? <p className="mt-0.5 text-[11.5px] text-soft">{copy.subheader}</p> : null}
          </div>

          <div className="overflow-x-auto">
            <table className="ks-three-line">
              <thead>
                <tr>
                  <th className="text-left" scope="col">{copy.isEn ? "Variable" : "变量"}</th>
                  {copy.cols.map((c) => (
                    <th key={c} className="text-right" scope="col">{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {PREVIEW_ROWS.map((row) => (
                  <tr key={row.key}>
                    <td className="text-left font-medium text-ink">{copy.isEn ? row.enLabel : row.zhLabel}</td>
                    {row.cols.map((col, idx) => (
                      <td key={idx} className="num text-right">
                        <div className="font-medium text-ink">
                          {formatCoef(col.beta, col.stars, journal.precision, journal.stars)}
                        </div>
                        <div className="text-[11px] text-mute">
                          {formatUncertainty(col, journal.uncertainty, journal.precision)}
                        </div>
                      </td>
                    ))}
                  </tr>
                ))}
                <tr className="ks-three-line-sep text-soft">
                  <td className="text-left">{copy.controlsLabel}</td>
                  {copy.controlsVals.map((v, i) => (
                    <td key={i} className="text-right">{v}</td>
                  ))}
                </tr>
                <tr className="text-soft">
                  <td className="text-left">{copy.feLabel}</td>
                  {copy.feVals.map((v, i) => (
                    <td key={i} className="text-right">{v}</td>
                  ))}
                </tr>
                <tr className="text-soft">
                  <td className="text-left">{copy.obsLabel}</td>
                  {copy.obsVals.map((v, i) => (
                    <td key={i} className="num text-right">{v}</td>
                  ))}
                </tr>
                <tr className="text-soft">
                  <td className="text-left">{copy.r2Label}</td>
                  {R2_VALUES.map((v, i) => (
                    <td key={i} className="num text-right">{v.toFixed(journal.precision)}</td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>

          <p className="text-[11px] leading-relaxed text-mute">
            <span className="font-medium text-soft">{copy.notePrefix}</span>
            {copy.noteBody}
          </p>
        </div>

        <div className="border-t border-line pt-3">
          <div
            role="region"
            aria-label={tr(lang, "双向固定效应方程预览", "Two-way fixed effects equation preview")}
            className="overflow-x-auto rounded-lg bg-sunk/55 px-3 py-1.5 text-center text-ink"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: 离线 KaTeX 对静态常量 TWFE 方程渲染
            dangerouslySetInnerHTML={{ __html: equationHtml }}
          />
        </div>
      </section>
    </div>
  )
}
