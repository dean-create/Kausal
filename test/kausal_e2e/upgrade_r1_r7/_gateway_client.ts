import { openWorkspaceSse } from "./_sandbox"
import type { OpaqueGateway } from "./_sandbox"

export type WorkspaceSseHandle = Awaited<ReturnType<typeof openWorkspaceSse>>

export type RawHttpResult<T = any> = {
  status: number
  headers: Headers
  text: string
  json: T | null
}

export async function assertStatus(
  res: Response,
  expected: number | number[],
  context?: string,
): Promise<void> {
  const allowed = Array.isArray(expected) ? expected : [expected]
  if (allowed.includes(res.status)) return
  const body = await res.clone().text().catch(() => "")
  const label = context ? `[${context}] ` : ""
  throw new Error(
    `${label}Expected HTTP status ${allowed.join(" or ")}, got ${res.status} (${res.url}): ${body}`,
  )
}

export async function rawRequest<T = any>(
  gw: OpaqueGateway,
  apiPath: string,
  init: RequestInit = {},
): Promise<RawHttpResult<T>> {
  const res = await gw.authedFetch(apiPath, init)
  const text = await res.text()
  let json: T | null = null
  if (text) {
    try {
      json = JSON.parse(text) as T
    } catch {
      json = null
    }
  }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
  }
}

async function fetchJsonChecked<T = any>(
  gw: OpaqueGateway,
  apiPath: string,
  init: RequestInit = {},
  expectedStatus: number | number[] = 200,
  context?: string,
): Promise<T> {
  const res = await gw.authedFetch(apiPath, init)
  await assertStatus(res, expectedStatus, context ?? apiPath)
  return (await res.json()) as T
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }
}

export async function createWorkspaceAndWaitReady(
  gw: OpaqueGateway,
  name: string,
  opts: { timeoutMs?: number } = {},
): Promise<{
  workspace: { id: string; name: string; [k: string]: any }
  sse: WorkspaceSseHandle
  abort: AbortController
  close: () => Promise<void>
}> {
  const workspace = await fetchJsonChecked<{ id: string; name: string; [k: string]: any }>(
    gw,
    "/api/workspaces",
    jsonInit("POST", { name }),
    201,
    "createWorkspace",
  )
  const cookie = await gw.authenticate()
  const abort = new AbortController()
  const sse = await openWorkspaceSse(gw.origin, cookie, workspace.id, abort.signal)
  await sse.waitFor(
    (ev) => ev?.type === "worker.status" && ev?.status === "ready",
    0,
    opts.timeoutMs ?? 30_000,
  )
  return {
    workspace,
    sse,
    abort,
    async close() {
      abort.abort()
      await Promise.allSettled([sse.pump])
    },
  }
}

export async function uploadInputFile(
  gw: OpaqueGateway,
  wsId: string,
  filename: string,
  content: Uint8Array | Buffer | string,
): Promise<any> {
  const body =
    typeof content === "string"
      ? new TextEncoder().encode(content)
      : Uint8Array.from(content)
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/files/inputs?name=${encodeURIComponent(filename)}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.byteLength),
      },
      body,
    },
    [200, 201],
    `uploadInputFile(${filename})`,
  )
}

export async function getWorkspaceFiles(
  gw: OpaqueGateway,
  wsId: string,
): Promise<{ inputs: any[]; outputs: any[] }> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/files`,
    { method: "GET" },
    200,
    "getWorkspaceFiles",
  )
}

export async function getInputPreview(
  gw: OpaqueGateway,
  wsId: string,
  params: {
    path: string
    encoding?: string
    labels?: "raw" | "labels"
    sheet?: string
    limit?: number
    offset?: number
  },
): Promise<any> {
  const qs = new URLSearchParams()
  qs.set("path", params.path)
  if (params.encoding !== undefined) qs.set("encoding", params.encoding)
  if (params.labels !== undefined) qs.set("labels", params.labels)
  if (params.sheet !== undefined) qs.set("sheet", params.sheet)
  if (params.limit !== undefined) qs.set("limit", String(params.limit))
  if (params.offset !== undefined) qs.set("offset", String(params.offset))
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/inputs/preview?${qs.toString()}`,
    { method: "GET" },
    200,
    `getInputPreview(${params.path})`,
  )
}

export async function waitForExcelReadProfile(
  gw: OpaqueGateway,
  wsId: string,
  filename: string,
  timeoutMs = 30_000,
): Promise<any> {
  const endpoint = `/api/workspaces/${wsId}/files/inputs/${encodeURIComponent(filename)}/profile`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await gw.authedFetch(endpoint)
    if (res.status === 200) {
      return await res.json()
    }
    if (res.status !== 404) {
      await assertStatus(res, 200, `waitForExcelReadProfile(${filename})`)
    }
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for Excel read profile: ${filename}`)
}

export async function confirmInputRead(
  gw: OpaqueGateway,
  wsId: string,
  body: {
    path: string
    sheet?: string
    headerRow?: number
    encoding?: string
    useValueLabels?: boolean
    [k: string]: unknown
  },
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/inputs/read`,
    jsonInit("POST", body),
    [200, 201],
    `confirmInputRead(${body.path})`,
  )
}

