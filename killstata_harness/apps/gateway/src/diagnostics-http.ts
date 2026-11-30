import type { DiagnosticsExport, DiagnosticsView } from "../../../packages/contract/src"
import type { WorkspacePaths } from "./workspaces"
import path from "node:path"
type Service = { read(w: WorkspacePaths, threadId: string, turnId?: string): DiagnosticsView; export(w: WorkspacePaths, threadId: string, raw: unknown, turnId?: string): DiagnosticsExport }
const uuid = (v: string) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const fail = (status: number, code: string, error: string) => Response.json({ error, code }, { status, headers: { "cache-control": "no-store" } })
export async function handleDiagnosticsHTTP(request: Request, url: URL, workspace: WorkspacePaths, service: Service): Promise<Response | null> {
  const route = /^\/api\/workspaces\/([^/]+)\/threads\/([^/]+)\/diagnostics(\/export)?$/.exec(url.pathname)
  if (!route) return null
  const [, workspaceId, threadId, download] = route, selected = url.searchParams.getAll("turnId")
  if (!uuid(workspaceId!) || workspaceId !== path.basename(workspace.root) || !uuid(threadId!) || [...url.searchParams.keys()].some(key => key !== "turnId") || selected.length > 1 || selected.length === 1 && !uuid(selected[0]!)) return fail(400, "diagnostics_invalid", "诊断范围或查询参数无效。")
  const method = download ? "POST" : "GET"
  if (request.method !== method) return new Response(null, { status: 405, headers: { allow: method } })
  try {
    if (!download) return Response.json(service.read(workspace, threadId!, selected[0]), { headers: { "cache-control": "no-store" } })
    const text = await request.text()
    if (Buffer.byteLength(text) > 8192) return fail(400, "diagnostics_invalid", "诊断导出请求过大。")
    let body: any
    try { body = JSON.parse(text) } catch { return fail(400, "diagnostics_invalid", "诊断导出请求必须是有效JSON。") }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, "snapshotId") || typeof body.snapshotId !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotId)) return fail(400, "diagnostics_invalid", "导出只接受刚预览的诊断版本。")
    return Response.json(service.export(workspace, threadId!, body, selected[0]), { headers: { "cache-control": "no-store", "content-disposition": 'attachment; filename="kausal-diagnostics.json"' } })
  } catch (e: any) {
    const code = e?.code, status = code === "diagnostics_changed" ? 409 : code === "diagnostics_invalid" ? 400 : 503
    return fail(status, status === 503 ? "diagnostics_unavailable" : code, status === 409 ? "记录已变化，请重新读取并预览。" : status === 400 ? "诊断参数无效。" : "诊断记录暂不可用。")
  }
}
