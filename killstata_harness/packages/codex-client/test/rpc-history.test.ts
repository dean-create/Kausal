import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { CodexRpc, MAX_HISTORY } from "../src/rpc"

function createMockRpc(maxHistory?: number) {
  const rpc = Object.create(CodexRpc.prototype) as CodexRpc
  ;(rpc as any).notes = []
  ;(rpc as any).serverRequests = []
  ;(rpc as any).buf = ""
  ;(rpc as any).waiters = new Map()
  ;(rpc as any).closed = false
  ;(rpc as any).maxHistory = maxHistory ?? MAX_HISTORY
  ;(rpc as any).child = new EventEmitter()
  return rpc
}

describe("CodexRpc 历史缓冲有界限制（Issue #4）", () => {
  test("超过 500 条通知与服务端请求时 notes 与 serverRequests 不无限增长，并保留最新记录", () => {
    const rpc = createMockRpc()
    const seenNotes: number[] = []
    const seenReqs: number[] = []
    rpc.onNotification = (m) => seenNotes.push(m.params.seq)
    rpc.onServerRequest = (m) => seenReqs.push(m.id)

    for (let i = 1; i <= 600; i++) {
      ;(rpc as any).onMessage({ method: "item/delta", params: { seq: i } })
      ;(rpc as any).onMessage({ id: i, method: "item/approval", params: { seq: i } })
    }

    expect(seenNotes).toHaveLength(600)
    expect(seenReqs).toHaveLength(600)
    expect(rpc.notes.length).toBe(MAX_HISTORY)
    expect(rpc.notes.length).toBeLessThanOrEqual(256)
    expect(rpc.notes[0].params.seq).toBe(600 - MAX_HISTORY + 1)
    expect(rpc.notes.at(-1).params.seq).toBe(600)

    expect(rpc.serverRequests.length).toBe(MAX_HISTORY)
    expect(rpc.serverRequests.length).toBeLessThanOrEqual(256)
    expect(rpc.serverRequests[0].id).toBe(600 - MAX_HISTORY + 1)
    expect(rpc.serverRequests.at(-1).id).toBe(600)
  })

  test("支持自定义 maxHistory 上限", () => {
    const rpc = createMockRpc(10)
    for (let i = 1; i <= 25; i++) {
      ;(rpc as any).onMessage({ method: "n", params: { i } })
    }
    expect(rpc.notes.length).toBe(10)
    expect(rpc.notes[0].params.i).toBe(16)
    expect(rpc.notes.at(-1).params.i).toBe(25)
  })
})
