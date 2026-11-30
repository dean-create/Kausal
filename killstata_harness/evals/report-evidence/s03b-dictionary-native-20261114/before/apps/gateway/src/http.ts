// 本机 HTTP/SSE：只监听回环，校验 Host/Origin/会话；凭据不进入前端。
import { randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, existsSync, lstatSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs"
import path from "node:path"
import type { DataDictionaryBinding, DataDictionaryRelation, DataDictionaryResponse, DataProfileResponse, FileEntry, GatewayEvent, Health, InteractionReply, WorkspaceFiles } from "../../../packages/contract/src"
import { startAdapter } from "../../../packages/model-adapter/src/server"
import type { GatewayExperiment } from "./gateway-experiment"
export type { GatewayExperiment } from "./gateway-experiment"
import { bind, bindingOf } from "./bindings"
import { model, paths } from "./config"
import { zipSync } from "fflate"
import { deliveryById, listDeliveries, resolveOutput, snapshotFile } from "./delivery"
import { redact } from "./redact"
import { providerById } from "./providers"
import { apiKeyFor, deleteApiKey, getSettings, publicSettings, resolveUpstream, saveApiKey, saveSettings } from "./settings"
import { ConventionsTooLarge, MAX_CONVENTIONS_BYTES, readConventions, saveConventions } from "./conventions"
import { listUndelivered } from "./gate"
import { listPlans } from "./plans"
import { ForkError, SteerError, TurnInProgressError, WorkspaceWorker } from "./worker"
import { listResults } from "./results"
import { ledgerThreads, readLedger } from "./ledger"
import { limits } from "./circuit"
import { browseLocal, copyIntoInputs, LocalFileError } from "./local-files"
import { ensureProfile, needsConfirmation, readProfile, readSpec, readState, removeReadMeta, saveSpec, specPath, SpecError, unconfirmed } from "./inputs-read"
import { DataProfileManager, DataProfileRequestError } from "./data-profile"
import { DataDictionaryError, MAX_DICTIONARY_COLUMNS, MAX_DICTIONARY_FILE_BYTES, MAX_DICTIONARY_RELATIONS, MAX_DICTIONARY_TEXT_BYTES, readDictionary, updateDictionary } from "./data-dictionary"
import { cleanName, createWorkspace, listWorkspaces, renameWorkspace, trashFile, trashWorkspace, workspaceExists, workspacePaths } from "./workspaces"

function reproReadme(d: import("../../../packages/contract/src").Delivery) {
  const r = d.reproduction; const status = { reproduced: "已在干净目录中复现", mismatch: "复现结果与交付不一致", failed: "复现运行失败", not_comparable: "无法比较", not_requested: "未做复现检查" }[r.status]
  return `# ${d.title}

${d.summary}

## 内容
- \`files/\`：交付时冻结的文件（报告、表图、结果数据、程序）
- \`manifest.json\`：文件哈希、输入文件哈希、运行环境版本、复现检查结果

## 复现检查：${status}
${r.reason}

> ${r.note}
> 此交付的结论**未经独立核验**。

## 如何重新运行
${d.entrypoint ? `1. 准备与 \`manifest.json\` 中 \`inputs\` 哈希一致的原始数据文件。
2. 使用与 \`environment\` 相同或兼容的 Python 与库版本。
3. 在一个空目录中运行 \`python ${d.entrypoint}\`，程序只使用相对路径写出结果；
4. 把生成文件的 SHA-256 与 \`files\` 中的哈希比较。
注意：程序里读取原始数据的路径可能是绝对路径，需要按你的环境修改。` : "这次交付没有提供入口脚本。"}
`
}
class UploadError extends Error { constructor(readonly status: number, message: string) { super(message) } }
const VERSION = "0.1.0"
const MAX_UPLOAD = 2 * 1024 ** 3
const json = (v: unknown, status = 200) => Response.json(v, { status })
const fail = (status: number, message: string) => json({ error: message }, status)
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y) }

function walk(root: string, base = root, out: FileEntry[] = []): FileEntry[] {
  if (!existsSync(root) || out.length > 2000) return out
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "__pycache__" || e.isSymbolicLink()) continue
    const full = path.join(root, e.name)
    if (e.isDirectory()) walk(full, base, out)
    else if (e.isFile()) { const s = statSync(full); out.push({ path: path.relative(base, full), size: s.size, modifiedAt: s.mtimeMs }) }
  }
  return out
}
export function safeUploadName(raw: string) {
  const name = path.basename(raw.replaceAll("\\", "/")).trim()
  if (!name || name.startsWith(".") || name.length > 200 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("文件名无效")
  return name
}

/** 仅规范请求中的预期版本；实际来源仍由当前owned画像决定。 */
function dictionaryBinding(value: any): DataDictionaryBinding {
  const fields = ["workspaceId", "inputName", "inputSHA256", "readSpecHash", "columns"]
  const name = (v: any) => typeof v === "string" && !!v && !v.includes("\0") && Buffer.byteLength(v) <= MAX_DICTIONARY_TEXT_BYTES && Buffer.from(v).toString("utf8") === v
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some(k => !Object.hasOwn(value, k)) || typeof value.workspaceId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.workspaceId) || !name(value.inputName) || value.inputName.length > 200 || value.inputName.startsWith(".") || value.inputName !== value.inputName.trim() || /[\\/\x00-\x1f\x7f]/.test(value.inputName) || ![value.inputSHA256, value.readSpecHash].every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) || !Array.isArray(value.columns) || !value.columns.every(name) || new Set(value.columns).size !== value.columns.length) throw new DataDictionaryError("dictionary_invalid")
  if (value.columns.length > MAX_DICTIONARY_COLUMNS) throw new DataDictionaryError("dictionary_limit")
  return { workspaceId: value.workspaceId, inputName: value.inputName, inputSHA256: value.inputSHA256, readSpecHash: value.readSpecHash, columns: [...value.columns] }
}
const dictionaryBindingOf = (profile: Extract<DataProfileResponse, { status: "ready" }>): DataDictionaryBinding => dictionaryBinding({ workspaceId: profile.binding.workspaceId, inputName: profile.binding.inputName, inputSHA256: profile.binding.inputSHA256, readSpecHash: profile.profile.readSpecHash, columns: profile.profile.columns!.map(c => c.name) })

export function startGateway(opts: { port?: number; experiment?: GatewayExperiment } = {}) {
  const experiment = opts.experiment
  if (experiment && experiment.providerId !== undefined && !["deepseek", "zhipu", "qwen", "moonshot", "minimax"].includes(experiment.providerId)) throw new Error("可信实验厂商无效")
  if (experiment && (!experiment.upstream.model || !experiment.upstream.apiKey || !path.isAbsolute(experiment.controlDir))) throw new Error("可信实验配置缺少模型、凭据或固定控制目录")
  const selectedModel = () => experiment?.upstream.model ?? model.id
  const selectedProvider = () => experiment ? experiment.providerId === undefined ? "deepseek" : experiment.providerId : model.provider
  const selectedKey = () => experiment ? experiment.upstream.apiKey : model.apiKey()
  const launchToken = randomBytes(24).toString("base64url")
  let launchTokenUsed = false
  const session = randomBytes(32).toString("base64url")
  const adapterToken = randomBytes(24).toString("base64url")
  const workers = new Map<string, WorkspaceWorker>()
  const dataProfiles = new DataProfileManager()
  // 请求开始时绑定真实归属；worker清理/新回合不能把迟到的用量移交给“当前”研究。
  const usageRequests = new Map<string, WorkspaceWorker>()
  const adapter = startAdapter({ requireToken: adapterToken, accounting: experiment?.accounting, observe: {
    started(meta) {
      const owners = meta.threadId ? [...workers.values()].filter((w) => w.ownsThread(meta.threadId!)) : []
      if (!meta.threadId || !meta.turnId || owners.length !== 1) {
        // 不猜请求属于谁；只声明现有候选来源的观察不再完整，新建研究不继承这个缺口。
        for (const w of owners.length === 1 ? owners : workers.values()) w.usageCoverageGap(owners.length === 1 ? meta.threadId! : undefined)
        return
      }
      const owner = owners[0]!; usageRequests.set(meta.requestId, owner); owner.usageRequestStarted(meta)
    },
    finished(meta, terminal) {
      const owner = usageRequests.get(meta.requestId); usageRequests.delete(meta.requestId)
      owner?.usageRequestFinished(meta, terminal)
    },
  }, resolve: () => {
    if (experiment) return experiment.upstream
    const u = resolveUpstream()
    return { baseURL: u.baseURL, apiKey: u.apiKey, model: u.settings.model, imageInput: u.images, maxTokensField: u.provider.maxTokensField, extraBody: u.provider.extraBody }
  } })
  const adapterInfo = { url: `http://127.0.0.1:${adapter.port}/v1`, token: adapterToken, ...(experiment ? { modelId: experiment.upstream.model, deniedRoots: [experiment.controlDir] } : {}) }
  const worker = (id: string) => { let w = workers.get(id); if (!w) { w = new WorkspaceWorker(id, adapterInfo); workers.set(id, w) } return w }
  const authed = (req: Request) => {
    const c = /(?:^|;\s*)ks_session=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1]
    return !!c && same(c, session)
  }

  const streams = new Set<() => void>()
  const sse = (w: WorkspaceWorker, req: Request) => {
    const enc = new TextEncoder()
    const last = req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("last")
    let unsub = () => {}; let beat: ReturnType<typeof setInterval>
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode("retry: 500\n\n"))
        const drop = () => { clearInterval(beat); unsub(); try { c.close() } catch {} }
        streams.add(drop)
        const send = (e: GatewayEvent) => c.enqueue(enc.encode(`id: ${w.bootId}:${e.seq}\ndata: ${JSON.stringify(e)}\n\n`))
        unsub = w.subscribe(send) as () => void
        const replay = w.replay(last)
        if (replay === undefined) c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "resync", seq: 0 })}\n\n`))
        else replay.forEach(send)
        beat = setInterval(() => c.enqueue(enc.encode(": hb\n\n")), 15000)
        req.signal.addEventListener("abort", () => { streams.delete(drop); drop() })
      },
      cancel() { clearInterval(beat); unsub() },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } })
  }

  const api = async (req: Request, url: URL): Promise<Response> => {
    const p = url.pathname; const m = req.method
    if (p === "/api/health" && m === "GET") {
      const L = limits()
      return json({ ok: true, version: VERSION, model: selectedModel(), modelConfigured: !!selectedKey(), turnLimits: { schema: "killstata_turn_limits", version: 1, tokens: L.tokens, commands: L.commands, activeMs: L.wallclockMs, repeatErrors: L.repeatErrors, memoryMB: L.memoryMB } } satisfies Health)
    }
    if (p === "/api/settings" && m === "GET") return json(publicSettings())
    if (p === "/api/settings" && m === "PUT") {
      const b = await req.json().catch(() => null)
      if (!b || typeof b !== "object" || Array.isArray(b)) return fail(400, "模型设置必须是对象")
      try { saveSettings({ provider: b.provider, model: b.model, region: b.region, baseURL: b.baseURL, modelInfo: b.modelInfo, imageInputEnabled: b.imageInputEnabled }) }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ERR_INVALID_URL") return fail(400, "地址必须是有效的 http(s) URL"); if ((e as NodeJS.ErrnoException).code) throw e; return fail(400, (e as Error).message) }
      for (const w of workers.values()) w.stopIfIdle() // 下次使用时按新模型的元数据重新生成配置
      return json(publicSettings())
    }
    if (p === "/api/settings/credentials" && m === "PUT") {
      const b = (await req.json()) as any
      try { saveApiKey(String(b.provider), String(b.apiKey ?? "")) } catch (e) { return fail(400, (e as Error).message) }
      return json(publicSettings())
    }
    if (p === "/api/settings/credentials" && m === "DELETE") { deleteApiKey(String(url.searchParams.get("provider"))); return json(publicSettings()) }
    if (p === "/api/settings/test" && m === "POST") {
      const b = await req.json().catch(() => null)
      if (!b || typeof b !== "object" || Array.isArray(b) || b.baseURL !== undefined && typeof b.baseURL !== "string") return fail(400, "模型列表请求格式无效")
      const prov = providerById(String(b.provider ?? getSettings().provider)); if (!prov) return fail(400, "未知厂商")
      if (b.region !== undefined && !prov.regions.some((r) => r.id === b.region)) return fail(400, "未知厂商站点")
      const s = getSettings(), sameProvider = prov.id === s.provider
      const regionBase = (prov.regions.find((r) => r.id === (b.region ?? (sameProvider ? s.region : undefined))) ?? prov.regions[0]!).baseURL
      const currentBase = process.env.UPSTREAM_BASE_URL ?? s.baseURL ?? regionBase
      const defaultBase = process.env.UPSTREAM_BASE_URL ?? regionBase
      const base = b.baseURL === undefined ? sameProvider ? currentBase : defaultBase : b.baseURL || defaultBase
      const key = apiKeyFor(prov).key; if (!key) return json({ ok: false, error: "尚未配置该厂商的密钥" })
      try {
        const r = await fetch(String(base).replace(/\/$/, "") + "/models", { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) })
        if (!r.ok) return json({ ok: false, status: r.status, error: redact(`模型服务返回 ${r.status}：${(await r.text()).slice(0, 200)}`, [key]) })
        const j: any = await r.json(), entries = j?.data ?? j?.models
        if (!Array.isArray(entries) || !entries.every((x: any) => x && typeof x.id === "string" && !!x.id.trim() && x.id.length <= 1000 && !/[\x00-\x1f\x7f]/.test(x.id))) return json({ ok: false, error: "模型列表格式无效" })
        const models = entries.map((x: any) => ({ id: x.id, name: typeof x.name === "string" ? x.name : x.id, contextWindow: Number.isSafeInteger(x.context_window) && x.context_window > 0 ? x.context_window : null, images: Array.isArray(x.input_modalities) && x.input_modalities.length > 0 && x.input_modalities.every((v: unknown) => typeof v === "string") ? x.input_modalities.includes("image") : null }))
        return json({ ok: true, models })
      } catch (e) { return json({ ok: false, error: redact("无法连接：" + (e as Error).message, [key]) }) }
    }
    // 浏览本机目录（只列目录和数据文件；密钥目录和我们自己的数据目录不可见，见 local-files.ts）
    if (p === "/api/local/browse" && m === "GET") {
      try { return json(browseLocal(url.searchParams.get("path") ?? undefined)) }
      catch (e) { if (e instanceof LocalFileError) return fail(e.status, e.message); throw e }
    }
    if (p === "/api/workspaces" && m === "GET") return json(listWorkspaces())
    if (p === "/api/workspaces" && m === "POST") return json(createWorkspace(String(((await req.json()) as any).name ?? "")), 201)
    const ws = /^\/api\/workspaces\/([^/]+)(\/.*)?$/.exec(p)
    if (!ws) return fail(404, "not found")
    const id = ws[1]!; const rest = ws[2] ?? ""
    if (!workspaceExists(id)) return fail(404, "工作区不存在")
    const w = worker(id); const wp = workspacePaths(id)

    if (rest === "" && m === "PATCH") { try { return json(renameWorkspace(id, ((await req.json()) as any).name)) } catch (e) { return fail(400, (e as Error).message) } }
    if (rest === "" && m === "DELETE") {
      if (w.hasActive()) return fail(409, "这个工作区有正在运行的研究，请先停止")
      if (dataProfiles.hasPending(id)) return json({ error: "数据体检正在进行，完成后再删除工作区。", code: "profile_pending" }, 409)
      await w.stopAndWait(); workers.delete(id)
      dataProfiles.invalidate(id)
      return json({ ok: true, movedTo: path.relative(paths.data, trashWorkspace(id)) })
    }

    if (rest === "/conventions" && m === "GET") return json({ text: readConventions(wp), maxBytes: MAX_CONVENTIONS_BYTES })
    if (rest === "/conventions" && m === "PUT") {
      const text = (await req.json().catch(() => ({}))) as any
      if (typeof text.text !== "string") return fail(400, "缺少 text")
      try { saveConventions(wp, text.text); return json({ ok: true }) }
      catch (e) { if (e instanceof ConventionsTooLarge) return json({ error: e.message, code: "too_large", bytes: e.bytes, maxBytes: MAX_CONVENTIONS_BYTES }, 413); throw e }
    }
    if (rest === "/events" && m === "GET") { void w.ensure(); return sse(w, req) }
    if (rest === "/state" && m === "GET") return json({ pending: w.pendingInteractions(), deliveries: listDeliveries(wp), undelivered: listUndelivered(wp), plans: listPlans(wp), results: listResults(wp), ledger: Object.fromEntries(ledgerThreads(wp).map((t) => [t, readLedger(wp, t)])), active: w.activeTurns().filter((t) => t.turnId !== "pending"), usage: w.usageSnapshots() })
    if (rest === "/threads" && m === "GET") return json(await w.listThreads(url.searchParams.get("archived") === "1"))
    if (rest === "/threads" && m === "POST") { const id_ = ws[1]!; const id = await w.createThread(); bind(id_, id, { provider: selectedProvider(), model: selectedModel() }); return json({ id }, 201) }
    const th = /^\/threads\/([0-9a-f-]+)(\/.*)?$/.exec(rest)
    if (th) {
      const tid = th[1]!; const sub = th[2] ?? ""
      if (sub === "" && m === "GET") return json(await w.readThread(tid))
      if (sub === "/turns" && m === "POST") {
        const bound = bindingOf(id, tid)
        if (bound && bound.provider !== selectedProvider()) return json({ error: `该研究绑定在「${providerById(bound.provider)?.name ?? bound.provider}」，当前厂商是「${providerById(selectedProvider())?.name}」。换厂商请新建研究。`, code: "provider_mismatch" }, 409)
        const pending = unconfirmed(wp, walk(wp.inputs).map((f) => f.path))
        if (pending.length) return json({ error: `请先确认数据读取方式（工作表与表头）：${pending.join("、")}`, code: "inputs_unconfirmed", files: pending }, 409)
        if (!bound) bind(id, tid, { provider: selectedProvider(), model: selectedModel() })
        const body = (await req.json()) as any; const text = String(body.text ?? "").trim()
        if (!text) return fail(400, "内容不能为空")
        const mode = body.mode ?? "default"
        if (mode !== "default" && mode !== "plan") return fail(400, "mode 只能是 default 或 plan")
        if (!selectedKey()) return fail(409, "尚未配置模型密钥")
        try { return json({ turnId: await w.startTurn(tid, text, mode) }, 202) }
        catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e }
      }
      if (sub === "/steer" && m === "POST") {
        const body = (await req.json()) as any; const text = String(body.text ?? "").trim()
        if (!text) return fail(400, "内容不能为空")
        const bound = bindingOf(id, tid)
        if (bound && bound.provider !== selectedProvider()) return json({ error: "该研究绑定的厂商与当前设置不同，换厂商请新建研究。", code: "provider_mismatch" }, 409)
        try { return json(await w.steer(tid, text, body.turnId ? String(body.turnId) : undefined, body.clientRequestId ? String(body.clientRequestId) : undefined), 202) }
        catch (e) { if (e instanceof SteerError) return json({ error: e.message, code: e.code }, 409); throw e }
      }
      if (sub === "/fork" && m === "POST") {
        const body = (await req.json().catch(() => ({}))) as any
        const bound = bindingOf(id, tid)
        try {
          const nid = await w.fork(tid, body.lastTurnId ? String(body.lastTurnId) : undefined)
          bind(id, nid, bound ?? { provider: selectedProvider(), model: selectedModel() }) // 分叉继承原研究的厂商绑定
          return json({ id: nid }, 201)
        } catch (e) { if (e instanceof ForkError) return json({ error: e.message, code: e.code }, 409); throw e }
      }
      if (sub === "" && m === "PATCH") { try { await w.renameThread(tid, cleanName(((await req.json()) as any).name, 200)); return json({ ok: true }) } catch (e) { return fail(400, (e as Error).message) } }
      if (sub === "/archive" && m === "POST") { try { await w.archiveThread(tid); return json({ ok: true }) } catch (e) { if (e instanceof TurnInProgressError) return json({ error: e.message, code: "turn_in_progress" }, 409); throw e } }
      if (sub === "/unarchive" && m === "POST") { await w.unarchiveThread(tid); return json({ ok: true }) }
      if (sub === "/compact" && m === "POST") { await w.compact(tid); return json({ ok: true }, 202) }
      if (sub === "/interrupt" && m === "POST") { await w.interrupt(tid, String(((await req.json()) as any).turnId)); return json({ ok: true }) }
    }
    const ia = /^\/interactions\/([0-9a-f-]+)$/.exec(rest)
    if (ia && m === "POST") {
      try { w.reply(ia[1]!, (await req.json()) as InteractionReply); return json({ ok: true }) }
      catch (e) { return fail(409, (e as Error).message) }
    }
    const dl = /^\/deliveries\/([0-9a-f-]+)(?:\/(bundle)|\/files\/(.+))?$/.exec(rest)
    if (dl && m === "GET") {
      const d = deliveryById(wp, dl[1]!); if (!d) return fail(404, "交付不存在")
      if (!dl[2] && !dl[3]) return json(d)
      if (dl[3]) {
        let full: string
        try { full = snapshotFile(wp, d, decodeURIComponent(dl[3])) } catch (e) { return fail(404, (e as Error).message) }
        const inline = url.searchParams.has("inline") && /\.(png|jpe?g|svg)$/i.test(full)
        return new Response(Bun.file(full), { headers: { "x-content-type-options": "nosniff", "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(full))}` } })
      }
      // 复现包：冻结的交付文件 + 清单（输入哈希、环境版本、复现结果）+ 说明
      const total = d.files.reduce((n, f) => n + f.size, 0)
      if (total > 300 * 1024 * 1024) return fail(413, "交付文件总大小超过 300MB，无法打包下载；请逐个下载")
      const enc = new TextEncoder(); const entries: Record<string, Uint8Array> = {}
      for (const f of d.files) entries["files/" + f.path] = new Uint8Array(await Bun.file(snapshotFile(wp, d, f.path)).arrayBuffer())
      const manifest = { deliveryId: d.id, title: d.title, summary: d.summary, createdAt: new Date(d.createdAt).toISOString(), verification: d.verification,
        files: d.files, entrypoint: d.entrypoint ?? null, reproduction: d.reproduction, inputs: d.inputs, environment: d.environment }
      entries["manifest.json"] = enc.encode(JSON.stringify(manifest, null, 2))
      entries["README.md"] = enc.encode(reproReadme(d))
      return new Response(zipSync(entries, { level: 6 }), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("复现包-" + d.id.slice(0, 8) + ".zip")}` } })
    }
    if (rest === "/files" && m === "GET") {
      const inputs = walk(wp.inputs).map((f) => {
        if (needsConfirmation(f.path)) ensureProfile(wp, f.path, (p) => w.profileInput(p), () => w.filesChanged())
        const read = readState(wp, f.path); return read ? { ...f, read } : f
      })
      return json({ inputs, outputs: walk(wp.outputs) } satisfies WorkspaceFiles)
    }
    const dictionary = /^\/files\/inputs\/([^/]+)\/dictionary$/.exec(rest)
    if (dictionary) {
      if (m !== "GET" && m !== "PUT") return fail(405, "不支持的操作")
      const invalid = () => new DataDictionaryError("dictionary_invalid"), conflict = () => new DataDictionaryError("dictionary_conflict")
      try {
        let name: string
        try { name = decodeURIComponent(dictionary[1]!); if (safeUploadName(name) !== name) throw invalid() } catch { throw invalid() }
        let body: any
        if (m === "GET") { if ([...url.searchParams.keys()].some(k => k !== "jobId")) throw invalid() }
        else {
          if ([...url.searchParams.keys()].length) throw invalid()
          try {
            const raw = Buffer.alloc(MAX_DICTIONARY_FILE_BYTES); let size = 0
            if (req.body) for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) { if (size + chunk.byteLength > raw.length) throw new DataDictionaryError("dictionary_limit"); raw.set(chunk, size); size += chunk.byteLength }
            body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, size)))
          } catch (error) { if (error instanceof DataDictionaryError) throw error; throw invalid() }
          const fields = ["expectedBinding", "expectedRevision", "changes", ...(Object.hasOwn(body ?? {}, "relations") ? ["relations"] : [])]
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== fields.length || fields.some(k => !Object.hasOwn(body, k)) || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || !Array.isArray(body.changes) || body.relations !== undefined && !Array.isArray(body.relations)) throw invalid()
          body.expectedBinding = dictionaryBinding(body.expectedBinding)
          if (body.relations?.length > MAX_DICTIONARY_RELATIONS) throw new DataDictionaryError("dictionary_limit")
        }
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        // 请求内只复核元数据是否变化；内容权威由DataProfileManager的实际读取绑定给出。
        const observed = new Map<string, string>()
        const stamp = (input: string) => JSON.stringify([path.join(wp.inputs, input), specPath(wp, input), path.join(wp.inputs, ".ks-meta", input + ".profile.json")].map(file => {
          try { const v = lstatSync(file, { bigint: true }); return [v.dev, v.ino, v.size, v.mode, v.mtimeNs, v.ctimeNs].map(String).join(":") }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw new DataDictionaryError("dictionary_unavailable") }
        }))
        const owned = async (input: string, query = new URLSearchParams()) => {
          const before = m === "PUT" ? stamp(input) : ""
          const profile = await dataProfiles.get(id, wp, input, query, (file, output) => w.profileDataInput(file, output))
          if (m === "PUT" && before !== stamp(input)) throw conflict()
          if (m === "PUT" && profile.status === "ready") observed.set(input, before)
          return profile
        }
        const profile = await owned(name, m === "GET" ? url.searchParams : undefined)
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        const response = { schema: "killstata_data_dictionary_response" as const, version: 1 as const, workspaceId: id, inputName: name, jobId: profile.jobId }
        if (profile.status !== "ready") {
          if (m === "PUT") return json({ error: profile.status === "pending" ? "数据画像尚未就绪，请稍后刷新。" : profile.message, code: profile.status === "pending" ? "dictionary_not_ready" : profile.code }, 409)
          return json(profile.status === "pending" ? { ...response, status: "pending" } satisfies DataDictionaryResponse : { ...response, status: "failed", code: profile.code, message: profile.message } satisfies DataDictionaryResponse, profile.status === "pending" ? 202 : 200)
        }
        const binding = dictionaryBindingOf(profile)
        if (m === "GET") return json({ ...response, status: "ready", binding, dictionary: readDictionary(wp, binding) } satisfies DataDictionaryResponse)
        if (JSON.stringify(body.expectedBinding) !== JSON.stringify(binding)) throw conflict()
        // 只复核本次显式提交的关系；省略时保留带原binding的历史声明，不重新确认。
        for (const relation of (body.relations ?? []) as DataDictionaryRelation[]) {
          const fields = ["other", "columns", "otherColumns", "meaning", "note"]
          if (!relation || typeof relation !== "object" || Array.isArray(relation) || Object.keys(relation).length !== fields.length || fields.some(k => !Object.hasOwn(relation, k))) throw invalid()
          const other = dictionaryBinding(relation.other)
          if (other.workspaceId !== id) throw conflict()
          if (other.inputName === name) throw invalid()
          if (safeUploadName(other.inputName) !== other.inputName) throw invalid()
          const actual = await owned(other.inputName)
          if (actual.status !== "ready") return json({ error: actual.status === "pending" ? "关系所指数据的画像尚未就绪，请稍后刷新。" : actual.message, code: actual.status === "pending" ? "dictionary_not_ready" : actual.code }, 409)
          if (JSON.stringify(other) !== JSON.stringify(dictionaryBindingOf(actual))) throw conflict()
        }
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        if ([...observed].some(([input, previous]) => stamp(input) !== previous)) throw conflict()
        const saved = updateDictionary(wp, binding, body.expectedRevision, body.changes, body.relations)
        w.dictionaryChanged({ inputName: name, revision: saved.revision, digest: saved.digest })
        return json({ ...response, status: "ready", binding, dictionary: saved } satisfies DataDictionaryResponse)
      } catch (error) {
        if (!workspaceExists(id)) return fail(404, "工作区不存在")
        if (error instanceof DataProfileRequestError) { if (m === "PUT" && error.status === 404) return json({ error: "数据来源已变化，请刷新后保存。", code: "dictionary_conflict" }, 409); return json({ error: error.message, code: error.code }, error.status) }
        const failure = error instanceof DataDictionaryError ? error : new DataDictionaryError("dictionary_unavailable")
        return json({ error: failure.message, code: failure.code }, failure.code === "dictionary_invalid" ? 400 : failure.code === "dictionary_limit" ? 413 : failure.code === "dictionary_unavailable" ? 503 : 409)
      }
    }
    const dp = /^\/files\/inputs\/([^/]+)\/data-profile$/.exec(rest)
    if (dp) {
      if (m !== "GET") return fail(405, "不支持的操作")
      let name: string
      try { name = decodeURIComponent(dp[1]!) } catch { return json({ error: "文件名无效。", code: "invalid_request" }, 400) }
      try {
        const profile = await dataProfiles.get(id, wp, name, url.searchParams, (file, output) => w.profileDataInput(file, output))
        return json(profile, profile.status === "pending" ? 202 : 200)
      } catch (error) { if (error instanceof DataProfileRequestError) return json({ error: error.message, code: error.code }, error.status); throw error }
    }
    const rd = /^\/files\/inputs\/([^/]+)\/(profile|read-spec)$/.exec(rest)
    if (rd) {
      let name: string
      try { name = safeUploadName(decodeURIComponent(rd[1]!)) } catch (e) { return fail(400, (e as Error).message) }
      if (!existsSync(path.join(wp.inputs, name)) || !needsConfirmation(name)) return fail(404, "不是需要确认读取方式的输入文件")
      if (rd[2] === "profile" && m === "GET") {
        const prof = readProfile(wp, name); if (!prof) return fail(404, "读取说明还在生成")
        return json({ profile: prof, spec: readSpec(wp, name) ?? null, state: readState(wp, name) })
      }
      if (rd[2] === "read-spec" && m === "PUT") {
        if (w.hasActive()) return json({ error: "有研究正在运行，结束后再修改读取方式", code: "turn_in_progress" }, 409)
        try { const spec = saveSpec(wp, name, await req.json()); dataProfiles.invalidate(id, name); w.filesChanged(); return json({ spec, state: readState(wp, name) }) }
        catch (e) { if (e instanceof SpecError) return fail(400, e.message); throw e }
      }
      return fail(405, "不支持的操作")
    }
    // 把本机的数据文件复制进输入目录（原文件不动；每个文件各自成败）
    if (rest === "/import" && m === "POST") {
      const body = (await req.json().catch(() => ({}))) as any
      const paths: unknown = body.paths
      if (!Array.isArray(paths) || !paths.length || paths.length > 50 || paths.some((x) => typeof x !== "string")) return fail(400, "paths 需要 1 到 50 个文件路径")
      const limit = Number(process.env.KILLSTATA_MAX_UPLOAD ?? MAX_UPLOAD)
      const imported: { path: string; size: number }[] = [], failed: { path: string; error: string }[] = []
      for (const src of paths as string[]) {
        try {
          const name = await copyIntoInputs(wp.inputs, src, { limit })
          if (needsConfirmation(name)) ensureProfile(wp, name, (pr) => w.profileInput(pr), () => w.filesChanged())
          imported.push({ path: name, size: statSync(path.join(wp.inputs, name)).size })
        } catch (e) { failed.push({ path: src, error: e instanceof LocalFileError ? e.message : "导入失败" }) }
      }
      if (imported.length) w.filesChanged()
      return json({ imported, failed })
    }
    if (rest === "/files/inputs" && m === "POST") {
      let name: string
      try { name = safeUploadName(url.searchParams.get("name") ?? "") } catch (e) { return fail(400, (e as Error).message) }
      const target = path.join(wp.inputs, name)
      if (existsSync(target)) return fail(409, "同名文件已存在；原始数据不可覆盖")
      if (!req.body) return fail(400, "没有文件内容")
      const declared = Number(req.headers.get("content-length") ?? NaN)
      const limit = Number(process.env.KILLSTATA_MAX_UPLOAD ?? MAX_UPLOAD)
      if (Number.isFinite(declared) && declared > limit) return fail(413, `文件超过上限 ${limit} 字节`)
      // 流式写入临时文件，校验实际大小后再原子改名；任何失败都不留下半个文件。
      const tmp = path.join(wp.inputs, `.upload-${randomBytes(6).toString("hex")}.tmp`)
      const out = Bun.file(tmp).writer(); let written = 0
      try {
        for await (const chunk of req.body as any as AsyncIterable<Uint8Array>) {
          written += chunk.byteLength
          if (written > limit) throw new UploadError(413, `文件超过上限 ${limit} 字节`)
          out.write(chunk)
        }
        await out.end()
        if (Number.isFinite(declared) && declared !== written) throw new UploadError(400, `上传不完整：声明 ${declared} 字节，实际收到 ${written} 字节`)
        if (existsSync(target)) throw new UploadError(409, "同名文件已存在；原始数据不可覆盖")
        renameSync(tmp, target); chmodSync(target, 0o444)
        if (needsConfirmation(name)) ensureProfile(wp, name, (p) => w.profileInput(p), () => w.filesChanged())
        return json({ path: name, size: written, read: readState(wp, name) }, 201)
      } catch (e) {
        try { await out.end() } catch {}
        try { unlinkSync(tmp) } catch {}
        if (e instanceof UploadError) return fail(e.status, e.message)
        return fail(400, "上传中断：" + redact((e as Error).message))
      }
    }
    if (rest.startsWith("/files/outputs/") && m === "DELETE") {
      let full: string
      try { full = resolveOutput(wp, decodeURIComponent(rest.slice("/files/outputs/".length))) } catch (e) { return fail(404, (e as Error).message) }
      trashFile(wp, full); return json({ ok: true })
    }
    if (rest.startsWith("/files/inputs/") && m === "DELETE") {
      let name: string
      try { name = safeUploadName(decodeURIComponent(rest.slice("/files/inputs/".length))) } catch (e) { return fail(400, (e as Error).message) }
      const full = path.join(wp.inputs, name)
      if (!existsSync(full) || lstatSync(full).isSymbolicLink() || !lstatSync(full).isFile()) return fail(404, "文件不存在")
      trashFile(wp, full); removeReadMeta(wp, name); dataProfiles.invalidate(id, name); w.filesChanged(); return json({ ok: true })
    }
    if (rest.startsWith("/files/outputs/") && m === "GET") {
      let full: string
      try { full = resolveOutput(wp, decodeURIComponent(rest.slice("/files/outputs/".length))) } catch (e) { return fail(404, (e as Error).message) }
      const inline = url.searchParams.has("inline") && /\.(png|jpe?g)$/i.test(full)
      return new Response(Bun.file(full), { headers: { "x-content-type-options": "nosniff",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(full))}` } })
    }
    return fail(404, "not found")
  }

  const staticFile = async (url: URL) => {
    const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1))
    const root = path.resolve(paths.webDist); const full = path.resolve(root, rel)
    const file = full.startsWith(root + path.sep) && existsSync(full) && statSync(full).isFile() ? full : path.join(root, "index.html")
    if (!existsSync(file)) return new Response("Web 尚未构建：bun run build:web", { status: 503 })
    return new Response(Bun.file(file), { headers: { "x-content-type-options": "nosniff", "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'" } })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1", port: opts.port ?? 3090, idleTimeout: 0, maxRequestBodySize: MAX_UPLOAD,
    async fetch(req, srv) {
      const url = new URL(req.url); const authority = `127.0.0.1:${srv.port}`
      if (req.headers.get("host") !== authority) return fail(403, "Host 无效")
      const addr = srv.requestIP(req)?.address
      if (addr && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(addr)) return fail(403, "只接受本机访问")
      const origin = req.headers.get("origin")
      if (origin ? origin !== `http://${authority}` : req.method !== "GET") return fail(403, "Origin 无效")
      if (url.pathname === "/" && url.searchParams.has("token")) {
        if (launchTokenUsed || !same(url.searchParams.get("token")!, launchToken)) return fail(401, "启动链接无效")
        launchTokenUsed = true
        return new Response(null, { status: 302, headers: { location: "/", "set-cookie": `ks_session=${session}; HttpOnly; SameSite=Strict; Path=/` } })
      }
      if (!authed(req)) return url.pathname.startsWith("/api/") ? fail(401, "未认证") : new Response("请使用启动链接打开", { status: 401 })
      if (!url.pathname.startsWith("/api/")) return staticFile(url)
      try { return await api(req, url) }
      catch (e) { return fail(500, redact((e as Error).message)) }
    },
  })
  return {
    /** 测试/运维：强制断开所有事件流；resync=true 时让重连的客户端收到 resync。 */
    dropEventStreams(opts: { resync?: boolean } = {}) { if (opts.resync) for (const w of workers.values()) w.forceResync(); for (const d of [...streams]) d() },
    workers, server, launchUrl: `http://127.0.0.1:${server.port}/?token=${launchToken}`, session, adapter,
    stop() { for (const w of workers.values()) w.stop(); server.stop(true); adapter.stop(true) },
  }
}
