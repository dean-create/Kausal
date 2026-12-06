import { BookOpen, ChevronDown, Eye, LoaderCircle } from "lucide-react"
import { useEffect, useState } from "react"
import type { FileEntry, ReferenceAnchorsResponse } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { tidyPaths } from "../hygiene"
import { setPreview } from "../store"

const ANCHOR_KIND_LABEL: Record<string, string> = {
  title: "标题",
  heading: "章节",
  paragraph: "段落",
  table: "表格",
  equation: "公式",
  definition: "定义",
  page: "页摘要",
}

export function ReferenceAnchorsPanel({
  workspaceId,
  inputs,
}: {
  workspaceId: string
  inputs: FileEntry[]
}) {
  const demo = isDemoReadOnly()
  const refFiles = inputs.filter((f) => /\.(pdf|docx)$/i.test(f.path))
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<ReferenceAnchorsResponse>()
  const [error, setError] = useState<string>()
  const [selectedFile, setSelectedFile] = useState<string>("")

  const refSig = refFiles.map((f) => `${f.path}:${f.modifiedAt}`).join("|")

  useEffect(() => {
    setData(undefined)
    setError(undefined)
    setSelectedFile("")
    if (!open || demo || !refSig) {
      setLoading(false)
      return
    }
    const ctrl = new AbortController()
    setLoading(true)
    api.referenceAnchors(workspaceId, undefined, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) setData(res)
      })
      .catch((e) => {
        if (!ctrl.signal.aborted && e.name !== "AbortError") {
          setError(tidyPaths(String(e?.message ?? e)))
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false)
      })
    return () => ctrl.abort()
  }, [open, demo, workspaceId, refSig])

  if (demo || !refFiles.length) return null

  const activeFile = selectedFile || data?.files[0]?.path || refFiles[0]!.path
  const anchors = (data?.anchors ?? []).filter((a) => !activeFile || a.path === activeFile)

  return (
    <section aria-label="文献语义锚点" className="min-w-0 rounded-lg border border-line bg-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-soft hover:bg-hover hover:text-ink"
      >
        <BookOpen size={14} aria-hidden className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate font-medium text-ink">文献与参考资料锚点</span>
        <span className="num shrink-0 text-[11px] text-mute">{refFiles.length} 份</span>
        <ChevronDown size={13} aria-hidden className={`shrink-0 ${open ? "rotate-180" : ""}`} />
      </button>
      {open ? (
        <div className="space-y-2.5 border-t border-line p-2.5 text-xs">
          <p className="text-[11px] leading-relaxed text-mute">
            参考资料仅作只读语义定位，不授予任何处理或执行权限。
          </p>
          {loading ? (
            <p role="status" className="flex items-center gap-1.5 text-mute">
              <LoaderCircle size={12} className="spin" aria-hidden />
              <span>正在提取章节与公式锚点…</span>
            </p>
          ) : null}
          {error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
          {data ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                {data.files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    aria-pressed={f.path === activeFile}
                    onClick={() => setSelectedFile(f.path)}
                    className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${f.path === activeFile ? "border-accent/40 bg-accent-soft font-medium text-ink" : "border-line bg-sunk text-soft hover:bg-hover"}`}
                  >
                    {f.path}（{f.anchors.length}）
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    const encoded = encodeURIComponent(activeFile)
                    const isPdf = /\.pdf$/i.test(activeFile)
                    const inputUrl = `/api/workspaces/${encodeURIComponent(workspaceId)}/files/inputs/${encoded}`
                    setPreview({
                      title: activeFile,
                      url: `${inputUrl}${isPdf ? "?inline=1" : ""}`,
                      download: inputUrl,
                      previewScope: "inputs",
                      workspaceId,
                    })
                  }}
                  className="ml-auto inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-[11px] font-medium text-soft hover:bg-hover hover:text-ink"
                >
                  <Eye size={11} aria-hidden />
                  <span>打开原文预览</span>
                </button>
              </div>
              {anchors.length > 0 ? (
                <ul className="thin-scroll max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
                  {anchors.slice(0, 40).map((a) => (
                    <li key={`${a.path}:${a.id}`} className="rounded-md border border-line bg-sunk/60 p-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="rounded bg-card px-1.5 py-px font-medium text-accent">
                          {ANCHOR_KIND_LABEL[a.kind] ?? a.kind}
                        </span>
                        {a.page != null ? <span className="num text-mute">第 {a.page} 页</span> : null}
                        {a.section ? <span className="truncate text-soft">{tidyPaths(a.section)}</span> : null}
                      </div>
                      <p className="mt-1 break-words whitespace-pre-wrap text-[12px] leading-relaxed text-ink">
                        {tidyPaths(a.text)}
                      </p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-mute">当前文件未提取到结构化锚点。</p>
              )}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
