// 存储与诊断治理卡片：展示 5 类磁盘占用、仅提供安全缓存清理与脱敏诊断包导出。
import { Download, HardDrive, RefreshCw, Trash2 } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { isDemoReadOnly } from "../api"
import { formatBytes } from "../lib/python-runtime-api"
import { runtimeGovernanceApi, type StorageBreakdownView, type StorageCleanTarget } from "../lib/runtime-governance-api"
import { useStore } from "../store"

export type StorageGovernanceCardProps = {
  staticPreview?: StorageBreakdownView
}

type CategoryKey = "pythonVenvBytes" | "workspacesDataBytes" | "downloadCacheBytes" | "workspaceCacheBytes" | "trashBytes"

const CATEGORIES: readonly { key: CategoryKey; label: string; dotCls: string; barCls: string }[] = [
  { key: "pythonVenvBytes", label: "隔离计算环境", dotCls: "bg-accent", barCls: "bg-accent" },
  { key: "workspacesDataBytes", label: "研究项目数据", dotCls: "bg-ok", barCls: "bg-ok" },
  { key: "downloadCacheBytes", label: "下载缓存", dotCls: "bg-warn", barCls: "bg-warn" },
  { key: "workspaceCacheBytes", label: "运行临时缓存", dotCls: "bg-soft", barCls: "bg-soft/75" },
  { key: "trashBytes", label: "回收站", dotCls: "bg-danger", barCls: "bg-danger/80" },
]

const CLEAN_ACTIONS: readonly { target: StorageCleanTarget; label: string; bytesKey: "downloadCacheBytes" | "workspaceCacheBytes" | "trashBytes" }[] = [
  { target: "download_cache", label: "清理下载缓存", bytesKey: "downloadCacheBytes" },
  { target: "workspace_cache", label: "清理运行缓存", bytesKey: "workspaceCacheBytes" },
  { target: "trash", label: "清空回收站", bytesKey: "trashBytes" },
]

