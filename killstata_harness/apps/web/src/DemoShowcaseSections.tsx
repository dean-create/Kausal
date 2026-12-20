// 公开演示页的结果复现面板与下方说明分段；严禁硬编码版本号，下载入口统一走 releases/latest。
import { ArrowUpRight, Check, Copy, Download, TriangleAlert } from "lucide-react"
import { useState } from "react"
import type { Interaction } from "../../../packages/contract/src"
import { InteractionCard } from "./components/Interaction"
import { Logo } from "./components/Logo"
import { ResultsCompare } from "./components/Results"
import type { DemoManifest, DemoRecording } from "./demo-format"
import { demoFileURL } from "./demo-loader"
import {
  DEMO_COUNTEREXAMPLE,
  DEMO_REPRO_FILES,
  formatDemoBytes,
  KAUSAL_MAC_DMG_URL,
  KAUSAL_RELEASES_URL,
  KAUSAL_REPO_URL,
  KAUSAL_WIN_SETUP_URL,
} from "./demo-showcase-data"

const ROLE_TEXT: Record<"input" | "output" | "code", string> = {
  input: "输入",
  output: "产物",
  code: "程序",
}

const COMPARISON_ROWS: ReadonlyArray<{ stage: string; legacy: string; kausal: string }> = [
  {
    stage: "数据体检与清洗",
    legacy: "手工翻表核对缺失、编码与合并重复键，删样原因散落在聊天或注释里",
    kausal: "自动生成全表画像与变量标签字典，强制用 sample_flow.json 记录每步删样",
  },
  {
    stage: "识别设计与估计",
    legacy: "直接把变量塞进回归命令，容易误控碰撞变量或忽略自由度口径差异",
    kausal: "执行前弹出主规格确认卡与交互因果图，内置千余实证方法与跨库口径提醒",
  },
  {
    stage: "顶刊图表精修",
    legacy: "调配色、字号或置信区间需要反复改脚本重跑，耗时耗力",
    kausal: "画布内直接切换期刊配色、置信水平与基准线，即时导出 SVG / 600 DPI PNG / PDF",
  },
  {
    stage: "论文正文同步",
    legacy: "增删控制变量后肉眼逐处核对系数、星号与方向词，极易漏改",
    kausal: "导出绑定槽位的 Markdown / LaTeX / Word 草稿，重跑一键刷新并附变动审计单",
  },
  {
    stage: "复现与审稿留档",
    legacy: "投稿前临时补整理代码与依赖环境，换机重跑经常路径报错或末位漂移",
    kausal: "无网干净目录逐字节重放校验，打包可脱离主程序运行的离线复现包与核验页",
  },
]

const EVIDENCE_STEPS: ReadonlyArray<{ step: string; title: string; detail: string }> = [
  {
    step: "1",
    title: "只读输入与读取确认",
    detail: "原始 CSV、Excel、Stata、SPSS 与 Parquet 文件保持只读；表头行数与字符编码经人工确认后写入输入哈希清单。",
  },
  {
    step: "2",
    title: "主规格确认与决定账本",
    detail: "估计目标、固定效应、聚类层级与删样范围按「研究者确认 / 研究约定 / 模型默认」分账记录，不静默替换变量或样本。",
  },
  {
    step: "3",
    title: "干净目录逐字节重放",
    detail: "隔离外部网络与旧会话状态，从只读输入独立重跑脚本并比对核心估计结果与样本流 SHA-256。",
  },
  {
    step: "4",
    title: "分层核验与离线交付",
    detail: "结合跨库独立复算、行顺序打乱不变性与合成真值冒烟完成核验，导出离线复现包与伴随 Stata .do 参考脚本。",
  },
]

export type DemoCaseMode = "pass" | "counterexample"

