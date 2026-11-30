import { useEffect, useRef, useState } from "react"
import type { CapabilityName, CapabilityProbeView } from "../../../../packages/contract/src"
import { api } from "../api"

const labels: Record<CapabilityName, string> = { text_reply: "短文本回复", tool_readback: "工具调用与回读", tool_chain: "连续工具调用", turn_cancel: "停止这一轮" }
const reasons: Record<string, string> = { not_checked: "未验证", pending: "检查中", probe_failed: "未通过本次检查", cancelled: "已取消", binding_changed: "目标已变化，请重新检查", provider_error: "模型服务返回错误", permission_denied: "权限请求被拒绝", usage_unknown: "用量未知，已停止后续调用", runtime_unavailable: "本机运行时未就绪", config_unavailable: "请先保存模型设置", credential_unavailable: "密钥暂不可用", credential_missing: "请先配置密钥", invalid_source: "自检目标暂不可用", target_changed: "目标已变化", binding_mismatch: "目标已变化" }
const button = "rounded-lg border border-line px-3 py-1.5 text-[13px] text-soft hover:text-ink disabled:opacity-50"

export default function ModelCapabilities({ ready, identity }: { ready: boolean; identity: string }) {
  const [view, setView] = useState<CapabilityProbeView>(), [error, setError] = useState(""), [busy, setBusy] = useState(false)
  const generation = useRef(0), sequence = useRef(0)
  useEffect(() => {
    const current = ++generation.current; let stopped = false
    setView(undefined); setError(""); setBusy(false)
    const refresh = async () => {
      const serial = ++sequence.current
      try {
        const next = await api.capabilities()
        if (stopped || current !== generation.current || serial !== sequence.current) return
        setView(next); setError("")
      } catch (e) { if (!stopped && current === generation.current && serial === sequence.current) setError((e as Error).message) }
    }
    if (ready) void refresh()
    return () => { stopped = true }
  }, [ready, identity])
  const act = async (cancel: boolean) => {
    if (!view || view.target.availability !== "available" || !view.snapshot) return
    const current = generation.current, serial = ++sequence.current; setBusy(true); setError("")
    try {
      const next = cancel && view.snapshot.runId
        ? await api.cancelCapabilities({ bindingId: view.target.bindingId, runId: view.snapshot.runId })
        : await api.startCapabilities({ bindingId: view.target.bindingId, expectedRevision: view.snapshot.revision })
      if (current !== generation.current || serial !== sequence.current) return
      setView(next)
    } catch (e) {
      if (current === generation.current && serial === sequence.current) {
        setError((e as Error).message)
        // The server may have accepted the action even when its response was lost.
        try { const next = await api.capabilities(); if (current === generation.current && serial === sequence.current) setView(next) } catch { /* Keep the original action error. */ }
      }
    }
    finally { if (current === generation.current) setBusy(false) }
  }
  // A newly started job must poll too; opening/refreshing the page never starts one.
  useEffect(() => {
    if (!ready || !view?.running || busy) return
    const current = generation.current; let stopped = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const serial = ++sequence.current
      try {
        const next = await api.capabilities()
        if (stopped || current !== generation.current || serial !== sequence.current) return
        setView(next); setError("")
        if (next.running) timer = setTimeout(poll, 700)
      } catch (e) {
        if (!stopped && current === generation.current && serial === sequence.current) { setError((e as Error).message); timer = setTimeout(poll, 1500) }
      }
    }
    timer = setTimeout(poll, 700)
    return () => { stopped = true; clearTimeout(timer) }
  }, [ready, view?.running, identity, busy])
  return <ModelCapabilitiesView ready={ready} view={view} error={error} busy={busy} onStart={() => void act(false)} onCancel={() => void act(true)} />
}

export function ModelCapabilitiesView({ ready, view, error = "", busy = false, onStart, onCancel }: { ready: boolean; view?: CapabilityProbeView; error?: string; busy?: boolean; onStart: () => void; onCancel: () => void }) {
  const targetReady = ready && view?.target.availability === "available" && view.snapshot?.availability === "available"
  return <section aria-label="模型能力自检" className="space-y-2 rounded-lg border border-line p-3">
    <h3 className="text-[13px] font-medium">模型能力自检</h3>
    <p className="text-xs leading-relaxed text-mute">模型列表属于服务声明。自检最多发出7次真实请求，每次输出上限256 token，可能产生模型费用；图片与上下文窗口另行验证。</p>
    {!ready ? <p role="note" className="text-xs text-warn">请先保存当前模型设置，再运行自检。</p> : view?.target.availability === "unavailable" ? <p role="status" className="text-xs text-warn">{reasons[view.target.reasonCode] ?? "自检目标暂不可用"}</p> : !view ? <p className="text-xs text-mute">正在读取自检记录…</p> : null}
    {ready && view?.snapshot ? <ul className="space-y-1 text-xs" aria-label="能力验证状态">{(Object.keys(labels) as CapabilityName[]).map(name => {
      const check = view.snapshot!.checks[name], unavailable = view.snapshot!.availability !== "available"
      return <li key={name} className="flex items-start justify-between gap-3"><span>{labels[name]}</span><span className={check.status === "verified" && !unavailable ? "text-ok" : "text-mute"}>{unavailable ? "记录不可用" : check.status === "verified" ? "已验证" : check.status === "unsupported" ? "不支持" : reasons[check.reasonCode] ?? "未验证"}</span></li>
    })}</ul> : null}
    {view?.running ? <p role="status" className="text-xs text-soft">{view.activeCheck ? `正在检查：${labels[view.activeCheck]}` : "正在结束上一项自检…"}</p> : null}
    {view?.usage ? <p className="text-xs text-mute">本次已知用量：{view.usage.knownTokens.toLocaleString("zh-CN")} token{view.usage.unknownRequests ? `；${view.usage.unknownRequests}次用量未知` : ""}</p> : null}
    {view?.snapshot?.runId && !view.usage ? <p className="text-xs text-mute">本次用量未记录</p> : null}
    {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}
    <div className="flex flex-wrap gap-2"><button type="button" className={button} disabled={!targetReady || busy || view?.running} onClick={onStart}>运行能力自检</button>{view?.running ? <button type="button" className={button} disabled={busy || !view.snapshot?.runId} onClick={onCancel}>取消自检</button> : null}</div>
  </section>
}