export function StorageGovernanceCard({ staticPreview }: StorageGovernanceCardProps = {}) {
  const readOnlyDemo = useStore((s) => Boolean(s?.readOnlyDemo))
  const demo = !staticPreview && (readOnlyDemo || isDemoReadOnly())

  const [storage, setStorage] = useState<StorageBreakdownView | null>(staticPreview ?? null)
  const [loading, setLoading] = useState(!staticPreview && !demo)
  const [cleaningTarget, setCleaningTarget] = useState<StorageCleanTarget | null>(null)
  const [exporting, setExporting] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (staticPreview || demo) return
    setLoading(true)
    try {
      const next = await runtimeGovernanceApi.getStorage(signal)
      if (!signal?.aborted) setStorage(next)
    } catch {
      // 兼容旧网关时不打断项目与数据页
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [staticPreview, demo])

  useEffect(() => {
    if (staticPreview || demo) return
    const ctrl = new AbortController()
    void refresh(ctrl.signal)
    return () => ctrl.abort()
  }, [staticPreview, demo, refresh])

  const handleClean = async (target: StorageCleanTarget) => {
    if (staticPreview || demo || cleaningTarget) return
    setCleaningTarget(target)
    setNotice(null)
    try {
      const res = await runtimeGovernanceApi.cleanStorage([target])
      setStorage(res.storage)
      setNotice({ ok: true, text: res.freedBytes > 0 ? `已释放 ${formatBytes(res.freedBytes)}` : "当前无可清理内容" })
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : "清理失败" })
    } finally {
      setCleaningTarget(null)
    }
  }

  const handleExportDiagnostics = async () => {
    if (staticPreview || demo || exporting) return
    setExporting(true)
    setNotice(null)
    try {
      const { filename } = await runtimeGovernanceApi.downloadDiagnosticsBundle()
      setNotice({ ok: true, text: `已导出 ${filename}` })
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : "导出诊断包失败" })
    } finally {
      setExporting(false)
    }
  }

  const total = storage?.totalBytes ?? 0

  return (
    <section aria-label="存储与诊断治理" className="space-y-3 rounded-2xl border border-line bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <HardDrive size={15} aria-hidden className="shrink-0 text-soft" />
          <h3 className="text-[13.5px] font-semibold text-ink">存储与诊断</h3>
          {storage ? (
            <span className="num rounded-full border border-line bg-sunk px-2 py-0.5 text-[11px] font-medium text-soft">
              共 {formatBytes(storage.totalBytes)}{storage.reclaimableBytes > 0 ? ` · 可释放 ${formatBytes(storage.reclaimableBytes)}` : ""}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!staticPreview ? (
            <button type="button" aria-label="刷新存储统计" title="刷新统计" disabled={demo || loading} onClick={() => void refresh()} className="grid size-7 place-items-center rounded-lg border border-line bg-card text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45">
              <RefreshCw size={12} aria-hidden className={loading ? "spin" : ""} />
            </button>
          ) : null}
          <button type="button" disabled={demo || exporting} onClick={() => void handleExportDiagnostics()} className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-card px-2.5 text-xs font-medium text-soft transition-colors hover:border-line-strong hover:bg-hover hover:text-ink disabled:opacity-45">
            <Download size={12} aria-hidden /><span>{exporting ? "导出中…" : "导出脱敏诊断包"}</span>
          </button>
        </div>
      </div>

      {loading && !storage ? (
        <p className="text-xs text-mute">正在统计本地占用…</p>
      ) : storage ? (
        <>
          <div role="img" aria-label="磁盘占用分布" className="flex h-2 w-full overflow-hidden rounded-full bg-sunk">
            {CATEGORIES.map((cat) => {
              const val = storage[cat.key]
              if (val <= 0 || total <= 0) return null
              return <div key={cat.key} style={{ width: `${Math.max(1.5, (val / total) * 100)}%` }} title={`${cat.label}：${formatBytes(val)}`} className={`h-full ${cat.barCls}`} />
            })}
          </div>

          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {CATEGORIES.map((cat) => (
              <div key={cat.key} className="flex items-center justify-between gap-2 rounded-xl border border-line/70 bg-sunk/35 px-3 py-1.5 text-xs">
                <span className="flex min-w-0 items-center gap-2 text-soft">
                  <span aria-hidden className={`size-2 shrink-0 rounded-full ${cat.dotCls}`} />
                  <span className="truncate">{cat.label}</span>
                </span>
                <span className="num shrink-0 font-mono text-ink">{formatBytes(storage[cat.key])}</span>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {CLEAN_ACTIONS.map((act) => {
              const bytes = storage[act.bytesKey]
              const busy = cleaningTarget === act.target
              return (
                <button key={act.target} type="button" disabled={demo || cleaningTarget !== null || bytes <= 0} onClick={() => void handleClean(act.target)} className="inline-flex h-7.5 items-center gap-1 rounded-lg border border-line bg-sunk/70 px-2.5 text-xs font-medium text-soft transition-colors hover:bg-hover hover:text-ink disabled:opacity-45">
                  <Trash2 size={12} aria-hidden /><span>{busy ? "清理中…" : act.label}</span>
                </button>
              )
            })}
          </div>
        </>
      ) : (
        <p className="text-xs text-mute">暂未读取到存储占用明细</p>
      )}

      {notice ? <p role={notice.ok ? "status" : "alert"} className={`text-xs ${notice.ok ? "text-ok" : "text-danger"}`}>{notice.text}</p> : null}
    </section>
  )
}

/** 仅供状态画廊静态预览（零请求）。 */
export function StorageGovernanceCardGalleryPreview() {
  return (
    <StorageGovernanceCard
      staticPreview={{
        schema: "killstata_storage_breakdown",
        version: 1,
        dataDir: "~/data",
        runtimeDir: "~/runtime",
        totalBytes: 1_520_000_000,
        reclaimableBytes: 340_000_000,
        pythonVenvBytes: 760_000_000,
        downloadCacheBytes: 210_000_000,
        workspaceCacheBytes: 95_000_000,
        workspacesDataBytes: 420_000_000,
        trashBytes: 35_000_000,
        measuredAt: 1700000000000,
      }}
    />
  )
}
