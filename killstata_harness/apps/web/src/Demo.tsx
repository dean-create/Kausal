import { ArrowUpRight, Download, FastForward, Moon, Pause, Play, RotateCcw, ShieldCheck, Sun } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { DesktopTitlebar } from "./components/DesktopTitlebar"
import { LazyBoundary, retryableLazy } from "./components/ErrorBoundary"
import { Logo } from "./components/Logo"
import { Thread } from "./components/Thread"
import { WEB_BASE_URL, type DemoManifest, type DemoRecording } from "./demo-format"
import { fetchAndVerifyDemoFile, loadDemo } from "./demo-loader"
import {
  buildDemoManuscriptDownload,
  DEMO_DAG_INITIAL,
  DEMO_DAG_INITIAL_ANALYSIS,
  DEMO_MANUSCRIPT_AUDIT,
  DEMO_PLOT_POINTS,
  evaluateDemoDag,
  isLocalRuntime,
  KAUSAL_RELEASES_URL,
  KAUSAL_REPO_URL,
  sanitizeDemoEvent,
} from "./demo-showcase-data"
import { DemoCaseToggle, DemoCounterexamplePanel, DemoReproPanel, DemoShowcaseSections, type DemoCaseMode } from "./DemoShowcaseSections"
import { beginDemo, closePanel, emitDemoEvent, resetDemo, useStore } from "./store"
import { enterApp } from "./Welcome"

const PlotStudio = retryableLazy(() => import("./components/PlotStudio").then((m) => ({ default: m.PlotStudio })))
const CausalDagDrawer = retryableLazy(() => import("./components/CausalDagDrawer").then((m) => ({ default: m.CausalDagDrawer })))
const LiveManuscriptPanel = retryableLazy(() => import("./components/LiveManuscriptPanel").then((m) => ({ default: m.LiveManuscriptPanel })))

type DemoTab = "results" | "plot" | "dag" | "manuscript"

const DEMO_TABS: ReadonlyArray<{ id: DemoTab; label: string }> = [
  { id: "results", label: "结果与复现" },
  { id: "plot", label: "图表精修" },
  { id: "dag", label: "因果图" },
  { id: "manuscript", label: "活论文" },
]

function detectDarkMode(): boolean {
  if (typeof document === "undefined") return false
  const explicit = document.documentElement.dataset.theme
  if (explicit === "dark") return true
  if (explicit === "light") return false
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches
}

function deriveMilestones(recording: DemoRecording): Array<{ label: string; t: number }> {
  const list = recording.events
  if (list.length === 0) return []
  const maxT = list[list.length - 1]!.t
  const specT = list.find(({ ev }) => ev.type === "interaction.requested")?.t
  const resultT = list.find(({ ev }) => ev.type === "result.saved")?.t
  const items: Array<{ label: string; t: number }> = [{ label: "起点", t: 0 }]
  if (typeof specT === "number" && specT > 0) items.push({ label: "规格确认", t: specT })
  if (typeof resultT === "number" && resultT > (specT ?? 0)) items.push({ label: "估计结果", t: resultT })
  if (maxT > (resultT ?? 0)) items.push({ label: "完成", t: maxT })
  return items
}

