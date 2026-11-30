import { expect, test } from "bun:test"
import * as fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import * as state from "../src/research-state"
import { ObservationRecorder, projectObservations } from "../src/observations"
const cache = path.resolve(import.meta.dir, "../../../.cache/observations-c1-tests"), features = ["trusted_state_v1", "upstream_output_limit_v1"]
fs.mkdirSync(cache, { recursive: true })
function fixture() { const root = path.join(fs.mkdtempSync(path.join(cache, "c1-")), randomUUID()); fs.mkdirSync(root); const threadId = randomUUID(), turnId = randomUUID(), w = { root, inputs: root + "/inputs", outputs: root + "/outputs", deliveries: root + "/deliveries", repro: root + "/repro", codexHome: root + "/codex-home" }, recorder = new ObservationRecorder(w), file = path.join(root, "outcomes", threadId + ".jsonl"); const add = (event: string, phase: string, payload: any, source: any = { kind: "turn", id: turnId }, turn = turnId) => recorder.record({ threadId, turnId: turn, source, event, phase, payload }); return { root, w, threadId, turnId, recorder, file, add, project: (turn?: string) => projectObservations(fs.readFileSync(file), threadId, turn) } }
const rpc = (requestId: number, rpcInstanceId: string) => ({ kind: "rpc", rpcInstanceId, requestId, method: "item/tool/call" })
const digest = (v: string) => createHash("sha256").update(v).digest("hex")
const route = { requestedModelSHA256: "a".repeat(64), endpointId: "endpoint:" + "b".repeat(64), inputBytes: 1 }
test("原参数parse纯导出并先于任何来源读取，错误阶段不被合并", async () => {
  expect(typeof state.parseResearchStateRequest).toBe("function")
  const valid = { action: "read" as const, snapshotId: "1".repeat(64), refId: "2".repeat(64), expectedSHA256: "3".repeat(64), offset: 0, limit: 12000 }
  expect(state.parseResearchStateRequest(valid)).toEqual(valid)
  for (const value of [{ ...valid, path: "/PRIVATE" }, { ...valid, limit: 0 }, { ...valid, offset: -1 }, { ...valid, refId: "bad" }, { action: "summary", extra: true }]) expect(() => state.parseResearchStateRequest(value)).toThrow(state.ResearchStateError)
  let touched = 0; const context = { get threadId(): string { touched++; throw Error("must not read context") } } as any
  await expect(new state.ResearchStateService({} as any).forModel({ action: "read" }, context)).rejects.toHaveProperty("code", "state_invalid"); expect(touched).toBe(0)
})
test("旧v2无feature新四项null，新完整feature窗口才可补0", () => {
  const old = fixture(); old.add("turn", "started", { collector: "complete" }); old.add("turn", "terminal", { collector: "complete", status: "completed" })
  expect(old.project().counts).toMatchObject({ apiParameterRejects: null, trustedStateReads: null, repeatedTrustedStateReads: null, upstreamOutputLimits: null })
  const next = fixture(); expect(next.add("turn", "started", { collector: "complete", features })).toBe(true); expect(next.add("turn", "terminal", { collector: "complete", status: "completed", features })).toBe(true)
  expect(next.project().counts).toMatchObject({ apiParameterRejects: 0, trustedStateReads: 0, repeatedTrustedStateReads: 0, upstreamOutputLimits: 0 })
  const partial = fixture(); partial.add("turn", "started", { collector: "partial", features }); partial.add("turn", "terminal", { collector: "partial", status: "interrupted", features }); expect(partial.project().counts.trustedStateReads).toBeNull()
})
test("不同原RPC同turn同指纹第二次才重复，重复RPC/邻页/新SHA/其它turn不混", () => {
  const f = fixture(), instance = randomUUID(), key = digest("same immutable slice"); f.add("turn", "started", { collector: "complete", features })
  const read = (request: number, readSHA256: string) => f.add("trusted_read", "returned", { api: "research_state", readSHA256 }, rpc(request, instance))
  expect(read(1, key)).toBe(true); const before = fs.readFileSync(f.file); expect(read(1, key)).toBe(true); expect(fs.readFileSync(f.file)).toEqual(before)
  expect(read(2, key)).toBe(true); expect(read(3, digest("neighbor page"))).toBe(true); expect(read(4, digest("new source SHA"))).toBe(true)
  expect(f.add("trusted_api", "parameter_rejected", { api: "research_state", code: "invalid_parameters" }, rpc(5, instance))).toBe(true)
  expect(f.add("trusted_read", "returned", { api: "research_state", readSHA256: key, text: "PRIVATE_CANARY" }, rpc(6, instance))).toBe(false)
  f.add("turn", "terminal", { collector: "complete", status: "completed", features })
  const other = randomUUID(), source = { kind: "turn", id: other }; f.add("turn", "started", { collector: "complete", features }, source, other); f.add("trusted_read", "returned", { api: "research_state", readSHA256: key }, rpc(7, instance), other); f.add("turn", "terminal", { collector: "complete", status: "completed", features }, source, other)
  expect(f.project(f.turnId).counts).toMatchObject({ trustedStateReads: 4, repeatedTrustedStateReads: 1, apiParameterRejects: 1 }); expect(f.project().counts.repeatedTrustedStateReads).toBe(1); expect(fs.readFileSync(f.file, "utf8")).not.toContain("PRIVATE_CANARY")
})
test("incomplete响应与usage unknown独立，旧terminal缺C1不补签截断0", () => {
  const f = fixture(), source = { kind: "upstream", id: randomUUID() }; f.add("turn", "started", { collector: "complete", features }); f.add("upstream", "observed", route, source); f.add("upstream", "sent", route, source)
  expect(f.add("upstream", "terminal", { ...route, outcome: "unknown", reportedTokens: null, elapsedMs: 1, code: "usage_missing", responseOutcome: "incomplete", outputLimitCode: "max_output_tokens" }, source)).toBe(true)
  f.add("turn", "terminal", { collector: "complete", status: "completed", features }); expect(f.project().counts.upstreamOutputLimits).toBe(1); expect(f.project().reportedTokens).toBeNull()
  const old = fixture(), os = { kind: "upstream", id: randomUUID() }; old.add("turn", "started", { collector: "complete", features }); old.add("upstream", "observed", route, os); old.add("upstream", "sent", route, os); old.add("upstream", "terminal", { ...route, outcome: "incomplete", reportedTokens: 0, elapsedMs: 0, code: "none" }, os); old.add("turn", "terminal", { collector: "complete", status: "completed", features })
  expect(old.project().counts.upstreamOutputLimits).toBeNull(); expect(old.project().reportedTokens).toBe(0)
})
