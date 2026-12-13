// 规格曲线 HTTP 路由模块：处理 POST /api/workspaces/:id/spec-curve 与 GET /api/workspaces/:id/spec-curve/latest。
import path from "node:path"
import { readLatestSpecCurve, runSpecCurve, SpecCurveError } from "../spec-curve-service"
import type { WorkspacePaths } from "../workspaces"
import { BoundedJsonError, readBoundedJson } from "./context"

const MAX_BODY_BYTES = 64 * 1024

async function readJsonBody(req: Request): Promise<unknown> {
  if (!req.body) throw new SpecCurveError("spec_curve_invalid", "请求体不能为空。")
  const declared = Number(req.headers.get("content-length") ?? NaN)
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new BoundedJsonError(413, "规格曲线请求体超过 64 KiB 限制。")
  }
  return await readBoundedJson(req, MAX_BODY_BYTES)
}

export async function handleSpecCurveRoute(req: Request, url: URL, wp: WorkspacePaths): Promise<Response | null> {
  const runMatch = /^\/api\/workspaces\/([^/]+)\/spec-curve$/.exec(url.pathname)
  const latestMatch = /^\/api\/workspaces\/([^/]+)\/spec-curve\/latest$/.exec(url.pathname)
  if (!runMatch && !latestMatch) return null

  const wsId = (runMatch ?? latestMatch)![1]!
  if (wsId !== path.basename(wp.root)) {
    return Response.json({ error: "工作区 ID 不匹配。", code: "spec_curve_invalid" }, { status: 400 })
  }

  if (latestMatch) {
    if (req.method !== "GET") {
      return Response.json({ error: "不支持的请求方法。" }, { status: 405, headers: { allow: "GET" } })
    }
    const latest = readLatestSpecCurve(wp)
    if (!latest) {
      return Response.json({ error: "尚未生成规格曲线结果。", code: "spec_curve_not_found" }, { status: 404 })
    }
    return Response.json(latest, { headers: { "cache-control": "no-store" } })
  }

  if (req.method !== "POST") {
    return Response.json({ error: "不支持的请求方法。" }, { status: 405, headers: { allow: "POST" } })
  }
  try {
    const body = await readJsonBody(req)
    const result = await runSpecCurve(wp, body)
    return Response.json(result, { headers: { "cache-control": "no-store" } })
  } catch (err) {
    if (err instanceof BoundedJsonError) {
      const msg = err.status === 413 ? "规格曲线请求体超过 64 KiB 限制。" : err.message
      return Response.json({ error: msg, code: "spec_curve_invalid" }, { status: err.status })
    }
    if (err instanceof SpecCurveError) {
      return Response.json({ error: err.message, code: err.code }, { status: err.status })
    }
    return Response.json({ error: "规格曲线执行失败。", code: "spec_curve_failed" }, { status: 500 })
  }
}