export function DemoCaseToggle({ value, onChange }: { value: DemoCaseMode; onChange: (next: DemoCaseMode) => void }) {
  const baseBtn = "flex-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] transition-colors sm:flex-none"
  return (
    <div role="group" aria-label="演示案例切换" className="flex flex-wrap gap-1 rounded-lg border border-line bg-card p-0.5">
      <button type="button" aria-pressed={value === "pass"} onClick={() => onChange("pass")}
        className={`${baseBtn} ${value === "pass" ? "bg-sunk font-semibold text-ink" : "text-soft hover:text-ink"}`}>
        通过案例：双向固定效应
      </button>
      <button type="button" aria-pressed={value === "counterexample"} onClick={() => onChange("counterexample")}
        className={`${baseBtn} ${value === "counterexample" ? "bg-warn-soft font-semibold text-warn" : "text-soft hover:text-ink"}`}>
        警报反例：平行趋势未通过
      </button>
    </div>
  )
}

export function DemoCounterexamplePanel() {
  const { points, pretrendWaldF, pretrendWaldP, verdicts, originalClaim, guardNotice } = DEMO_COUNTEREXAMPLE
  const left = 46, right = 442, top = 20, bottom = 152, yMin = -0.20, yMax = 0.25
  const xAt = (idx: number) => left + (idx / Math.max(1, points.length - 1)) * (right - left)
  const yAt = (val: number) => bottom - ((val - yMin) / (yMax - yMin)) * (bottom - top)
  const cutoffX = (xAt(3) + xAt(4)) / 2
  const linePath = points.map((pt, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(pt.estimate).toFixed(1)}`).join(" ")

  return (
    <div className="space-y-3.5 text-xs text-soft">
      <div role="alert" className="flex items-start gap-2 rounded-xl border border-warn/35 bg-warn-soft px-3 py-2.5 text-warn">
        <TriangleAlert size={15} aria-hidden="true" className="mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1 space-y-0.5 break-words">
          <p className="text-[12.5px] font-semibold">可复现 ≠ 因果成立：平行趋势检验未通过</p>
          <p className="num text-[11.5px]">事前联合 Wald 检验 F = {pretrendWaldF.toFixed(2)}，p = {pretrendWaldP.toFixed(3)} &lt; 0.05</p>
        </div>
      </div>

      <div className="rounded-xl border border-line bg-card p-3">
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] font-semibold text-ink">事件研究动态系数（95% 置信区间）</span>
          <span className="num font-mono text-[11px] text-warn">Wald p = {pretrendWaldP.toFixed(3)}</span>
        </div>
        <svg viewBox="0 0 460 182" role="img" aria-label="事件研究平行趋势未通过反例系数图" className="h-auto w-full">
          <rect x={left - 10} y={top} width={xAt(2) - left + 22} height={bottom - top} rx={6} fill="var(--color-warn-soft)" stroke="var(--color-warn)" strokeOpacity="0.35" strokeDasharray="3 3" />
          <text x={left - 2} y={top + 13} fill="var(--color-warn)" fontSize="10" fontWeight="600">事前趋势显著偏离</text>
          {[-0.15, 0, 0.15].map((tick) => (
            <g key={tick}>
              <line x1={left} x2={right} y1={yAt(tick)} y2={yAt(tick)} stroke={tick === 0 ? "var(--color-line-strong)" : "var(--color-line)"} strokeDasharray={tick === 0 ? "4 3" : undefined} strokeWidth={tick === 0 ? 1.2 : 0.8} />
              <text x={left - 7} y={yAt(tick) + 3.5} textAnchor="end" fill="var(--color-mute)" fontSize="10">{tick === 0 ? "0.00" : tick > 0 ? `+${tick.toFixed(2)}` : tick.toFixed(2)}</text>
            </g>
          ))}
          <line x1={cutoffX} x2={cutoffX} y1={top} y2={bottom} stroke="var(--color-mute)" strokeDasharray="3 3" strokeWidth="1" />
          <path d={linePath} fill="none" stroke="var(--color-line-strong)" strokeWidth="1.25" />
          {points.map((pt, idx) => {
            const cx = xAt(idx), cy = yAt(pt.estimate), isPre = (pt.period ?? 0) <= -2
            const color = isPre ? "var(--color-warn)" : "var(--color-accent)"
            const ciLo = yAt(pt.estimate - 1.96 * pt.se), ciHi = yAt(pt.estimate + 1.96 * pt.se)
            return (
              <g key={pt.label}>
                {!pt.isRef && pt.se > 0 ? (
                  <>
                    <line x1={cx} x2={cx} y1={ciHi} y2={ciLo} stroke={color} strokeWidth="1.5" />
                    <line x1={cx - 3.5} x2={cx + 3.5} y1={ciHi} y2={ciHi} stroke={color} strokeWidth="1.3" />
                    <line x1={cx - 3.5} x2={cx + 3.5} y1={ciLo} y2={ciLo} stroke={color} strokeWidth="1.3" />
                  </>
                ) : null}
                <circle cx={cx} cy={cy} r={pt.isRef ? 3.5 : 3.8} fill={pt.isRef ? "var(--color-card)" : color} stroke={pt.isRef ? "var(--color-mute)" : "var(--color-card)"} strokeWidth={pt.isRef ? 1.6 : 1.1} />
                <text x={cx} y={bottom + 18} textAnchor="middle" fill={isPre ? "var(--color-warn)" : "var(--color-mute)"} fontSize="10">{pt.label}</text>
              </g>
            )
          })}
          <text x={cutoffX + 5} y={top + 13} fill="var(--color-mute)" fontSize="9.5">政策时点</text>
        </svg>
      </div>

      <div className="divide-y divide-line rounded-xl border border-line bg-card">
        {verdicts.map((item) => (
          <div key={item.text} className="flex items-start gap-2 px-3 py-2 text-[12px]">
            <span className={`mt-0.5 shrink-0 font-semibold ${item.kind === "ok" ? "text-ok" : "text-warn"}`} aria-hidden="true">{item.kind === "ok" ? "✓" : "⚠"}</span>
            <span className="min-w-0 flex-1 break-words text-ink">{item.text}</span>
          </div>
        ))}
      </div>

      <div className="space-y-1 rounded-xl border border-line bg-card px-3 py-2.5 text-[11.5px] leading-relaxed">
        <p className="text-mute line-through">{originalClaim}</p>
        <p className="text-ink">{guardNotice}</p>
      </div>
    </div>
  )
}

export function DemoReproPanel({
  manifest,
  recording,
  confirmations,
  hasResults,
  showResults,
  onToggleResults,
  onJumpToEnd,
  downloadingPkg,
  onDownloadPackage,
}: {
  manifest: DemoManifest
  recording: DemoRecording
  confirmations: Interaction[]
  hasResults: boolean
  showResults: boolean
  onToggleResults: () => void
  onJumpToEnd: () => void
  downloadingPkg: boolean
  onDownloadPackage: () => void
}) {
  const [copiedSha, setCopiedSha] = useState(false)
  const pkgFile = manifest.files.find((f) => f.path === "outputs/package.zip")
  const { facts, toolchain } = recording.meta
  const deliveries = recording.events.flatMap(({ ev }) => (ev.type === "delivery.created" ? [ev.delivery] : []))
  const rawReproFiles = deliveries[deliveries.length - 1]?.reproduction?.files ?? []
  const reproEntries = rawReproFiles.map((rf) => {
    const manifestEntry = manifest.files.find((f) => f.path === rf.path || f.path === `outputs/${rf.path}`)
    const meta = DEMO_REPRO_FILES.find((item) => rf.path.endsWith(item.suffix))
    return {
      path: rf.path,
      key: meta?.key ?? rf.path.split("/").pop() ?? rf.path,
      label: meta?.label ?? rf.path,
      bytes: manifestEntry?.bytes,
      matched: rf.result === "match" && Boolean(manifestEntry),
    }
  })
  const matchedCount = reproEntries.filter((entry) => entry.matched).length
  const allMatched = reproEntries.length > 0 && matchedCount === reproEntries.length

  const copySha = async (sha: string) => {
    try {
      await navigator.clipboard.writeText(sha)
      setCopiedSha(true)
      window.setTimeout(() => setCopiedSha(false), 1800)
    } catch { /* 剪贴板权限受限时静默保留完整 title 悬停与文本。 */ }
  }

  return (
    <div className="space-y-4 text-xs text-soft">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line pb-3">
        <p className="num text-[12.5px] text-ink">
          两表 {facts.leftRows} / {facts.rightRows} 行，匹配 {facts.matchedRows} 行；{facts.entityCount} 个实体，{facts.years.join("–")} 年。
        </p>
        <span className="num font-mono text-[11px] text-mute">pyfixest 0.70.0 · Python {toolchain.pythonVersion}</span>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[12.5px] font-semibold text-ink">固定效应回归结果</h2>
          {hasResults ? (
            <button
              type="button"
              onClick={onToggleResults}
              aria-expanded={showResults}
              className="text-[12px] font-medium text-accent hover:underline underline-offset-2"
            >
              {showResults ? "收起结果" : "查看演示结果"}
            </button>
          ) : (
            <button
              type="button"
              onClick={onJumpToEnd}
              className="text-[12px] font-medium text-accent hover:underline underline-offset-2"
            >
              跳至结果
            </button>
          )}
        </div>
        {hasResults ? (
          showResults ? (
            <div className="thin-scroll max-h-80 overflow-auto">
              <ResultsCompare />
            </div>
          ) : (
            <p className="text-[12px] text-mute">已收起回归三线表，点击右上角可随时展开。</p>
          )
        ) : (
          <p className="rounded-xl border border-line bg-card px-3 py-3 text-[12px] text-mute">
            左侧正在回放数据检查与规格确认，稍后自动填入真实估计三线表。
          </p>
        )}
      </div>

      {reproEntries.length > 0 || pkgFile ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[12.5px] font-semibold text-ink">干净目录复现校验</h2>
            {reproEntries.length > 0 ? (
              <span className={`num text-[11px] font-medium ${allMatched ? "text-ok" : "text-warn"}`}>
                {matchedCount} / {reproEntries.length} 逐字节一致
              </span>
            ) : null}
          </div>
          <div className="divide-y divide-line rounded-xl border border-line bg-card">
            {reproEntries.map((item) => (
              <div key={item.path} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="min-w-0">
                  <div className="truncate font-mono text-[11.5px] text-ink">{item.key}</div>
                  <div className="truncate text-[11px] text-mute">{item.label}</div>
                </div>
                <div className="flex shrink-0 items-center gap-2.5">
                  {typeof item.bytes === "number" ? <span className="num font-mono text-[11px] text-mute">{formatDemoBytes(item.bytes)}</span> : null}
                  <span className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${item.matched ? "bg-ok-soft text-ok" : "bg-warn-soft text-warn"}`}>
                    {item.matched ? "一致" : "未匹配"}
                  </span>
                </div>
              </div>
            ))}
            {pkgFile ? (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-sunk/60 px-3 py-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[11.5px] font-medium text-ink">outputs/package.zip</span>
                  <span className="num font-mono text-[11px] text-mute">{formatDemoBytes(pkgFile.bytes)}</span>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-mute">
                  <span>双空目录独立重放一致</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono" title={pkgFile.sha256}>{pkgFile.sha256.slice(0, 12)}…</span>
                  <button
                    type="button"
                    onClick={() => void copySha(pkgFile.sha256)}
                    aria-label="复制复现包 SHA-256"
                    className="inline-flex items-center rounded p-0.5 text-soft hover:bg-hover hover:text-ink"
                  >
                    {copiedSha ? <Check size={11} className="text-ok" aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                  </button>
                </div>
              </div>
              <button
                type="button"
                disabled={downloadingPkg}
                onClick={onDownloadPackage}
                className="inline-flex items-center gap-1 rounded-lg border border-line-strong bg-card px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
              >
                <Download size={12} aria-hidden="true" />
                <span>{downloadingPkg ? "校验中…" : "校验并下载"}</span>
              </button>
            </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="space-y-2 border-t border-line pt-3">
        {confirmations.length ? (
          <details>
            <summary className="cursor-pointer font-medium text-accent hover:underline underline-offset-2">查看演示设定与预设确认</summary>
            <div role="region" aria-label="演示设定与预设确认" tabIndex={0} className="thin-scroll mt-2 max-h-64 space-y-2 overflow-y-auto break-words">
              <p className="leading-relaxed">以下是录制时的预设确认，只供回看，不代表你的当前授权。</p>
              {confirmations.map((i) => <InteractionCard key={i.id} i={i} />)}
            </div>
          </details>
        ) : null}

        <details>
          <summary className="cursor-pointer font-medium text-soft hover:text-ink">查看公开数据与程序（{manifest.files.length} 项）</summary>
          <ul className="mt-2 divide-y divide-line rounded-xl border border-line bg-card">
            {manifest.files.map((f) => (
              <li key={f.path} className="flex items-center justify-between gap-2 px-3 py-1.5">
                <a className="min-w-0 truncate font-mono text-[11px] text-ink underline-offset-2 hover:text-accent hover:underline" href={demoFileURL(manifest, f.path)} download title={f.path}>
                  {f.path}
                </a>
                <span className="num shrink-0 font-mono text-[10.5px] text-mute">
                  {ROLE_TEXT[f.role]} · {formatDemoBytes(f.bytes)}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 leading-relaxed text-mute">{recording.meta.note}</p>
        </details>
      </div>
    </div>
  )
}

export function DemoShowcaseSections({
  pkgSha256,
  onDownloadPackage,
  downloadingPkg,
}: {
  pkgSha256?: string
  onDownloadPackage?: () => void
  downloadingPkg: boolean
}) {
  const [copiedCmd, setCopiedCmd] = useState(false)
  const replayCmd = 'python kausal-synthetic-panel-v1-repro.zip --output "$PWD/verify"'

  const copyCmd = async () => {
    try {
      await navigator.clipboard.writeText(replayCmd)
      setCopiedCmd(true)
      window.setTimeout(() => setCopiedCmd(false), 1800)
    } catch { /* 静默降级 */ }
  }

  return (
    <>
      <section id="comparison" aria-labelledby="demo-compare-heading" className="mt-16 border-t border-line bg-sunk/55 py-16 sm:mt-20 sm:py-22">
        <div className="mx-auto max-w-[1320px] px-5 sm:px-8">
          <h2 id="demo-compare-heading" className="text-[clamp(1.4rem,2.4vw,1.95rem)] font-semibold leading-[1.22] tracking-[-0.025em] text-ink">
            把原本分散在多款工具里的实证环节，<br className="hidden sm:inline" />收进一条可核查链路。
          </h2>

          <div className="mt-10 hidden md:block">
            <table className="ks-three-line text-left">
              <thead>
                <tr>
                  <th className="w-[19%] py-3 pl-0 pr-6 text-[12px]">研究环节</th>
                  <th className="w-[37%] py-3 px-6 text-[12px]">传统手工流程</th>
                  <th className="w-[44%] py-3 pl-6 pr-0 text-[12px] text-ink">Kausal 本地工作台</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {COMPARISON_ROWS.map((row) => (
                  <tr key={row.stage}>
                    <td className="py-4 pl-0 pr-6 text-[14px] font-medium text-ink">{row.stage}</td>
                    <td className="py-4 px-6 text-[13.5px] leading-relaxed text-mute">{row.legacy}</td>
                    <td className="py-4 pl-6 pr-0 text-[13.5px] leading-relaxed text-ink">{row.kausal}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <dl className="mt-8 divide-y divide-line border-y border-ink md:hidden">
            {COMPARISON_ROWS.map((row) => (
              <div key={row.stage} className="space-y-1.5 py-4">
                <dt className="text-[14px] font-semibold text-ink">{row.stage}</dt>
                <dd className="text-[13px] leading-relaxed text-mute">传统：{row.legacy}</dd>
                <dd className="text-[13px] leading-relaxed text-ink">Kausal：{row.kausal}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section id="reproducibility" aria-labelledby="demo-repro-heading" className="border-t border-line bg-bg py-16 sm:py-22">
        <div className="mx-auto grid max-w-[1320px] grid-cols-1 gap-10 px-5 sm:px-8 lg:grid-cols-12 lg:gap-14">
          <div className="space-y-4 lg:col-span-5">
            <h2 id="demo-repro-heading" className="text-[clamp(1.45rem,2.5vw,2rem)] font-semibold leading-[1.2] tracking-[-0.025em] text-ink text-balance">
              复现不是口号，是一条能在本机验证的证据链。
            </h2>
            <p className="max-w-[44ch] text-[14.5px] leading-[1.7] text-soft">
              研究数据与 Python 计量环境始终留在本机，原始文件只读保护、不经第三方中转服务器；支持自带 26 家模型服务商密钥（含国内免费试用额度入口）或本机 Ollama 离线运行。
            </p>
            <p className="max-w-[44ch] text-[13px] leading-relaxed text-mute">
              Kausal 负责把计算、样本变化与依赖版本固化为可审计证据；因果识别假设与经济学解释边界始终交由研究者本人判断。
            </p>
          </div>

          <div className="space-y-6 lg:col-span-7">
            <ol className="divide-y divide-line border-y border-line">
              {EVIDENCE_STEPS.map((item) => (
                <li key={item.step} className="grid grid-cols-[28px_minmax(0,1fr)] gap-4 py-4">
                  <span className="num pt-0.5 font-mono text-[12px] font-medium text-accent">{item.step}</span>
                  <div>
                    <h3 className="text-[14.5px] font-semibold text-ink">{item.title}</h3>
                    <p className="mt-1 text-[13.5px] leading-relaxed text-soft">{item.detail}</p>
                  </div>
                </li>
              ))}
            </ol>

            <div className="rounded-xl border border-line bg-sunk px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <code className="break-all font-mono text-[12px] text-ink">{replayCmd}</code>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void copyCmd()}
                    className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11.5px] font-medium text-soft hover:bg-hover hover:text-ink"
                  >
                    {copiedCmd ? <Check size={12} className="text-ok" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    <span>{copiedCmd ? "已复制" : "复制命令"}</span>
                  </button>
                  {onDownloadPackage ? (
                    <button
                      type="button"
                      disabled={downloadingPkg}
                      onClick={onDownloadPackage}
                      className="inline-flex items-center gap-1 rounded-md border border-line bg-card px-2 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                    >
                      <Download size={12} aria-hidden="true" />
                      <span>获取复现包</span>
                    </button>
                  ) : null}
                </div>
              </div>
              {pkgSha256 ? (
                <p className="mt-1.5 break-all font-mono text-[11px] text-mute">SHA-256 · {pkgSha256}</p>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      <section id="download" aria-labelledby="demo-download-heading" className="border-t border-line bg-sunk/65 py-14 sm:py-18">
        <div className="mx-auto flex max-w-[1320px] flex-col gap-6 px-5 sm:px-8 lg:flex-row lg:items-end lg:justify-between">
          <div className="space-y-2">
            <h2 id="demo-download-heading" className="text-[clamp(1.4rem,2.4vw,1.9rem)] font-semibold tracking-[-0.025em] text-ink">
              在本机用你自己的数据跑一遍。
            </h2>
            <p className="max-w-[54ch] text-[14px] leading-relaxed text-soft">
              MIT 开源桌面应用，下载链接始终指向 GitHub Releases 最新正式版本；Windows 提供图形安装向导与离线 Python 环境，macOS 提供 Apple Silicon 磁盘映像。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <a
              href={KAUSAL_MAC_DMG_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg bg-ink px-4 py-2.5 text-[13.5px] font-medium text-bg transition-opacity hover:opacity-90"
            >
              <Download size={14} aria-hidden="true" />
              <span>macOS 安装包</span>
            </a>
            <a
              href={KAUSAL_WIN_SETUP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-card px-4 py-2.5 text-[13.5px] font-medium text-ink transition-colors hover:bg-hover"
            >
              <Download size={14} aria-hidden="true" />
              <span>Windows 安装向导</span>
            </a>
            <a
              href={KAUSAL_RELEASES_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2 py-2 text-[13px] font-medium text-soft underline-offset-4 hover:text-ink hover:underline"
            >
              <span>全部发行文件</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>
          </div>
        </div>
      </section>

      <footer className="border-t border-line bg-bg py-6 text-[12px] text-mute">
        <div className="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-3 px-5 sm:px-8">
          <div className="flex flex-wrap items-center gap-2 text-soft">
            <Logo size={16} className="text-ink" />
            <span className="font-medium text-ink">Kausal</span>
            <span aria-hidden="true">·</span>
            <span>MIT License</span>
            <span aria-hidden="true">·</span>
            <span className="text-mute">复现一致不代表因果识别成立</span>
          </div>
          <a
            href={KAUSAL_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-soft hover:text-ink"
          >
            <span>GitHub</span>
            <ArrowUpRight size={12} aria-hidden="true" />
          </a>
        </div>
      </footer>
    </>
  )
}
