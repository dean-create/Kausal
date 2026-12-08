import { Download, Pause, Play, RotateCcw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Thread } from "./components/Thread"
import { ResultsCompare } from "./components/Results"
import { InteractionCard } from "./components/Interaction"
import { demoFileURL, fetchAndVerifyDemoFile, loadDemo } from "./demo-loader"
import { WEB_BASE_URL, type DemoManifest, type DemoRecording } from "./demo-format"
import { beginDemo, closePanel, emitDemoEvent, resetDemo, useStore } from "./store"
import { enterApp } from "./Welcome"

export default function Demo() {
  const [loaded, setLoaded] = useState<{ manifest: DemoManifest; recording: DemoRecording }>()
  const [error, setError] = useState(""); const [playing, setPlaying] = useState(false); const [replay, setReplay] = useState(0)
  const [viewResults, setViewResults] = useState(false)
  const [downloadingPkg, setDownloadingPkg] = useState(false)
  const [downloadErr, setDownloadErr] = useState("")
  const next = useRef(0), elapsed = useRef(0)
  const results = useStore((s) => s.results)
  const opened = useStore((s) => s.panelOpen || s.drawerOpen)
  const confirmations = loaded?.recording.events.flatMap(({ ev }) => ev.type === "interaction.requested" && ev.interaction.kind === "question" ? [ev.interaction] : []) ?? []
  useEffect(() => {
    const controller = new AbortController()
    void loadDemo(controller.signal).then((d) => { if (controller.signal.aborted) return; beginDemo(d.recording); setLoaded(d); setPlaying(true) }).catch((e) => { if (!controller.signal.aborted) setError((e as Error).message) })
    return () => { controller.abort(); resetDemo() }
  }, [])
  useEffect(() => {
    if (!loaded || !playing) return
    const base = performance.now() - elapsed.current
    const tick = () => {
      elapsed.current = performance.now() - base
      const list = loaded.recording.events
      while (next.current < list.length && list[next.current]!.t <= elapsed.current) emitDemoEvent(list[next.current++]!.ev)
      if (next.current === list.length) setPlaying(false)
    }
    tick(); const timer = setInterval(tick, 16)
    return () => clearInterval(timer)
  }, [loaded, playing, replay])
  const restart = () => { if (!loaded) return; beginDemo(loaded.recording); next.current = 0; elapsed.current = 0; setViewResults(false); setReplay((n) => n + 1); setPlaying(true) }
  const hasPortablePackage = !!loaded?.manifest.files.some((f) => f.path === "outputs/package.zip")
  const downloadPackage = async () => {
    if (!loaded || downloadingPkg) return
    setDownloadingPkg(true); setDownloadErr("")
    try {
      const bytes = await fetchAndVerifyDemoFile(loaded.manifest, "outputs/package.zip")
      const blob = new Blob([bytes as BlobPart], { type: "application/zip" })
      const url = URL.createObjectURL(blob)
      try {
        const a = document.createElement("a")
        a.href = url
        a.download = "kausal-synthetic-panel-v1-repro.zip"
        a.click()
      } finally {
        URL.revokeObjectURL(url)
      }
    } catch (e) {
      setDownloadErr((e as Error).message || "复现包校验失败")
    } finally {
      setDownloadingPkg(false)
    }
  }
  return (
    <div className="flex h-full min-w-0 flex-col bg-bg text-ink" onDragOver={(e) => e.preventDefault()} onDrop={(e) => e.preventDefault()}>
      <header className="shrink-0 space-y-2 border-b border-line bg-card px-4 py-3">
        <p className="text-[13px] font-medium text-accent">录制演示 · 合成数据 · 预设流程</p>
        <p className="text-xs leading-relaxed text-soft">播放时不调用模型。录制使用本机预设回复，程序实际执行；可下载离线复现包在本机空目录独立重跑校验。</p>
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          {loaded ? <>
            <button onClick={() => setPlaying(!playing)} className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1.5 hover:bg-hover">{playing ? <Pause size={13} /> : <Play size={13} />}{playing ? "暂停演示" : "继续播放"}</button>
            <button onClick={restart} className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1.5 hover:bg-hover"><RotateCcw size={13} />重新播放</button>
            {hasPortablePackage ? (
              <button
                type="button"
                disabled={downloadingPkg}
                onClick={() => void downloadPackage()}
                className="flex items-center gap-1 rounded-lg border border-accent/40 bg-accent-soft px-2.5 py-1.5 font-medium text-accent hover:bg-accent/15 disabled:opacity-50"
              >
                <Download size={13} />{downloadingPkg ? "校验中…" : "下载复现包"}
              </button>
            ) : null}
          </> : null}
          <button onClick={() => window.location.assign(`${WEB_BASE_URL}?ks-welcome=1`)} className="rounded-lg border border-line px-2.5 py-1.5 hover:bg-hover">退出演示</button>
          <button onClick={enterApp} className="rounded-lg px-2.5 py-1.5 font-medium text-accent hover:bg-hover">使用自己的模型开始</button>
        </div>
        {downloadErr ? <p role="alert" className="text-xs text-danger">{downloadErr}</p> : null}
      </header>
      {error ? <div role="alert" className="m-4 rounded-xl border border-danger/40 bg-card p-4 text-sm text-danger">演示暂不可用：{error}</div> : !loaded ? <p role="status" className="p-5 text-sm text-mute">正在校验演示素材…</p> : <>
        <section aria-label="演示资料" className="thin-scroll max-h-[38vh] shrink-0 overflow-y-auto border-b border-line px-4 py-2 text-xs text-soft">
          <h1 className="text-[14px] font-semibold text-ink">{loaded.recording.meta.title}</h1>
          <p className="mt-1">两表 {loaded.recording.meta.facts.leftRows} / {loaded.recording.meta.facts.rightRows} 行，匹配 {loaded.recording.meta.facts.matchedRows} 行；{loaded.recording.meta.facts.entityCount} 个实体，{loaded.recording.meta.facts.years.join("–")} 年。</p>
          <details className="mt-1"><summary className="cursor-pointer text-accent">查看公开数据与程序</summary><ul className="mt-1 space-y-1">{loaded.manifest.files.map((f) => <li key={f.path}><a className="break-all underline underline-offset-2" href={demoFileURL(loaded.manifest, f.path)} download>{f.path}</a></li>)}</ul><p className="mt-2 leading-relaxed">{loaded.recording.meta.note}</p></details>
          {confirmations.length ? (
            <details className="mt-1">
              <summary className="cursor-pointer text-accent">查看演示设定与预设确认</summary>
              <div role="region" aria-label="演示设定与预设确认" tabIndex={0} className="thin-scroll mt-2 max-h-64 space-y-2 overflow-y-auto break-words">
                <p className="leading-relaxed">以下是录制时的预设确认，只供回看，不代表你的当前授权。</p>
                {confirmations.map((i) => <InteractionCard key={i.id} i={i} />)}
              </div>
            </details>
          ) : null}
          {results.length ? <button onClick={() => { setViewResults(!(viewResults || opened)); closePanel() }} aria-expanded={viewResults || opened} className="mt-1 font-medium text-accent hover:underline">{viewResults || opened ? "收起结果" : "查看演示结果"}</button> : null}
          {viewResults || opened ? <div className="thin-scroll mt-2 max-h-64 overflow-auto"><ResultsCompare /></div> : null}
        </section>
        <Thread />
      </>}
    </div>
  )
}
