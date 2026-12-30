// 网络代理与 PyPI 镜像设置卡片：挂载于设置 → 环境，支持 staticPreview 静态预览。
import { Globe, ShieldCheck } from "lucide-react"
import { useCallback, useEffect, useId, useState } from "react"
import { isDemoReadOnly } from "../api"
import { type NetworkConfigView, type ProxyMode, type PypiMirrorPreset, runtimeGovernanceApi } from "../lib/runtime-governance-api"
import { useStore } from "../store"

export type NetworkMirrorCardProps = {
  staticPreview?: NetworkConfigView
  staticView?: boolean
}

const PROXY_MODES: readonly { id: ProxyMode; label: string }[] = [
  { id: "system", label: "跟随系统" },
  { id: "custom", label: "自定义代理" },
  { id: "direct", label: "直连" },
]

const PYPI_MIRRORS: readonly { id: PypiMirrorPreset; label: string }[] = [
  { id: "auto", label: "自动优选（清华→官方）" },
  { id: "tuna", label: "清华大学镜像" },
  { id: "aliyun", label: "阿里云镜像" },
  { id: "pypi", label: "官方 PyPI" },
  { id: "custom", label: "自定义" },
]

const DEFAULT_CONFIG: NetworkConfigView = {
  schema: "killstata_network_config",
  version: 1,
  proxyMode: "system",
  httpProxy: null,
  hasProxyAuth: false,
  noProxy: "127.0.0.1,localhost,::1",
  pypiMirror: "auto",
  customPypiIndexUrl: null,
  effectivePypiUrls: ["https://pypi.tuna.tsinghua.edu.cn/simple", "https://pypi.org/simple"],
}

const fieldCls = "h-8.5 w-full rounded-xl border border-line bg-sunk/50 px-3 font-mono text-xs text-ink outline-none placeholder:text-mute focus:border-accent focus:bg-card"

