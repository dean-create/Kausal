import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
async function api() { const file = path.resolve(import.meta.dir, "../src/interaction-body.ts"); expect(existsSync(file), "bounded interaction body reader is missing").toBe(true); return import(file) }
const request = (body: BodyInit) => new Request("http://localhost/interactions/original", { method: "POST", body })

test("interaction transport preserves complete UTF8 answer bytes within the shared limit", async () => {
  const { readInteractionBody, MAX_ANSWER_REPLY_BYTES } = await api(), value = { kind: "answers", answers: { original: ["  原文😀\n" + "x".repeat(4000)] } }
  expect(MAX_ANSWER_REPLY_BYTES).toBe(65536)
  expect(await readInteractionBody(request(JSON.stringify(value)))).toEqual(value)
  const empty = { kind: "answers", answers: { original: [""] } }, prefix = JSON.stringify(empty), exact = prefix.replace('"original":[""]', '"original":["' + "x".repeat(65536 - Buffer.byteLength(prefix)) + '"]')
  expect(Buffer.byteLength(exact)).toBe(65536); expect(await readInteractionBody(request(exact))).toEqual(JSON.parse(exact))
})

test("interaction transport rejects oversize streams before parsing and cancels its reader", async () => {
  const { readInteractionBody } = await api(); let cancelled = false
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(32768)); controller.enqueue(new Uint8Array(32769)) }, cancel() { cancelled = true } })
  await expect(readInteractionBody(request(body))).rejects.toMatchObject({ status: 413 }); expect(cancelled).toBe(true)
})

test("interaction transport rejects malformed UTF8 and JSON instead of repairing or defaulting", async () => {
  const { readInteractionBody } = await api()
  for (const body of [new Uint8Array([123,34,97,34,58,34,255,34,125]), "{", ""]) await expect(readInteractionBody(request(body))).rejects.toMatchObject({ status: 400 })
})