function triggerTextDownload(filename: string, content: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }))
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export default function Demo() {
  const [loaded, setLoaded] = useState<{ manifest: DemoManifest; recording: DemoRecording }>()
  const [error, setError] = useState("")
  const [playing, setPlaying] = useState(false)
  const [elapsedMs, setElapsedMs] = useState(0)
  const [activeTab, setActiveTab] = useState<DemoTab>("results")
  const [demoCase, setDemoCase] = useState<DemoCaseMode>("pass")
  const [resultsCollapsed, setResultsCollapsed] = useState(false)
  const [downloadingPkg, setDownloadingPkg] = useState(false)
  const [downloadErr, setDownloadErr] = useState("")
  const [dark, setDark] = useState(detectDarkMode)
  const next = useRef(0)
  const elapsed = useRef(0)
  const baseRef = useRef(0)
  const localHost = useMemo(() => isLocalRuntime(), [])
  const results = useStore((s) => s.results)
  const opened = useStore((s) => s.panelOpen || s.drawerOpen)

  const confirmations = useMemo(
    () => loaded?.recording.events.flatMap(({ ev }) => ev.type === "interaction.requested" && ev.interaction.kind === "question" ? [ev.interaction] : []) ?? [],
    [loaded],
  )
  const totalMs = useMemo(
    () => loaded?.recording.events.reduce((m, e) => Math.max(m, e.t), 0) ?? 0,
    [loaded],
  )
  const milestones = useMemo(
    () => loaded ? deriveMilestones(loaded.recording) : [],
    [loaded],
  )
  const pkgFile = useMemo(
    () => loaded?.manifest.files.find((f) => f.path === "outputs/package.zip"),
    [loaded],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadDemo(controller.signal)
      .then((d) => {
        if (controller.signal.aborted) return
        beginDemo(d.recording)
        setLoaded(d)
        setElapsedMs(0)
        setPlaying(true)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message)
      })
    return () => {
      controller.abort()
      resetDemo()
    }
  }, [])

  useEffect(() => {
    if (opened) {
      setActiveTab("results")
      setDemoCase("pass")
      setResultsCollapsed(false)
    }
  }, [opened])

  useEffect(() => {
    if (!loaded || !playing) return
    const list = loaded.recording.events
    baseRef.current = performance.now() - elapsed.current
    let lastPaint = 0
    const tick = () => {
      const now = performance.now()
      elapsed.current = totalMs > 0 ? Math.min(totalMs, now - baseRef.current) : now - baseRef.current
      while (next.current < list.length && list[next.current]!.t <= elapsed.current) {
        emitDemoEvent(sanitizeDemoEvent(list[next.current++]!.ev))
      }
      const done = next.current >= list.length
      if (done || now - lastPaint >= 60) {
        lastPaint = now
        setElapsedMs(done ? totalMs : elapsed.current)
      }
      if (done) setPlaying(false)
    }
    tick()
    const timer = window.setInterval(tick, 16)
    return () => window.clearInterval(timer)
  }, [loaded, playing, totalMs])

  const seekTo = (targetMs: number, keepPlaying: boolean) => {
    if (!loaded) return
    const list = loaded.recording.events
    const clamped = Math.max(0, Math.min(totalMs, targetMs))
    beginDemo(loaded.recording)
    closePanel()
    let idx = 0
    while (idx < list.length && list[idx]!.t <= clamped) {
      emitDemoEvent(sanitizeDemoEvent(list[idx++]!.ev))
    }
    next.current = idx
    elapsed.current = clamped
    baseRef.current = performance.now() - clamped
    setElapsedMs(clamped)
    setResultsCollapsed(false)
    setPlaying(keepPlaying && idx < list.length)
  }

  const togglePlay = () => {
    if (!loaded) return
    if (!playing && next.current >= loaded.recording.events.length) {
      seekTo(0, true)
      return
    }
    setPlaying((v) => !v)
  }

  const toggleTheme = () => {
    const nextDark = !dark
    setDark(nextDark)
    document.documentElement.dataset.theme = nextDark ? "dark" : "light"
  }

  const downloadPackage = async () => {
    if (!loaded || !pkgFile || downloadingPkg) return
    setDownloadingPkg(true)
    setDownloadErr("")
    try {
      const bytes = await fetchAndVerifyDemoFile(loaded.manifest, "outputs/package.zip")
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/zip" }))
      try {
        const a = document.createElement("a")
        a.href = url
        a.download = "kausal-synthetic-panel-v1-repro.zip"
        a.click()
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    } catch (e) {
      setDownloadErr((e as Error).message || "复现包校验失败")
    } finally {
      setDownloadingPkg(false)
    }
  }

  const showResults = results.length > 0 && (!resultsCollapsed || opened)
  const finished = !!loaded && next.current >= loaded.recording.events.length
  const progressPct = totalMs > 0 ? Math.min(100, (elapsedMs / totalMs) * 100) : 0

  return (
    <div
      className="min-h-full w-full overflow-x-clip bg-bg text-ink selection:bg-accent-soft selection:text-accent"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      <div className="sticky top-0 z-30">
        <DesktopTitlebar />
        <header className="border-b border-line bg-bg/92 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-[1320px] items-center justify-between gap-2 px-3.5 sm:gap-3 sm:px-8">
          <a href="#workbench" className="inline-flex shrink-0 items-center gap-1.5 text-ink sm:gap-2">
            <Logo size={20} className="sm:size-[22px]" />
            <span className="text-[14.5px] font-semibold tracking-tight sm:text-[15px]">Kausal</span>
          </a>

          <nav aria-label="页面导航" className="hidden items-center gap-6 text-[13px] text-soft md:flex">
            <a href="#workbench" className="transition-colors hover:text-ink">交互演示</a>
            <a href="#comparison" className="transition-colors hover:text-ink">工作流对比</a>
            <a href="#reproducibility" className="transition-colors hover:text-ink">复现链</a>
            <a href="#download" className="transition-colors hover:text-ink">下载</a>
          </nav>

          <div className="flex shrink-0 items-center gap-1 sm:gap-2 text-[13px]">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={dark ? "切换浅色主题" : "切换深色主题"}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-line text-soft transition-colors hover:bg-hover hover:text-ink sm:size-8"
            >
              {dark ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
            </button>
            {localHost ? (
              <>
                <button
                  type="button"
                  onClick={() => window.location.assign(`${WEB_BASE_URL}?ks-welcome=1`)}
                  className="shrink-0 whitespace-nowrap rounded-lg border border-line px-2 py-1 text-[11.5px] text-soft transition-colors hover:bg-hover hover:text-ink sm:px-2.5 sm:py-1.5 sm:text-[12.5px]"
                >
                  退出演示
                </button>
                <button
                  type="button"
                  onClick={enterApp}
                  className="shrink-0 whitespace-nowrap rounded-lg bg-ink px-2 py-1 text-[11.5px] font-medium text-bg transition-opacity hover:opacity-90 sm:px-3 sm:py-1.5 sm:text-[12.5px]"
                >
                  使用自己的模型开始
                </button>
              </>
            ) : (
              <>
                <a
                  href={KAUSAL_REPO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hidden items-center gap-1 rounded-lg px-2.5 py-1.5 text-soft transition-colors hover:bg-hover hover:text-ink sm:inline-flex"
                >
                  <span>GitHub</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </a>
                <a
                  href={KAUSAL_RELEASES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-ink px-3 py-1.5 text-[12.5px] font-medium text-bg transition-opacity hover:opacity-90"
                >
                  <span>下载桌面版</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </a>
              </>
            )}
          </div>
        </div>
      </header>
      </div>

      <div id="workbench" className="demo-stage mx-auto max-w-[1320px] px-4 pt-5 sm:px-8 sm:pt-7">
        <div className="flex flex-col gap-4 pb-4 sm:pb-5 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0">
            <h1 className="text-[clamp(1.6rem,3.1vw,2.45rem)] font-semibold leading-[1.16] tracking-[-0.03em] text-ink">
              一个人，跑完<span className="inline-block">可审计的实证研究。</span>
            </h1>
            <p className="mt-2 max-w-[62ch] text-[14px] leading-relaxed text-soft sm:text-[14.5px]">
              本地优先、原始数据只读的 AI 计量工作台。下方可直接观看一次真实执行的面板固定效应录制，并交互试用顶刊调图、因果图检查与活论文审计单。
            </p>
          </div>
          {loaded ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {pkgFile ? (
                <button
                  type="button"
                  disabled={downloadingPkg}
                  onClick={() => void downloadPackage()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-accent/35 bg-accent-soft px-3.5 py-2 text-[13px] font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-50"
                >
                  <Download size={14} aria-hidden="true" />
                  <span>{downloadingPkg ? "校验中…" : "下载复现包"}</span>
                </button>
              ) : null}
              {!localHost ? (
                <a
                  href={KAUSAL_RELEASES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-card px-3.5 py-2 text-[13px] font-medium text-ink transition-colors hover:bg-hover"
                >
                  <span>获取最新桌面版</span>
                  <ArrowUpRight size={14} aria-hidden="true" />
                </a>
              ) : null}
            </div>
          ) : null}
        </div>

        {downloadErr ? <p role="alert" className="mb-3 text-xs text-danger">{downloadErr}</p> : null}

        {error ? (
          <div role="alert" className="rounded-xl border border-danger/40 bg-card p-5 text-sm text-danger">
            演示暂不可用：{error}
          </div>
        ) : !loaded ? (
          <div role="status" className="flex h-[460px] items-center justify-center rounded-2xl border border-line bg-sunk/50 text-sm text-mute">
            正在校验演示素材与 SHA-256 清单…
          </div>
        ) : (
          <>
            <div className="overflow-hidden rounded-2xl border border-line-strong/80 bg-card shadow-[0_18px_48px_-26px_rgb(15_23_42/0.18)]">
              <div className="border-b border-line bg-sunk">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3.5 py-2.5 sm:px-4">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
                    <span className="hidden items-center gap-1.5 sm:inline-flex" aria-hidden="true">
                      <span className="size-2.5 rounded-full bg-line-strong" />
                      <span className="size-2.5 rounded-full bg-line-strong" />
                      <span className="size-2.5 rounded-full bg-line-strong" />
                    </span>
                    <span className="truncate text-[13px] font-medium text-ink">{loaded.recording.meta.title}</span>
                    <span className="text-[11.5px] text-soft">录制演示 · 合成数据 · 预设流程</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                    <div className="mr-1 hidden items-center gap-0.5 rounded-lg border border-line bg-card p-0.5 xl:flex">
                      {milestones.map((m, idx) => {
                        const nextT = milestones[idx + 1]?.t ?? Infinity
                        const current = elapsedMs >= m.t && (idx === milestones.length - 1 || elapsedMs < nextT)
                        return (
                          <button
                            key={m.label}
                            type="button"
                            onClick={() => seekTo(m.t, false)}
                            className={`rounded-md px-2 py-0.5 text-[11px] transition-colors ${current ? "bg-sunk font-medium text-ink" : "text-mute hover:text-ink"}`}
                          >
                            {m.label}
                          </button>
                        )
                      })}
                    </div>

                    <button
                      type="button"
                      onClick={togglePlay}
                      className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 font-medium text-ink transition-colors hover:bg-hover"
                    >
                      {playing ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
                      <span>{playing ? "暂停演示" : "继续播放"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => seekTo(0, true)}
                      className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-soft transition-colors hover:bg-hover hover:text-ink"
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>重新播放</span>
                    </button>
                    {!finished ? (
                      <button
                        type="button"
                        aria-label="跳至完成"
                        onClick={() => seekTo(totalMs, false)}
                        className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-1 text-soft transition-colors hover:bg-hover hover:text-ink"
                      >
                        <FastForward size={12} aria-hidden="true" />
                        <span className="hidden sm:inline">跳至完成</span>
                      </button>
                    ) : null}
                    <span className="num ml-0.5 font-mono text-[11px] text-mute">
                      {(elapsedMs / 1000).toFixed(1)}s / {(totalMs / 1000).toFixed(1)}s
                    </span>
                  </div>
                </div>
                <div className="h-0.5 w-full bg-line" aria-hidden="true">
                  <div
                    className="h-full bg-accent transition-[width] duration-75 ease-linear"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 lg:h-[min(596px,calc(100vh-268px))] lg:min-h-[480px] lg:grid-cols-[minmax(0,0.94fr)_minmax(0,1.06fr)]">
                <div className="flex min-h-0 min-w-0 flex-col border-b border-line bg-bg lg:border-b-0 lg:border-r">
                  <div className="flex h-[390px] min-w-0 flex-col overflow-hidden sm:h-[440px] lg:h-auto lg:min-h-0 lg:flex-1">
                    <Thread />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-sunk/65 px-4 py-2 text-[11.5px] text-mute">
                    <span>播放时不调用模型，程序已在录制机实际执行。</span>
                    <span className="inline-flex items-center gap-1 font-medium text-ok">
                      <ShieldCheck size={13} aria-hidden="true" />
                      <span>清单已校验</span>
                    </span>
                  </div>
                </div>

                <section aria-label="演示资料" className="flex min-h-0 min-w-0 flex-col bg-sunk/40">
                  <div role="tablist" aria-label="演示工作台页签" className="thin-scroll flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-card px-3">
                    {DEMO_TABS.map((tab) => {
                      const active = activeTab === tab.id
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => {
                            setActiveTab(tab.id)
                            if (tab.id !== "results") closePanel()
                          }}
                          className={`relative shrink-0 whitespace-nowrap px-2.5 py-2.5 text-[12.5px] transition-colors ${active ? "font-semibold text-ink" : "text-soft hover:text-ink"}`}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            <span>{tab.label}</span>
                            {tab.id === "results" && results.length > 0 ? (
                              <span className="size-1.5 rounded-full bg-ok" aria-hidden="true" />
                            ) : null}
                          </span>
                          {active ? <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent" aria-hidden="true" /> : null}
                        </button>
                      )
                    })}
                  </div>

                  <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-3.5 sm:p-4">
                    {activeTab === "results" ? (
                      <div className="space-y-3">
                        <DemoCaseToggle value={demoCase} onChange={setDemoCase} />
                        {demoCase === "counterexample" ? (
                          <DemoCounterexamplePanel />
                        ) : (
                          <DemoReproPanel
                            manifest={loaded.manifest}
                            recording={loaded.recording}
                            confirmations={confirmations}
                            hasResults={results.length > 0}
                            showResults={showResults}
                            onToggleResults={() => {
                              setResultsCollapsed(showResults)
                              closePanel()
                            }}
                            onJumpToEnd={() => seekTo(totalMs, false)}
                            downloadingPkg={downloadingPkg}
                            onDownloadPackage={() => void downloadPackage()}
                          />
                        )}
                      </div>
                    ) : null}

                    {activeTab === "plot" ? (
                      <div className="space-y-2.5">
                        <p className="text-[11.5px] leading-relaxed text-mute">
                          离线示例数据 · 切换配色、置信水平与标签即时重绘，支持导出 SVG 与 600 DPI PNG；矢量 PDF 在桌面版可用。
                        </p>
                        <LazyBoundary label="图表精修" compact fallback={<p className="py-6 text-center text-xs text-mute">正在加载图表精修室…</p>}>
                          <PlotStudio
                            points={DEMO_PLOT_POINTS}
                            initialTitle="政策试点对绿色专利的动态效应（示例）"
                            initialXLabel="相对政策年份"
                            initialYLabel="处理效应系数"
                            initialStyle={{ palette: "economic_research", ciLevel: 95, refLine: "dashed", refValue: 0 }}
                          />
                        </LazyBoundary>
                      </div>
                    ) : null}

                    {activeTab === "dag" ? (
                      <div className="space-y-2.5">
                        <p className="text-[11.5px] leading-relaxed text-mute">
                          离线示例数据 · 点击变量胶囊切换控制状态或增删连边，浏览器本地实时运行 d-separation 诊断。
                        </p>
                        <LazyBoundary label="因果图" compact fallback={<p className="py-6 text-center text-xs text-mute">正在加载因果图检查…</p>}>
                          <CausalDagDrawer
                            defaultOpen
                            treatment={DEMO_DAG_INITIAL.treatment}
                            outcome={DEMO_DAG_INITIAL.outcome}
                            initialVariables={DEMO_DAG_INITIAL.variables}
                            initialControls={DEMO_DAG_INITIAL.controls}
                            initialEdges={DEMO_DAG_INITIAL.edges}
                            initialAnalysis={DEMO_DAG_INITIAL_ANALYSIS}
                            onAnalyze={async (payload) => evaluateDemoDag(payload)}
                          />
                        </LazyBoundary>
                      </div>
                    ) : null}

                    {activeTab === "manuscript" ? (
                      <div className="space-y-2.5">
                        <p className="text-[11.5px] leading-relaxed text-mute">
                          离线示例数据 · 主规格变更后同步更新绑定槽位并生成红绿审计单，支持下载示例 Markdown / LaTeX 草稿。
                        </p>
                        <LazyBoundary label="活论文草稿" compact fallback={<p className="py-6 text-center text-xs text-mute">正在加载活论文草稿…</p>}>
                          <LiveManuscriptPanel
                            defaultOpen
                            deliveryId="demo-sample-v2"
                            packageSha256={DEMO_MANUSCRIPT_AUDIT.newPackageSha256 ?? undefined}
                            initialAudit={DEMO_MANUSCRIPT_AUDIT}
                            disabledFormats={{ docx: "Word 内容控件导出请在桌面版中使用" }}
                            disableRefreshReason="旧草稿回传刷新请在桌面版中使用"
                            onExport={async (fmt) => {
                              if (fmt === "docx") return
                              const file = buildDemoManuscriptDownload(fmt)
                              triggerTextDownload(file.filename, file.content, file.mime)
                            }}
                            onRefresh={async () => DEMO_MANUSCRIPT_AUDIT}
                          />
                        </LazyBoundary>
                      </div>
                    ) : null}
                  </div>
                </section>
              </div>
            </div>

            <p className="mt-3 text-[12px] leading-relaxed text-mute">
              录制演示基于 pyfixest 0.70.0 在公开合成面板上的实际执行结果，8 个聚类不足以支持渐近推断，不作因果解释；右侧后三项页签采用离线示例数据供交互预览。
            </p>
          </>
        )}
      </div>

      <DemoShowcaseSections
        pkgSha256={pkgFile?.sha256}
        onDownloadPackage={pkgFile ? () => void downloadPackage() : undefined}
        downloadingPkg={downloadingPkg}
      />
    </div>
  )
}
