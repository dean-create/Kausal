import { ArchiveRestore, ArrowRightLeft, Folder, FolderOpen, FolderPlus, HardDrive, Pencil, Search, Trash2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import type { ThreadSummary, WorkspaceInfo } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"
import { closeSettings, deleteWorkspace, openWorkspace, renameWorkspace, unarchiveThread, useStore } from "../store"
import { Dialog } from "./Dialog"
import { CreateProjectDialog } from "./LocalImport"
import { StorageGovernanceCard } from "./StorageGovernanceCard"

type ProjectModal =
  | { kind: "create" }
  | { kind: "rename"; ws: WorkspaceInfo }
  | { kind: "delete"; ws: WorkspaceInfo }

const PLATFORM = typeof navigator !== "undefined" ? (navigator.platform || navigator.userAgent) : ""
const REVEAL_FOLDER_LABEL = /Mac|iPhone|iPad/i.test(PLATFORM) ? "在访达中打开" : /Win/i.test(PLATFORM) ? "在资源管理器中打开" : "打开文件夹"
const REVEAL_STORAGE_LABEL = /Mac|iPhone|iPad/i.test(PLATFORM) ? "在访达中打开存储目录" : /Win/i.test(PLATFORM) ? "在资源管理器中打开存储目录" : "打开存储目录"

const actionBtn =
  "inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-card px-2 text-xs font-medium text-soft transition-colors hover:border-line-strong hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"

export function ProjectsDataSettings() {
  const workspaces = useStore((s) => s.workspaces)
  const workspaceId = useStore((s) => s.workspaceId)
  const readOnlyDemo = useStore((s) => s.readOnlyDemo)
  const demo = readOnlyDemo || isDemoReadOnly()

  const [query, setQuery] = useState("")
  const [modal, setModal] = useState<ProjectModal | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const [archivedWsId, setArchivedWsId] = useState<string>(() => workspaceId ?? workspaces[0]?.id ?? "")
  const [archivedList, setArchivedList] = useState<ThreadSummary[]>([])
  const [archivedLoading, setArchivedLoading] = useState(false)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [openingStorage, setOpeningStorage] = useState(false)

  useEffect(() => {
    if (archivedWsId && workspaces.some((w) => w.id === archivedWsId)) return
    setArchivedWsId(workspaceId ?? workspaces[0]?.id ?? "")
  }, [archivedWsId, workspaceId, workspaces])

  const loadArchived = useCallback(async (targetId: string) => {
    if (!targetId || demo) {
      setArchivedList([])
      return
    }
    setArchivedLoading(true)
    try {
      const list = await api.archivedThreads(targetId)
      setArchivedList(list)
    } catch {
      setArchivedList([])
    } finally {
      setArchivedLoading(false)
    }
  }, [demo])

  useEffect(() => {
    let cancelled = false
    if (!archivedWsId || demo) {
      setArchivedList([])
      return
    }
    setArchivedLoading(true)
    void api
      .archivedThreads(archivedWsId)
      .then((list) => {
        if (!cancelled) setArchivedList(list)
      })
      .catch(() => {
        if (!cancelled) setArchivedList([])
      })
      .finally(() => {
        if (!cancelled) setArchivedLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [archivedWsId, demo])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return workspaces
    return workspaces.filter(
      (w) => w.name.toLowerCase().includes(q) || (w.sourceDir?.toLowerCase().includes(q) ?? false),
    )
  }, [workspaces, query])

  const handleSwitch = (id: string) => {
    void openWorkspace(id)
    closeSettings()
  }

  const handleRevealWorkspace = async (w: WorkspaceInfo) => {
    setNotice(null)
    try {
      await api.revealWorkspaceDir(w.id, { target: w.sourceDir ? "source" : "inputs" })
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : "无法打开项目目录" })
    }
  }

  const handleRestore = async (id: string) => {
    if (!archivedWsId || restoringId || demo) return
    setRestoringId(id)
    setNotice(null)
    try {
      if (archivedWsId === workspaceId) {
        await unarchiveThread(id)
      } else {
        await api.unarchiveThread(archivedWsId, id)
      }
      await loadArchived(archivedWsId)
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : "恢复研究失败" })
    } finally {
      setRestoringId(null)
    }
  }

  const handleRevealStorage = async () => {
    if (openingStorage || demo) return
    setOpeningStorage(true)
    setNotice(null)
    try {
      await api.revealStorageRoot()
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : "无法打开本地存储目录" })
    } finally {
      setOpeningStorage(false)
    }
  }

  return (
    <div className="min-w-0 flex-1 space-y-6 px-6 pb-6 max-sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-ink">项目与数据</h2>
        <button
          type="button"
          disabled={demo}
          onClick={() => setModal({ kind: "create" })}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl bg-accent px-3 text-xs font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
        >
          <FolderPlus size={14} aria-hidden />
          <span>创建项目</span>
        </button>
      </div>

      {notice ? (
        <p
          role={notice.ok ? "status" : "alert"}
          className={`rounded-xl border px-3 py-2 text-xs ${
            notice.ok
              ? "border-ok/30 bg-ok-soft text-ok"
              : "border-danger/30 bg-danger-soft text-danger"
          }`}
        >
          {notice.text}
        </p>
      ) : null}

      <section aria-label="项目列表" className="space-y-3">
        <div className="relative">
          <Search
            size={14}
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-mute"
          />
          <input
            type="search"
            aria-label="筛选项目"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="按项目名或本地路径筛选"
            className="h-9 w-full rounded-xl border border-line bg-sunk/60 pr-3 pl-8.5 text-[13px] text-ink outline-none placeholder:text-mute focus:border-accent focus:bg-card"
          />
        </div>

        {filtered.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line px-4 py-6 text-center text-xs text-mute">
            {workspaces.length === 0 ? "暂无项目" : "没有匹配的项目"}
          </p>
        ) : (
          <div className="space-y-2.5">
            {filtered.map((w) => {
              const isCurrent = w.id === workspaceId
              return (
                <div
                  key={w.id}
                  className="rounded-2xl border border-line bg-card/70 px-4 py-3 shadow-2xs transition-colors hover:border-line-strong"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex min-w-[min(12rem,100%)] flex-1 items-start gap-2.5">
                      <span
                        aria-hidden
                        className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-xl bg-sunk text-soft"
                      >
                        {w.sourceDir ? <FolderOpen size={15} /> : <Folder size={15} />}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[13.5px] font-medium text-ink">{w.name}</span>
                          {isCurrent ? (
                            <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                              当前
                            </span>
                          ) : null}
                        </div>
                        <p
                          title={w.sourceDir ?? "工作区内置目录"}
                          className="mt-0.5 truncate font-mono text-xs text-mute"
                        >
                          {w.sourceDir ?? "工作区内置目录"}
                        </p>
                      </div>
                    </div>

                    <div className="flex max-w-full flex-wrap items-center gap-1.5">
                      {!isCurrent ? (
                        <button
                          type="button"
                          disabled={demo}
                          onClick={() => handleSwitch(w.id)}
                          className={actionBtn}
                        >
                          <ArrowRightLeft size={12} aria-hidden />
                          <span>切换</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={demo}
                        onClick={() => void handleRevealWorkspace(w)}
                        className={actionBtn}
                      >
                        <FolderOpen size={12} aria-hidden />
                        <span>{REVEAL_FOLDER_LABEL}</span>
                      </button>
                      <button
                        type="button"
                        disabled={demo}
                        onClick={() => setModal({ kind: "rename", ws: w })}
                        className={actionBtn}
                      >
                        <Pencil size={12} aria-hidden />
                        <span>重命名</span>
                      </button>
                      <button
                        type="button"
                        disabled={demo}
                        onClick={() => setModal({ kind: "delete", ws: w })}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-card px-2 text-xs font-medium text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <Trash2 size={12} aria-hidden />
                        <span>{w.sourceDir ? "移除文件夹" : "删除项目"}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section aria-label="已归档研究" className="space-y-2.5 border-t border-line/80 pt-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13.5px] font-semibold text-ink">已归档研究</h3>
          {workspaces.length > 1 ? (
            <select
              aria-label="选择查看归档的项目"
              value={archivedWsId}
              onChange={(e) => setArchivedWsId(e.target.value)}
              className="h-8 max-w-full cursor-pointer rounded-xl border border-line bg-sunk/80 px-2.5 text-xs font-medium text-ink outline-none focus:border-accent sm:max-w-48"
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          ) : null}
        </div>

        {demo ? (
          <p className="rounded-xl border border-line/80 bg-sunk/30 px-3.5 py-2.5 text-xs text-mute">
            演示模式仅供查看，暂不展示归档记录。
          </p>
        ) : archivedLoading ? (
          <p className="px-1 py-2 text-xs text-mute">正在读取…</p>
        ) : archivedList.length === 0 ? (
          <p className="rounded-xl border border-line/80 bg-sunk/30 px-3.5 py-2.5 text-xs text-mute">
            暂无已归档研究
          </p>
        ) : (
          <div className="divide-y divide-line/70 overflow-hidden rounded-xl border border-line bg-card/60">
            {archivedList.map((t) => (
              <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{t.title || "未命名研究"}</span>
                <button
                  type="button"
                  disabled={restoringId === t.id}
                  onClick={() => void handleRestore(t.id)}
                  className={actionBtn}
                >
                  <ArchiveRestore size={12} aria-hidden />
                  <span>{restoringId === t.id ? "恢复中…" : "恢复"}</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section aria-label="本地存储" className="space-y-3 border-t border-line/80 pt-5">
        <StorageGovernanceCard />
        <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-sunk/40 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <HardDrive size={15} aria-hidden className="shrink-0 text-soft" />
            <span className="truncate text-[13px] font-medium text-ink">本地存储目录</span>
          </div>
          <button
            type="button"
            disabled={demo || openingStorage}
            onClick={() => void handleRevealStorage()}
            className={`${actionBtn} max-w-full`}
          >
            <FolderOpen size={12} aria-hidden />
            <span>{REVEAL_STORAGE_LABEL}</span>
          </button>
        </div>
      </section>

      {modal?.kind === "create" ? <CreateProjectDialog onClose={() => setModal(null)} /> : null}
      {modal?.kind === "rename" ? (
        <Dialog
          title="重命名项目"
          label="项目名称"
          initial={modal.ws.name}
          confirm="保存"
          onSubmit={(value) => renameWorkspace(modal.ws.id, value.trim())}
          onClose={() => setModal(null)}
        />
      ) : null}
      {modal?.kind === "delete" ? (
        <Dialog
          title={modal.ws.sourceDir ? `移除文件夹「${modal.ws.name}」？` : `删除项目「${modal.ws.name}」？`}
          message={
            modal.ws.sourceDir
              ? "仅从 Kausal 列表移除，电脑上的原文件夹不会受任何影响。正在运行的研究需要先停止。"
              : "项目及研究记录会移入系统回收站（尚未放入数据的空项目将直接清理）。正在运行的研究需要先停止。"
          }
          confirm={modal.ws.sourceDir ? "移除" : "移到回收站"}
          danger
          onSubmit={() => deleteWorkspace(modal.ws.id)}
          onClose={() => setModal(null)}
        />
      ) : null}
    </div>
  )
}
