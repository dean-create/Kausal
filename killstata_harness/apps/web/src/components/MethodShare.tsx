import { useEffect, useRef, useState } from "react"
import type { MethodPackageSharePreview, MethodPackageVersion } from "../../../../packages/contract/src"
import { api, isDemoReadOnly } from "../api"

const INVALID = "分享内容归属或资源不一致，请重新预览。"
const button = "rounded border border-line px-2 py-1.5 hover:bg-hover disabled:opacity-50"
const fields = (v: any, names: string) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(" ") === names.split(" ").sort().join(" ")
const canonical = (v: any): string => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v)
function need(value: unknown): asserts value { if (!value) throw Error(INVALID) }
const encode = (value: string) => new TextEncoder().encode(value)
async function sha(raw: Uint8Array) { return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)), v => v.toString(16).padStart(2, "0")).join("") }
async function accept(value: MethodPackageSharePreview, workspaceId: string, record: MethodPackageVersion) {
  need(fields(value, "schema version workspaceId packageId contentHash filename sha256 bytes bundle") && value.schema === "killstata_method_share_preview" && value.version === 1
    && value.workspaceId === workspaceId && value.packageId === record.packageId && value.contentHash === record.contentHash
    && value.filename === `killstata-method-${record.contentHash.slice(0, 12)}.json` && /^[a-f0-9]{64}$/.test(value.sha256) && Number.isSafeInteger(value.bytes) && value.bytes > 0 && value.bytes <= 6 * 1024 * 1024)
  const b = value.bundle
  need(fields(b, "schema version draft files") && b.schema === "killstata_shared_method" && b.version === 1
    && fields(b.draft, "schema version name description tags inputContract parameters entrypoint resultAdapter dependencies syntheticExample selfCheck validatorRef applicability limitations files")
    && canonical(b.draft) === canonical(record.draft) && Array.isArray(b.files) && b.files.length > 0 && b.files.length <= 32 && b.files.length === record.draft.files.length)
  let total = 0
  for (const [i, file] of b.files.entries()) {
    const ref = record.draft.files[i]!
    need(fields(file, "path content") && file.path === ref.path && typeof file.content === "string" && file.content.length <= 512 * 1024)
    const raw = encode(file.content)
    need(raw.length === ref.bytes && raw.length <= 512 * 1024 && new TextDecoder("utf-8", { fatal: true }).decode(raw) === file.content)
    total += raw.length; need(total <= 2 * 1024 * 1024 && await sha(raw) === ref.sha256)
  }
  const raw = JSON.stringify(b) + "\n", bytes = encode(raw)
  need(bytes.length === value.bytes && await sha(bytes) === value.sha256)
  return { value, raw }
}

