import { actOnDecisionReference, DecisionReferenceError, listDecisionReferences } from "./decision-references"
import { InteractionBodyError, readInteractionBody } from "./interaction-body"
import type { WorkspacePaths } from "./workspaces"

export async function handleDecisionReferenceHTTP(request: Request, url: URL, rest: string, workspace: WorkspacePaths): Promise<Response | null> {
  if (rest !== "/decision-references") return null
  const headers = { "cache-control": "no-store" }
  if (request.method !== "GET" && request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, allow: "GET, POST" } })
  try {
    if (url.searchParams.size) throw new DecisionReferenceError("invalid")
    if (request.signal.aborted) throw new DecisionReferenceError("conflict")
    if (request.method === "GET") return Response.json(listDecisionReferences(workspace), { headers })
    const body = await readInteractionBody(request)
    if (request.signal.aborted) throw new DecisionReferenceError("conflict")
    return Response.json(actOnDecisionReference(workspace, body), { headers })
  } catch (error) {
    if (error instanceof InteractionBodyError) return Response.json({ error: error.message, code: "decision_reference_invalid" }, { status: error.status, headers })
    const failure = error instanceof DecisionReferenceError ? error : new DecisionReferenceError("unavailable")
    return Response.json({ error: failure.message, code: `decision_reference_${failure.reason}` }, { status: failure.status, headers })
  }
}
