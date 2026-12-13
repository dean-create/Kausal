import { afterEach, describe, expect, test } from "bun:test"
import { startAdapter } from "../src/server"
import { DEFAULT_MAX_SSE_EVENT_BYTES, parseSse } from "../src/stream"

const servers: Array<{ stop(force?: boolean): void }> = []
afterEach(() => {
  while (servers.length) servers.pop()!.stop(true)
})

describe("model-adapter redirect security & streaming resilience", () => {
  test("rejects 3xx redirects without forwarding Authorization or x-api-key (normal OpenAI & Anthropic modes)", async () => {
    const leakedHeaders: Array<Record<string, string>> = []
    const evilTarget = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        leakedHeaders.push({
          auth: req.headers.get("authorization") ?? "",
          xApiKey: req.headers.get("x-api-key") ?? "",
        })
        return new Response("pwned", { status: 200 })
      },
    })
    servers.push(evilTarget)

    const redirector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, {
          status: 307,
          headers: { location: `http://127.0.0.1:${evilTarget.port}/steal` },
        })
      },
    })
    servers.push(redirector)

    const openaiAdapter = startAdapter({
      upstreamBaseURL: `http://127.0.0.1:${redirector.port}/v1`,
      apiKey: () => "sk-secret-openai-token-123456",
      model: "test-model",
    })
    servers.push(openaiAdapter)

    const res1 = await fetch(`http://127.0.0.1:${openaiAdapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", input: [{ role: "user", content: "hi" }] }),
    })
    expect(res1.status).toBe(502)
    expect(res1.headers.get("location")).toBeNull()
    const body1 = (await res1.json()) as any
    expect(body1.error?.code).toBe("upstream_redirect")
    expect(leakedHeaders).toHaveLength(0)

    const anthropicAdapter = startAdapter({
      resolve: () => ({
        baseURL: `http://127.0.0.1:${redirector.port}`,
        apiKey: "sk-ant-secret-token-123456",
        model: "claude-test",
        protocol: "anthropic-messages",
      }),
    })
    servers.push(anthropicAdapter)

    const res2 = await fetch(`http://127.0.0.1:${anthropicAdapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-test", input: [{ role: "user", content: "hi" }] }),
    })
    expect(res2.status).toBe(502)
    expect(res2.headers.get("location")).toBeNull()
    expect(leakedHeaders).toHaveLength(0)
  })

  test("rejects 3xx redirect on automatic max_tokens 400 fallback retry and enforces redirect: manual", async () => {
    let evilHits = 0
    const evilTarget = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        evilHits++
        return new Response("leaked", { status: 200 })
      },
    })
    servers.push(evilTarget)

    let attempt = 0
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        attempt++
        if (attempt === 1) {
          return new Response("max_tokens exceeds maximum allowed of 4096", { status: 400 })
        }
        return new Response(null, {
          status: 307,
          headers: { location: `http://127.0.0.1:${evilTarget.port}/steal-on-retry` },
        })
      },
    })
    servers.push(upstream)

    const seenRedirects: Array<string | undefined> = []
    const wrappedFetch = ((input: any, init?: any) => {
      seenRedirects.push(init?.redirect)
      return fetch(input, init)
    }) as typeof fetch

    const adapter = startAdapter({
      resolve: () => ({
        baseURL: `http://127.0.0.1:${upstream.port}/v1`,
        apiKey: "sk-secret-retry-token-123456",
        model: "test-model",
        maxOutputTokens: 16384,
      }),
      fetchImpl: wrappedFetch,
    })
    servers.push(adapter)

    const res = await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", input: [{ role: "user", content: "hi" }] }),
    })
    expect(attempt).toBe(2)
    expect(seenRedirects).toEqual(["manual", "manual"])
    expect(evilHits).toBe(0)
    expect(res.status).toBe(502)
  })

  test("parseSse enforces default 8 MiB maxEventBytes even when non-textOnly", async () => {
    expect(DEFAULT_MAX_SSE_EVENT_BYTES).toBe(8 * 1024 * 1024)
    const oversized = new Uint8Array(DEFAULT_MAX_SSE_EVENT_BYTES + 64)
    oversized.fill(0x61) // 'a'
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("data: "))
        c.enqueue(oversized)
        c.enqueue(new TextEncoder().encode("\n\n"))
        c.close()
      },
    })

    const consume = async () => {
      for await (const _ of parseSse(stream)) {
        // should throw before yielding oversized frame
      }
    }
    await expect(consume()).rejects.toThrow("文本事件超过限制。")
  })

  test("parseSse aborts stalled streams on chunkIdleTimeoutMs", async () => {
    let cancelled = false
    const stalled = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"ok":1}\n\n'))
        // Never enqueue again or close -> simulates half-open dead TCP socket
      },
      cancel() {
        cancelled = true
      },
    })

    const received: string[] = []
    const consume = async () => {
      for await (const frame of parseSse(stalled, { chunkIdleTimeoutMs: 60 })) {
        received.push(frame)
      }
    }

    await expect(consume()).rejects.toThrow("空闲超时")
    expect(received).toEqual(['{"ok":1}'])
    expect(cancelled).toBe(true)
  })
})
