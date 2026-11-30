// Host/Origin/session先由Gateway校验；此处只接受固定目标的操作，不接自报能力事实。
import type { CapabilityProbeView } from "../../../packages/contract/src"
type Service = { read(): Promise<CapabilityProbeView>; start(raw: unknown): Promise<CapabilityProbeView>; cancel(raw: unknown): Promise<CapabilityProbeView> }
const base = "/api/settings/capabilities", hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const fields = (v: any, names: string[]) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v, k))
const failure = (status: number, error: string, code = "capability_invalid") => Response.json({ error, code }, { status })
export async function handleCapabilityHTTP(request: Request, url: URL, service: Service, experiment = false): Promise<Response | null> {
  if (![base, base + "/check", base + "/cancel"].includes(url.pathname)) return null
  if (url.search) return failure(400, "能力自检不接受目标查询参数。")
  const method = url.pathname === base ? "GET" : "POST"
  if (request.method !== method) return new Response(null, { status: 405, headers: { allow: method } })
  if (experiment && method === "POST") return failure(403, "当前评测批次未授权额外能力探针。")
  try {
    if (method === "GET") return Response.json(await service.read())
    const raw = await request.text(); if (Buffer.byteLength(raw) > 8192) return failure(400, "能力自检请求过大。")
    let body: any; try { body = JSON.parse(raw) } catch { return failure(400, "能力自检请求必须是有效JSON。") }
    if (url.pathname.endsWith("/check")) {
      if (!fields(body, ["bindingId", "expectedRevision"]) || !hash(body.bindingId) || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) return failure(400, "自检只接受当前目标及原记录版本。")
      return Response.json(await service.start(body), { status: 202 })
    }
    if (!fields(body, ["bindingId", "runId"]) || !hash(body.bindingId) || typeof body.runId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.runId)) return failure(400, "取消只接受当前目标及自检ID。")
    return Response.json(await service.cancel(body), { status: 202 })
  } catch (e: any) {
    const status = e?.code === "capability_conflict" ? 409 : e?.code === "capability_invalid" ? 400 : 503
    return failure(status, status === 409 ? "目标或记录已变化，请刷新后再试。" : status === 400 ? "能力自检参数无效。" : "能力自检暂不可用。", status === 503 ? "capability_unavailable" : e.code)
  }
}
