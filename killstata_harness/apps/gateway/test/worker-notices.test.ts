import { describe, expect, test } from "bun:test"
import { classifyNotice, humanizeNotice } from "../src/worker-notices"

describe("classifyNotice 上下文窗口溢出分类（OpenCode #75907 回归）", () => {
  test("精准识别 3 种新型 context limit / input too long 报错文案（含 400 JSON 外壳包装）", () => {
    const exactFormats = [
      "Input tokens (150000) exceed the model context limit 128000",
      "Input tokens (120000) plus max_tokens (16384) total 136384, which exceeds the model context limit 128000",
      "Input too long: model context limit 200000 tokens exceeded",
    ]
    for (const raw of exactFormats) {
      const wrapped = `unexpected status 400 Bad Request: 模型服务返回 400：{"error":{"type":"invalid_request_error","message":${JSON.stringify(raw)}}}, url: http://127.0.0.1:51234/v1/responses`
      for (const msg of [raw, wrapped]) {
        const hit = classifyNotice(msg, true, { provider: "anthropic", model: "claude-sonnet-4" })
        expect(hit).not.toBeNull()
        expect(hit!.meta.category).toBe("context_overflow")
        expect(hit!.meta.retryable).toBe(false)
        expect(hit!.meta.title).toBe("超出模型上下文长度")
        expect(hit!.message).toContain("上下文长度")
        expect(hit!.message).not.toContain("127.0.0.1")
      }
    }
  })

  test("兼容既有 context window/length/maximum context 及常见长输入报错", () => {
    const legacyAndCommon = [
      "This model's maximum context length is 128000 tokens.",
      "Request exceeds the context window for this model.",
      "Maximum context exceeded",
      "Input is too long for requested model.",
      "模型服务返回 400：{\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 205123 tokens > 200000 maximum\"}}",
    ]
    for (const msg of legacyAndCommon) {
      const hit = classifyNotice(msg, true, { provider: "deepseek", model: "deepseek-chat" })
      expect(hit).not.toBeNull()
      expect(hit!.meta.category).toBe("context_overflow")
      expect(hit!.meta.retryable).toBe(false)
      expect(humanizeNotice(msg, true)).toContain("上下文长度")
    }
  })

  test("普通 HTTP 400 参数错误仍归类为 invalid_request（不误判为 context_overflow）", () => {
    const normal400s = [
      '模型服务返回 400：{"error":{"message":"Invalid request parameters. Please check the request parameters.","type":"invalid_request_error","code":"10013"}}',
      'unexpected status 400 Bad Request: {"error":{"type":"invalid_request_error","message":"max_tokens: 32768 > 8192, must be at most 8192"}}',
      '模型服务返回 400：{"error":{"type":"invalid_request_error","message":"messages.0.role: invalid enum value"}}',
      '模型服务返回 400：{"error":{"type":"invalid_request_error","message":"string too long: parameter name exceeds 64 chars"}}',
    ]
    for (const msg of normal400s) {
      const hit = classifyNotice(msg, true, { provider: "deepseek", model: "deepseek-chat" })
      expect(hit).not.toBeNull()
      expect(hit!.meta.category).toBe("invalid_request")
      expect(hit!.meta.retryable).toBe(true)
    }
  })

  test("429 限流、401 鉴权与 402 余额不足仍优先于上下文分类", () => {
    expect(classifyNotice("429 Too Many Requests: rate limit exceeded near context limit", true)?.meta.category).toBe("rate_limited")
    expect(classifyNotice("401 Unauthorized: invalid_api_key", true)?.meta.category).toBe("auth_failed")
    expect(classifyNotice("402 Payment Required: insufficient_balance", true)?.meta.category).toBe("insufficient_balance")
  })
})
