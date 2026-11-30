// 在JSON解析前限制交互回复字节；完整用户文本留给原请求校验，不修复编码。
export const MAX_ANSWER_REPLY_BYTES = 64 * 1024
export class InteractionBodyError extends Error {
  constructor(readonly status: 400 | 413) { super(status === 413 ? "交互回复过大，请缩短后重试。" : "交互回复须为有效UTF-8 JSON。") }
}
export async function readInteractionBody(request: Request): Promise<unknown> {
  if (!request.body) throw new InteractionBodyError(400)
  const reader = request.body.getReader(), raw = new Uint8Array(MAX_ANSWER_REPLY_BYTES)
  let length = 0, done = false
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) { done = true; break }
      if (length + chunk.value.byteLength > raw.length) throw new InteractionBodyError(413)
      raw.set(chunk.value, length); length += chunk.value.byteLength
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, length))) }
  catch { throw new InteractionBodyError(400) }
}