export async function getDataProfile(
  gw: OpaqueGateway,
  wsId: string,
  filename: string,
  opts: { pollUntilReady?: boolean; timeoutMs?: number } = {},
): Promise<any> {
  const endpoint = `/api/workspaces/${wsId}/files/inputs/${encodeURIComponent(filename)}/data-profile`
  if (!opts.pollUntilReady) {
    return fetchJsonChecked(gw, endpoint, { method: "GET" }, [200, 202], "getDataProfile")
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000)
  while (Date.now() < deadline) {
    const res = await gw.authedFetch(endpoint)
    await assertStatus(res, [200, 202], `getDataProfile(${filename})`)
    const data = (await res.json()) as { status?: string; [k: string]: any }
    if (data.status !== "pending") return data
    await Bun.sleep(100)
  }
  throw new Error(`Timed out polling data-profile for ${filename}`)
}

export async function getDataDictionary(
  gw: OpaqueGateway,
  wsId: string,
  filename: string,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/files/inputs/${encodeURIComponent(filename)}/dictionary`,
    { method: "GET" },
    [200, 202],
    `getDataDictionary(${filename})`,
  )
}

export async function getReferenceAnchors(
  gw: OpaqueGateway,
  wsId: string,
  query: Record<string, string> = {},
): Promise<any> {
  const qs = new URLSearchParams(query)
  const suffix = qs.size > 0 ? `?${qs.toString()}` : ""
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/references/anchors${suffix}`,
    { method: "GET" },
    200,
    "getReferenceAnchors",
  )
}

export async function createThreadAndSpec(
  gw: OpaqueGateway,
  wsId: string,
  opts: {
    profile?: "free" | "managed"
    spec?: Record<string, unknown>
  } = {},
): Promise<{ threadId: string; profile: "free" | "managed"; spec?: Record<string, unknown> }> {
  const payload = opts.profile ? { profile: opts.profile } : {}
  const created = await fetchJsonChecked<{ id: string; profile?: "free" | "managed" }>(
    gw,
    `/api/workspaces/${wsId}/threads`,
    jsonInit("POST", payload),
    201,
    "createThread",
  )
  return {
    threadId: created.id,
    profile: created.profile ?? opts.profile ?? "free",
    spec: opts.spec,
  }
}

export async function replyInteraction(
  gw: OpaqueGateway,
  wsId: string,
  interactionId: string,
  reply: Record<string, unknown>,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/interactions/${interactionId}`,
    jsonInit("POST", reply),
    200,
    `replyInteraction(${interactionId})`,
  )
}

export async function runMockedTurnWithSpec(
  gw: OpaqueGateway,
  sse: WorkspaceSseHandle,
  wsId: string,
  threadId: string,
  prompt: string,
  opts: {
    mode?: "default" | "plan"
    images?: string[]
    spec?: Record<string, unknown>
    onInteraction?: (interaction: any) => Record<string, unknown> | Promise<Record<string, unknown>>
    timeoutMs?: number
  } = {},
): Promise<{
  turnId: string
  status: string
  error?: string
  events: any[]
  state: any
}> {
  const eventStart = sse.events.length
  const started = await fetchJsonChecked<{ turnId: string }>(
    gw,
    `/api/workspaces/${wsId}/threads/${threadId}/turns`,
    jsonInit("POST", {
      text: prompt,
      mode: opts.mode ?? "default",
      ...(opts.images ? { images: opts.images } : {}),
    }),
    202,
    "startTurn",
  )
  const turnId = started.turnId
  const handledInteractions = new Set<string>()
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000)

  while (Date.now() < deadline) {
    const slice = sse.events.slice(eventStart)
    for (const ev of slice) {
      if (
        ev?.type === "interaction.requested" &&
        ev.interaction?.threadId === threadId &&
        typeof ev.interaction?.id === "string" &&
        !handledInteractions.has(ev.interaction.id)
      ) {
        handledInteractions.add(ev.interaction.id)
        const replyBody = opts.onInteraction
          ? await opts.onInteraction(ev.interaction)
          : {
              approved: true,
              ...(opts.spec ? { spec: opts.spec } : {}),
            }
        await replyInteraction(gw, wsId, ev.interaction.id, replyBody)
      }
      if (
        ev?.type === "turn.completed" &&
        ev.threadId === threadId &&
        ev.turnId === turnId
      ) {
        const state = await getDynamicHarnessState(gw, wsId, threadId)
        return {
          turnId,
          status: String(ev.status ?? "completed"),
          error: ev.error,
          events: sse.events.slice(eventStart),
          state,
        }
      }
    }
    await Bun.sleep(50)
  }

  const seenTypes = sse.events.slice(eventStart).map((e) => e?.type)
  throw new Error(
    `Timed out waiting for turn ${turnId} completion on thread ${threadId}. Seen events: ${JSON.stringify(seenTypes)}`,
  )
}

export async function getDeliveries(
  gw: OpaqueGateway,
  wsId: string,
): Promise<any[]> {
  const state = await getDynamicHarnessState(gw, wsId)
  return Array.isArray(state.deliveries) ? state.deliveries : []
}

export async function getDelivery(
  gw: OpaqueGateway,
  wsId: string,
  deliveryId: string,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/deliveries/${deliveryId}`,
    { method: "GET" },
    200,
    `getDelivery(${deliveryId})`,
  )
}

