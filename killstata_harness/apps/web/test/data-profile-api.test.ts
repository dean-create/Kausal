import { afterEach, expect, test } from "bun:test"
import { api, setDemoReadOnly } from "../src/api"
import type { DataProfileResponse } from "../../../packages/contract/src"

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch; setDemoReadOnly(false) })

test("画像请求保留202判别体，列名用独立参数编码并支持取消", async () => {
  expect(typeof api.dataProfile).toBe("function")
  const controller = new AbortController(), calls: { url: string; init?: RequestInit }[] = []
  const pending: DataProfileResponse = { schema: "killstata_data_profile_response", version: 1, status: "pending", jobId: "job-1",
    binding: { workspaceId: "w", inputName: "表,一.csv", inputSHA256: "a".repeat(64), confirmationSHA256: null, calculatorFingerprint: "b".repeat(64), readSpecHash: null } }
  globalThis.fetch = (async (input, init) => { calls.push({ url: String(input), init }); return Response.json(pending, { status: 202 }) }) as typeof fetch
  const result = await api.dataProfile("w", "表,一.csv", { refresh: true, columns: ["收入,元", "a&b"], sections: ["columns", "timeCoverage"], signal: controller.signal })
  const url = new URL(calls[0]!.url, "http://127.0.0.1")
  expect(result).toEqual(pending)
  expect(decodeURIComponent(url.pathname)).toBe("/api/workspaces/w/files/inputs/表,一.csv/data-profile")
  expect(url.searchParams.get("refresh")).toBe("1")
  expect(url.searchParams.getAll("column")).toEqual(["收入,元", "a&b"])
  expect(url.searchParams.getAll("section")).toEqual(["columns", "timeCoverage"])
  expect(calls[0]!.init?.signal).toBe(controller.signal)
})

test("画像轮询绑定jobId，读取确认错误保留有限code", async () => {
  expect(typeof api.dataProfile).toBe("function")
  const urls: string[] = []
  globalThis.fetch = (async input => { urls.push(String(input)); return Response.json({ error: "请先确认读取方式", code: "inputs_unconfirmed" }, { status: 409 }) }) as typeof fetch
  try { await api.dataProfile("w", "table.xlsx", { jobId: "job-1" }); throw Error("expected refusal") }
  catch (error: any) { expect(error.code).toBe("inputs_unconfirmed"); expect(error.status).toBe(409) }
  expect(new URL(urls[0]!, "http://127.0.0.1").searchParams.get("jobId")).toBe("job-1")
})

test("只读演示拒绝画像请求且零fetch", async () => {
  expect(typeof api.dataProfile).toBe("function")
  let calls = 0
  globalThis.fetch = (async () => { calls++; throw Error("demo issued a request") }) as unknown as typeof fetch
  setDemoReadOnly(true)
  await expect(api.dataProfile("w", "table.csv", { refresh: true })).rejects.toThrow("录制演示只供查看")
  expect(calls).toBe(0)
})
