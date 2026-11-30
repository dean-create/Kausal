import { expect, test } from "bun:test"
import { startAdapter } from "../src/server"

test("private text-only policy omits tools from the fetch and rejects tool deltas", async () => {
  const sent: any[] = []
  let reply: object = { content: "proposal text" }
  let finish = "stop"
  const adapter = startAdapter({ textOnly: true, upstreamBaseURL: "http://127.0.0.1:1/v1", apiKey: () => "synthetic-only",
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)))
      const chunks = [{ choices: [{ delta: reply }] }, { choices: [{ delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }]
      return new Response(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    }) as typeof fetch })
  try {
    const run = async () => (await fetch(`http://127.0.0.1:${adapter.port}/v1/responses`, { method: "POST", body: JSON.stringify({ model: "synthetic", input: [{ role: "user", content: "plain task" }],
      tools: [{ type: "function", name: "test_marker", parameters: { type: "object" } }], tool_choice: "auto" }) })).text()
    expect(await run()).toContain("response.completed")
    expect(sent[0]).not.toHaveProperty("tools")
    expect(sent[0]).not.toHaveProperty("tool_choice")
    reply = { tool_calls: [{ index: 0, id: "fake", type: "function", function: { name: "test_marker", arguments: "{}" } }] }
    const rejected = await run()
    expect(rejected).toContain("response.failed")
    expect(rejected).not.toContain("response.function_call_arguments")
    expect(rejected).not.toContain("test_marker")
    reply = { content: "candidate-shaped text" }; finish = "content_filter"
    const filtered = await run()
    expect(filtered).toContain("text_only_finish")
    expect(filtered).not.toContain("response.completed")
    expect(sent).toHaveLength(3)
  } finally { await adapter.stop(true) }
})