export async function triggerL3MonteCarlo(
  gw: OpaqueGateway,
  wsId: string,
  deliveryId: string,
  body: Record<string, unknown> = {},
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/deliveries/${deliveryId}/monte-carlo`,
    jsonInit("POST", body),
    [200, 201, 202],
    `triggerL3MonteCarlo(${deliveryId})`,
  )
}

export async function createReport(
  gw: OpaqueGateway,
  wsId: string,
  deliveryId: string,
  body: Record<string, unknown>,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/deliveries/${deliveryId}/reports`,
    jsonInit("POST", body),
    201,
    `createReport(${deliveryId})`,
  )
}

export async function getEvidenceMatrix(
  gw: OpaqueGateway,
  wsId: string,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/evidence-matrix`,
    { method: "GET" },
    200,
    "getEvidenceMatrix",
  )
}

export async function putEvidenceMatrix(
  gw: OpaqueGateway,
  wsId: string,
  body: Record<string, unknown>,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/evidence-matrix`,
    jsonInit("PUT", body),
    200,
    "putEvidenceMatrix",
  )
}

export async function exportEvidenceMatrix(
  gw: OpaqueGateway,
  wsId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const res = await gw.authedFetch(
    `/api/workspaces/${wsId}/evidence-matrix/export`,
    jsonInit("POST", body),
  )
  await assertStatus(res, [200, 201], "exportEvidenceMatrix")
  return res
}

export async function forkThread(
  gw: OpaqueGateway,
  wsId: string,
  threadId: string,
  body: { lastTurnId?: string | null; editPrompt?: string; [k: string]: unknown } = {},
): Promise<{ id: string; [k: string]: any }> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/threads/${threadId}/fork`,
    jsonInit("POST", body),
    201,
    `forkThread(${threadId})`,
  )
}

export async function searchWorkspaces(
  gw: OpaqueGateway,
  q: string,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    `/api/workspaces/search?q=${encodeURIComponent(q)}`,
    { method: "GET" },
    200,
    `searchWorkspaces(${q})`,
  )
}

export async function getStructuredPreview(
  gw: OpaqueGateway,
  wsId: string,
  params: {
    path: string
    scope?: "files" | "inputs"
    sheet?: string
    [k: string]: string | undefined
  },
): Promise<any> {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, v)
  }
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/preview/structured?${qs.toString()}`,
    { method: "GET" },
    200,
    `getStructuredPreview(${params.path})`,
  )
}

export async function getSettings(gw: OpaqueGateway): Promise<any> {
  return fetchJsonChecked(gw, "/api/settings", { method: "GET" }, 200, "getSettings")
}

export async function updateSettings(
  gw: OpaqueGateway,
  body: Record<string, unknown>,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    "/api/settings",
    jsonInit("PUT", body),
    200,
    "updateSettings",
  )
}

export async function setProviderCredential(
  gw: OpaqueGateway,
  providerId: string,
  apiKey: string,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    "/api/settings/credentials",
    jsonInit("PUT", { provider: providerId, apiKey }),
    200,
    `setProviderCredential(${providerId})`,
  )
}

export async function getDynamicHarnessState(
  gw: OpaqueGateway,
  wsId: string,
  threadId?: string,
): Promise<any> {
  const qs = threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""
  return fetchJsonChecked(
    gw,
    `/api/workspaces/${wsId}/state${qs}`,
    { method: "GET" },
    200,
    "getDynamicHarnessState",
  )
}

export async function scaffoldRecipe(
  gw: OpaqueGateway,
  wsId: string,
  body: Record<string, unknown>,
  endpoint = `/api/workspaces/${wsId}/method-packages/scaffold`,
): Promise<any> {
  return fetchJsonChecked(
    gw,
    endpoint,
    jsonInit("POST", body),
    [200, 201],
    "scaffoldRecipe",
  )
}

export async function applyRecipe(
  gw: OpaqueGateway,
  wsId: string,
  body: Record<string, unknown>,
  endpoint = `/api/workspaces/${wsId}/method-packages/selection`,
  method: "PUT" | "POST" = "PUT",
): Promise<any> {
  return fetchJsonChecked(
    gw,
    endpoint,
    jsonInit(method, body),
    [200, 201],
    "applyRecipe",
  )
}
