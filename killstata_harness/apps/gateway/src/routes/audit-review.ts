// 顶刊数据编辑预审与离线审稿人核验页 HTTP 路由模块。
import path from "node:path"
import { AUDIT_UUID_RE, AuditReviewError, buildDataEditorAudit } from "../data-editor-audit"
import { buildVerifiableReviewHtml, REVIEW_HTML_CSP } from "../verifiable-review-html"
import type { WorkspacePaths } from "../workspaces"

export async function handleAuditReviewRoute(req: Request, url: URL, wp: WorkspacePaths): Promise<Response | null> {
  const auditMatch = /^\/api\/workspaces\/([^/]+)\/deliveries\/([^/]+)\/data-editor-audit$/.exec(url.pathname)
  const reviewMatch = /^\/api\/workspaces\/([^/]+)\/deliveries\/([^/]+)\/review\.html$/.exec(url.pathname)
  if (!auditMatch && !reviewMatch) return null

  const match = (auditMatch ?? reviewMatch)!
  const wsId = match[1]!
  const deliveryId = match[2]!

  if (req.method !== "GET") {
    return Response.json({ error: "不支持的请求方法。" }, { status: 405, headers: { allow: "GET" } })
  }
  if (wsId !== path.basename(wp.root)) {
    return Response.json({ error: "工作区 ID 不匹配。", code: "audit_invalid" }, { status: 400 })
  }
  if (!AUDIT_UUID_RE.test(deliveryId)) {
    return Response.json({ error: "deliveryId 格式无效。", code: "audit_invalid" }, { status: 400 })
  }

  try {
    if (auditMatch) {
      const report = buildDataEditorAudit(wp, deliveryId)
      return Response.json(report, { headers: { "cache-control": "no-store" } })
    }
    const html = buildVerifiableReviewHtml(wp, deliveryId)
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": REVIEW_HTML_CSP,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    })
  } catch (err) {
    if (err instanceof AuditReviewError) {
      return Response.json({ error: err.message, code: err.code }, { status: err.status })
    }
    return Response.json({ error: "核验报告生成失败。", code: "audit_io" }, { status: 500 })
  }
}