export function NetworkMirrorCard({ staticPreview, staticView = false }: NetworkMirrorCardProps = {}) {
  const uid = useId()
  const readOnlyDemo = useStore((s) => Boolean(s?.readOnlyDemo))
  const demo = !staticPreview && !staticView && (readOnlyDemo || isDemoReadOnly())
  const init = staticPreview ?? DEFAULT_CONFIG

  const [proxyMode, setProxyMode] = useState<ProxyMode>(init.proxyMode)
  const [httpProxy, setHttpProxy] = useState<string>(init.httpProxy ?? "")
  const [hasProxyAuth, setHasProxyAuth] = useState<boolean>(init.hasProxyAuth)
  const [noProxy, setNoProxy] = useState<string>(init.noProxy)
  const [pypiMirror, setPypiMirror] = useState<PypiMirrorPreset>(init.pypiMirror)
  const [customPypiIndexUrl, setCustomPypiIndexUrl] = useState<string>(init.customPypiIndexUrl ?? "")
  const [loading, setLoading] = useState(!staticPreview && !staticView && !demo)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const applyConfig = useCallback((cfg: NetworkConfigView) => {
    setProxyMode(cfg.proxyMode)
    setHttpProxy(cfg.httpProxy ?? "")
    setHasProxyAuth(Boolean(cfg.hasProxyAuth))
    setNoProxy(cfg.noProxy ?? "127.0.0.1,localhost,::1")
    setPypiMirror(cfg.pypiMirror)
    setCustomPypiIndexUrl(cfg.customPypiIndexUrl ?? "")
  }, [])

  useEffect(() => {
    if (staticPreview || staticView || demo) return
    const ctrl = new AbortController()
    setLoading(true)
    void runtimeGovernanceApi
      .getNetwork(ctrl.signal)
      .then((cfg) => { if (!ctrl.signal.aborted) applyConfig(cfg) })
      .catch(() => {})
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false) })
    return () => ctrl.abort()
  }, [staticPreview, staticView, demo, applyConfig])

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (staticPreview || staticView || demo || saving) return
    const cleanProxy = httpProxy.trim()
    const cleanMirror = customPypiIndexUrl.trim()
    if (proxyMode === "custom" && !cleanProxy) { setNotice({ ok: false, text: "请填写自定义代理地址" }); return }
    if (proxyMode === "custom" && !/^(?:https?|socks5h?):\/\//i.test(cleanProxy)) { setNotice({ ok: false, text: "代理地址仅支持 http、https 或 socks5 协议" }); return }
    if (pypiMirror === "custom" && !cleanMirror) { setNotice({ ok: false, text: "请填写自定义镜像地址" }); return }
    if (pypiMirror === "custom" && !/^https?:\/\//i.test(cleanMirror)) { setNotice({ ok: false, text: "镜像地址须以 https:// 开头" }); return }
    setSaving(true)
    setNotice(null)
    try {
      const saved = await runtimeGovernanceApi.saveNetwork({
        proxyMode,
        httpProxy: proxyMode === "custom" ? cleanProxy : null,
        noProxy: noProxy.trim(),
        pypiMirror,
        customPypiIndexUrl: pypiMirror === "custom" ? cleanMirror : null,
      })
      applyConfig(saved)
      setNotice({ ok: true, text: "已保存网络设置" })
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : "保存网络设置失败" })
    } finally {
      setSaving(false)
    }
  }

  const disabled = Boolean(demo || staticView)

  return (
    <section aria-label="网络与镜像" className="space-y-3 rounded-2xl border border-line bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Globe size={15} aria-hidden className="text-soft" />
          <h3 className="text-[14px] font-semibold text-ink">网络与镜像</h3>
        </div>
        {loading ? <span className="text-xs text-mute">读取中…</span> : null}
      </div>

      <form onSubmit={(e) => void handleSave(e)} className="space-y-3">
        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-soft">代理模式</span>
          <div role="radiogroup" aria-label="代理模式" className="grid grid-cols-3 gap-1 rounded-xl bg-sunk p-1">
            {PROXY_MODES.map((opt) => {
              const selected = proxyMode === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={demo}
                  onClick={() => { setProxyMode(opt.id); setNotice(null) }}
                  className={`rounded-lg px-2 py-1.5 text-xs transition-colors ${
                    selected ? "bg-card font-medium text-ink shadow-card" : "text-soft hover:text-ink"
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>

        {proxyMode === "custom" ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor={`${uid}-proxy`} className="text-xs font-medium text-soft">代理地址</label>
              {hasProxyAuth ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 text-[11px] font-medium text-ok">
                  <ShieldCheck size={11} aria-hidden />
                  <span>已保存凭据（脱敏显示）</span>
                </span>
              ) : null}
            </div>
            <input id={`${uid}-proxy`} aria-label="自定义代理地址" type="text" value={httpProxy} disabled={demo} onChange={(e) => setHttpProxy(e.target.value)} placeholder="http://127.0.0.1:7890" className={fieldCls} />
          </div>
        ) : null}

        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={`${uid}-noproxy`} className="text-xs font-medium text-soft">NO_PROXY</label>
            <span className="text-[11px] text-mute">本机回环始终直连</span>
          </div>
          <input id={`${uid}-noproxy`} aria-label="NO_PROXY" type="text" value={noProxy} disabled={demo} onChange={(e) => setNoProxy(e.target.value)} placeholder="127.0.0.1,localhost,::1" className={fieldCls} />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${uid}-mirror`} className="block text-xs font-medium text-soft">PyPI 镜像源</label>
          <select
            id={`${uid}-mirror`}
            aria-label="PyPI 镜像源"
            value={pypiMirror}
            disabled={demo}
            onChange={(e) => { setPypiMirror(e.target.value as PypiMirrorPreset); setNotice(null) }}
            className="h-8.5 w-full cursor-pointer rounded-xl border border-line bg-sunk/60 px-3 text-xs text-ink outline-none focus:border-accent focus:bg-card"
          >
            {PYPI_MIRRORS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </div>

        {pypiMirror === "custom" ? (
          <div className="space-y-1">
            <label htmlFor={`${uid}-custom-mirror`} className="block text-xs font-medium text-soft">自定义镜像地址</label>
            <input id={`${uid}-custom-mirror`} aria-label="自定义镜像地址" type="url" value={customPypiIndexUrl} disabled={demo} onChange={(e) => setCustomPypiIndexUrl(e.target.value)} placeholder="https://mirrors.example.com/pypi/simple" className={fieldCls} />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <button type="submit" disabled={disabled || saving} className="inline-flex h-8 items-center rounded-xl bg-accent px-3.5 text-xs font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-45">
            {saving ? "保存中…" : "保存网络设置"}
          </button>
          {notice ? (
            <span role={notice.ok ? "status" : "alert"} className={`text-xs ${notice.ok ? "text-ok" : "text-danger"}`}>{notice.text}</span>
          ) : null}
        </div>
      </form>
    </section>
  )
}

/** 仅供状态画廊静态预览（零请求）。 */
export function NetworkMirrorCardGalleryPreview() {
  return (
    <NetworkMirrorCard
      staticPreview={{
        schema: "killstata_network_config",
        version: 1,
        proxyMode: "custom",
        httpProxy: "http://***@127.0.0.1:7890",
        hasProxyAuth: true,
        noProxy: "127.0.0.1,localhost,::1",
        pypiMirror: "auto",
        customPypiIndexUrl: null,
        effectivePypiUrls: ["https://pypi.tuna.tsinghua.edu.cn/simple", "https://pypi.org/simple"],
      }}
    />
  )
}