/** 预览和下载均由用户显式触发；只处理资源文本，不运行包内代码。 */
export function MethodShare({ workspaceId, record }: { workspaceId: string; record: MethodPackageVersion }) {
  const demo = isDemoReadOnly(), scope = JSON.stringify([workspaceId, record.packageId, record.contentHash, demo])
  const [prepared, setPrepared] = useState<{ scope: string; value: MethodPackageSharePreview; raw: string }>(), [filePath, setFilePath] = useState("")
  const [busy, setBusy] = useState<{ scope: string; kind: "preview" | "export" }>(), [error, setError] = useState<{ scope: string; text: string }>()
  const request = useRef<AbortController | null>(null), generation = useRef(0), mounted = useRef(true)
  const shown = prepared?.scope === scope ? prepared : undefined, kind = busy?.scope === scope ? busy.kind : undefined
  const current = useRef({ scope, busy: !!kind, sha256: shown?.value.sha256 }); current.current = { scope, busy: !!kind, sha256: shown?.value.sha256 }
  const valid = (controller?: AbortController, serial?: number) => mounted.current && current.current.scope === scope && !isDemoReadOnly() && !controller?.signal.aborted && (serial === undefined || generation.current === serial)
  useEffect(() => {
    mounted.current = true; request.current?.abort(); generation.current++; setPrepared(undefined); setFilePath(""); setBusy(undefined); setError(undefined)
    return () => { mounted.current = false; generation.current++; request.current?.abort() }
  }, [scope])
  const preview = async () => {
    if (!valid() || current.current.busy) return
    const controller = new AbortController(), serial = ++generation.current; request.current?.abort(); request.current = controller
    current.current.busy = true; current.current.sha256 = undefined; setBusy({ scope, kind: "preview" }); setPrepared(undefined); setError(undefined)
    try {
      const value = await api.previewMethodPackageShare(workspaceId, record.packageId, record.contentHash, controller.signal)
      if (!valid(controller, serial)) return
      const accepted = await accept(value, workspaceId, record)
      if (!valid(controller, serial)) return
      current.current.sha256 = value.sha256; setPrepared({ scope, ...accepted }); setFilePath(value.bundle.files[0]!.path)
    } catch (failure) { if (valid(controller, serial)) setError({ scope, text: failure instanceof Error && failure.message === INVALID ? INVALID : "分享内容暂不可用，请手动重试。" }) }
    finally { if (valid(controller, serial)) { current.current.busy = false; setBusy(undefined) } }
  }
  const download = async () => {
    if (!valid() || current.current.busy || !shown || current.current.sha256 !== shown.value.sha256) return
    const controller = new AbortController(), serial = ++generation.current; request.current?.abort(); request.current = controller
    current.current.busy = true; setBusy({ scope, kind: "export" }); setError(undefined)
    try {
      const bundle = await api.exportMethodPackageShare(workspaceId, record.packageId, record.contentHash, { expectedSHA256: shown.value.sha256 }, controller.signal)
      if (!valid(controller, serial) || current.current.sha256 !== shown.value.sha256) return
      const raw = JSON.stringify(bundle) + "\n"; need(raw === shown.raw && await sha(encode(raw)) === shown.value.sha256)
      if (!valid(controller, serial) || current.current.sha256 !== shown.value.sha256) return
      const url = URL.createObjectURL(new Blob([raw], { type: "application/json;charset=utf-8" })), link = document.createElement("a")
      link.href = url; link.download = shown.value.filename; link.hidden = true
      try { document.body.appendChild(link); link.click() } finally { link.remove(); URL.revokeObjectURL(url) }
    } catch (failure) {
      if (valid(controller, serial)) {
        current.current.sha256 = undefined; setPrepared(undefined)
        setError({ scope, text: (failure as { status?: number })?.status === 409 ? "包内容已变化，请重新预览。" : "导出未完成，请重新预览。" })
      }
    } finally { if (valid(controller, serial)) { current.current.busy = false; setBusy(undefined) } }
  }
  if (demo) return null
  const selected = shown?.value.bundle.files.find(f => f.path === filePath)
  return <section aria-label="分享方法包" className="min-w-0 space-y-2 rounded-lg border border-line bg-card p-2.5 text-xs leading-relaxed">
    <h4 className="font-medium">分享这个版本</h4><p className="text-mute">先核对将导出的代码和说明；仅下载到本机，不会自动上传。分享文件不携带启用或核验状态。</p>
    <button type="button" aria-label="预览分享内容" disabled={!!kind} onClick={() => void preview()} className={button}>{kind === "preview" ? "正在读取资源…" : "预览分享内容"}</button>
    {error?.scope === scope ? <p role="alert" className="break-words text-danger">{error.text}</p> : null}
    {shown ? <>
      <p className="break-all">{shown.value.filename} · {shown.value.bundle.files.length} 个资源 · {shown.value.bytes} B</p>
      <p className="break-all font-mono text-[10px] text-mute">导出 SHA {shown.value.sha256}</p>
      <details className="min-w-0"><summary>完整方法元数据</summary><pre tabIndex={0} aria-label="分享方法元数据" className="thin-scroll max-h-60 min-w-0 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px]">{JSON.stringify(shown.value.bundle.draft, null, 2)}</pre></details>
      <label className="block min-w-0">资源内容<select aria-label="方法资源" value={filePath} onChange={e => setFilePath(e.target.value)} className="mt-1 w-full min-w-0 max-w-full rounded border border-line bg-card px-1 py-1">{shown.value.bundle.files.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}</select></label>
      <pre tabIndex={0} aria-label="分享资源源码" className="thin-scroll max-h-64 min-w-0 overflow-auto whitespace-pre-wrap break-all rounded border border-line p-2 font-mono text-[11px]">{selected?.content ?? ""}</pre>
      <button type="button" aria-label="确认下载方法包" disabled={!!kind} onClick={() => void download()} className={button}>{kind === "export" ? "正在核对下载…" : "确认下载方法包"}</button>
    </> : null}
  </section>
}
